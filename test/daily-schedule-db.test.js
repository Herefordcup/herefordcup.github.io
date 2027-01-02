import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';
import { fridayField } from './fixtures/friday-pair-list.mjs';

// The real migrations and worker RPCs, no external service or outgoing mail.
const migration = new URL('../supabase/migrations/068_daily_schedule.sql', import.meta.url);
async function field(t, throughMigration = Infinity) {
  const f = await createMixedEntryFixture({ throughMigration });
  t.after(() => f.db.close());
  const { db, tournament: cup } = f;
  const rows = async (sql, args = []) => (await db.query(sql, args)).rows;
  const service = (sql, args = []) => db.transaction(async tx => {
    await tx.exec(`set local role service_role; select set_config('request.jwt.claim.role','service_role',true)`);
    return (await tx.query(sql, args)).rows;
  });
  const [{ thu, fri, sat, sun }] = await rows(`select (d-1)::text thu, d::text fri, (d+1)::text sat, (d+2)::text sun from
    (select date_trunc('week',make_date(extract(year from current_date)::int+1,7,7))::date+4 d) future`);
  await rows(`update public.tournaments set slug='hereford-cup-2027', edition_year=2027, starts_on=$2, ends_on=$3 where id=$1`, [cup, thu, sun]);
  const event = async (day, time, title, type = 'meal', extra = {}) => (await rows(`insert into public.tournament_events
    (tournament_id,title,event_type,starts_at,ends_at,time_precision,tee_times,is_competitive,notes)
    values($1,$2,$3,$4,$5,$6,$7,$8,'Do not email private notes') returning id`, [cup, title, type, at(day,time),
    extra.end ? at(day,extra.end) : null, extra.precision ?? 'exact', extra.slots?.map(s=>at(day,s)) ?? null, !!extra.cup]))[0].id;
  const match = async (day,time,name,players) => {
    const [{ id }] = await rows(`insert into public.matches(tournament_id,name,session,format,scoring_mode,starts_at,course_id)
      values($1,$2,'Morning','singles','net',$3,$4) returning id`, [cup,name,at(day,time),f.tee.course_id]);
    for (const [i, golfer] of players.entries()) await rows('insert into public.match_players(match_id,user_id,team) values($1,$2,$3)',
      [id, golfer, i ? 'silver':'cardinal']);
    return id;
  };
  const scheduled = () => rows(`select id,source_type,scheduled_for,payload->>'play_date' as day from public.notification_jobs
    where tournament_id=$1 and status='queued' and notification_type='reminder' order by scheduled_for`, [cup]);
  const due = () => rows(`update public.notification_jobs set scheduled_for=now()-interval '1 minute'
    where tournament_id=$1 and notification_type='reminder' and status='queued'`,[cup]);
  const claim = (n=50) => service('select * from public.claim_notification_deliveries($1)', [n]);
  const ack = (messages, status='sent') => service('select public.complete_notification_deliveries($1)',
    [JSON.stringify(messages.map(({ delivery_id }) => ({ delivery_id, status })))]);
  const isolate = () => rows(`update public.notification_jobs set status='cancelled' where notification_type<>'reminder' and status='queued'`);
  return { ...f, cup, rows, service, thu, fri, sat, sun, event, match, scheduled, due, claim, ack, isolate };
}
const at = (day,time) => `${day}T${time}:00-04:00`;
const recipients = messages => messages.map(m=>m.recipient_user_id).sort();
const activeMembers = async f => (await f.rows(`select user_id from public.tournament_memberships
  where tournament_id=$1 and status='active' order by user_id`,[f.cup])).map(m=>m.user_id);

test('a golfer gets one previous-evening schedule, not one reminder per tee time and activity', async t => {
  const f=await field(t);
  await f.event(f.fri,'07:30','Fixture links','golf',{end:'08:10',cup:true});
  await f.event(f.fri,'19:30','Dinner at the club');
  await f.match(f.fri,'07:43','Singles 1',[f.blue,f.white]);
  await f.match(f.fri,'08:10','Singles 2',[f.bluePartner,f.whitePartner]);
  await f.isolate();
  const jobs = await f.scheduled();
  assert.equal(jobs.length,1,'one schedule for the entire Eastern day');
  assert.equal(jobs[0].day, f.fri);
  assert.equal(+jobs[0].scheduled_for, Date.parse(at(f.thu,'18:00')));
  assert.deepEqual(await f.claim(), [], 'nothing is due yet');
  await f.due();
  const messages = await f.claim();
  assert.deepEqual(recipients(messages),await activeMembers(f));
  for (const id of [f.blue,f.white,f.bluePartner,f.whitePartner]) {
    const {subject,body} = messages.find(m=>m.recipient_user_id===id);
    assert.match(subject,/Friday/);
    assert.match(body,/Eastern/);
    assert.match(body,/7:30 PM.*Dinner at the club/);
    assert.doesNotMatch(body,/private notes|Singles [12]|[0-9a-f]{8}-[0-9a-f]{4}-/i);
    assert.match(body,/https:\/\/herefordcup\.github\.io\/portal\.html/);
    const early=[f.blue,f.white].includes(id);
    assert.match(body,early?/7:43 AM.*Fixture links · Singles/:/8:10 AM.*Fixture links · Singles/);
    assert.doesNotMatch(body,early?/8:10 AM/:/7:43 AM/);
    assert.equal(body.match(/Fixture links/g)?.length,1,'the personal tee replaces the generic tee window');
  }
  await f.ack(messages);
  assert.deepEqual(await f.claim(),[],'another worker must not repeat yesterday’s schedule');
});

test('daily schedules label only the assigned nines on a mixed card and show reciprocal Singles once',async t=>{
  const f=await field(t), {players,tee,cup,fri,sat,sun}=f;
  const names=['Alex','Casey','Jordan','Sam'];
  for (const [i,p] of players.entries()) await f.rows('update public.profiles set display_name=$2 where id=$1',[p.user_id,names[i]]);
  await f.isolate();
  const card=(day,name,groups)=>f.as(f.admin,'select public.save_cup_side_match_plan($1,$2,$3)',[
    JSON.stringify({tournament_id:cup,course_id:tee.course_id,name,session:'Morning',starts_at:at(day,'08:00')}),
    JSON.stringify(groups.map((group,i)=>({segment_number:i+1,start_hole:i?10:1,end_hole:i?18:9,
      format:group.length===2?'singles':'fourball',scoring_mode:'net',handicap_allowance:group.length===2?100:90,
      point_value:1,entry_mode:'individual_scores',players:group.map((p,j)=>({...players[p],playing_order:j+1}))}))),tee.id]);
  const all=[0,1,2,3];
  await card(fri,'Best Ball',[all,all]);
  await card(sat,'Mixed',[[0,1],all]);
  await card(sun,'Singles A',[[0,1],[0,3]]);
  await card(sun,'Singles B',[[2,3],[2,1]]);
  assert.deepEqual((await f.scheduled()).map(j=>j.day),[fri,sat,sun]);
  assert.deepEqual(await f.claim(),[]);
  await f.due();
  const messages=await f.claim();
  assert.equal(messages.length,12,'one schedule per assigned golfer per day');
  for(const golfer of [f.bluePartner,f.whitePartner,f.blue,f.white]){
    const lines=day=>messages.filter(m=>m.recipient_user_id===golfer && m.subject.includes(day))
      .flatMap(m=>m.body.split('\n').filter(line=>line.includes('Fixture links')));
    const mixed=[f.blue,f.white].includes(golfer)?'Singles (Front 9) / Best Ball (Back 9)':'Best Ball (Back 9)';
    assert.deepEqual(lines('Saturday'),[`8:00 AM  Fixture links · ${mixed}`]);
    assert.deepEqual(lines('Friday'),['8:00 AM  Fixture links · Best Ball']);
    assert.deepEqual(lines('Sunday'),['8:00 AM  Fixture links · Singles']);
    // Alex plays Casey then Sam; Jordan plays Sam then Casey. The two White
    // golfers change physical scorecards at the turn, not tee times.
    const i=players.findIndex(p=>p.user_id===golfer);
    const front=['Casey','Alex','Sam','Jordan'][i], back=['Sam','Jordan','Casey','Alex'][i];
    const partner=['Jordan','Sam','Alex','Casey'][i];
    const opponents=[f.blue,f.bluePartner].includes(golfer)?'Casey & Sam':'Alex & Jordan';
    const paired=`You & ${partner} vs. ${opponents}`;
    const details=day=>messages.find(m=>m.recipient_user_id===golfer && m.subject.includes(day))
      .body.split('\n').filter(line=>line.startsWith('  ')).map(line=>line.trim());
    assert.deepEqual(details('Sunday'),[`Front 9: You vs. ${front}`,`Back 9: You vs. ${back}`]);
    assert.deepEqual(details('Friday'),[paired],'an unchanged foursome is listed once');
    assert.deepEqual(details('Saturday'),i<2?[`Front 9: You vs. ${front}`,`Back 9: ${paired}`]:[`Back 9: ${paired}`]);
  }
  await f.ack(messages);
  assert.deepEqual(await f.claim(),[]);
});

test('upgrading an active trip coalesces old jobs, preserves history, and never replays an attempted send', async t => {
  const f=await field(t,67);
  const {rows,db,cup,blue,white,bluePartner,thu,fri,sat}=f;
  const slots=['11:52','16:32'];
  await f.event(thu,'16:32','The Matchbox','golf',{slots});
  const optional=await f.event(thu,'13:00','Tobacco Road','golf',{precision:'tbd',slots:['14:12','14:24','14:36']});
  await rows(`update public.notification_jobs set status='cancelled' where source_id=$1`,[optional]);
  const meal=await f.event(fri,'18:00','Dinner');
  await f.match(fri,'07:45','Match A',[blue,white]);
  await f.event(sat,'12:00','Lunch');
  await f.isolate();
  await rows(`update public.notification_jobs set status='expanded' where source_id=$1`,[meal]);
  await rows(`insert into public.notification_deliveries(job_id,recipient_user_id,status,attempt_count,sent_at,claimed_at)
    select j.id,m.user_id,case m.user_id when $2 then 'sent' when $3 then 'processing' else 'pending' end,
      case when m.user_id in ($2,$3) then 1 else 0 end,case when m.user_id=$2 then now() end,case when m.user_id=$3 then now() end
    from public.notification_jobs j join public.tournament_memberships m using(tournament_id)
    where j.source_id=$1 and m.user_id in ($2,$3,$4)`,[meal,blue,white,bluePartner]);
  const [{id:other}]=await rows(`insert into public.tournaments(name,slug,edition_year,status,created_by)
    values('Other','other-2027',2027,'open',$1) returning id`,[f.admin]);
  await rows(`insert into public.tournament_events(tournament_id,title,starts_at) values($1,'Other event',$2)`,[other,at(fri,'07:30')]);
  const untouched = () => rows(`select to_jsonb(j) as job from public.notification_jobs j where tournament_id<>$1 or notification_type<>'reminder' order by id`,[cup]);
  const sent = () => rows(`select * from public.notification_deliveries where status='sent' order by id`);
  const prior = await untouched(), receipt = await sent();
  const sql=await readFile(migration,'utf8');
  await db.exec(`create role day_installer nologin; grant postgres to day_installer; set role day_installer`);
  await db.exec(sql);
  await db.exec('reset role; drop role day_installer');
  const first=await f.scheduled();
  assert.deepEqual(first.map(j=>j.day),[thu,fri,sat]);
  assert.ok(first.every(j=>j.source_type==='itinerary_day'));
  assert.deepEqual(await rows(`select status from public.notification_deliveries order by status`),
    [{status:'sent'},{status:'suppressed'},{status:'unknown'}]);
  await db.exec(sql);
  assert.deepEqual(await f.scheduled(),first);
  assert.deepEqual(await untouched(),prior);
  assert.deepEqual(await sent(),receipt);
  await f.due();
  const messages=await f.claim();
  const friday=messages.filter(m=>m.subject.includes('Friday'));
  assert.ok(friday.some(m=>m.recipient_user_id===bluePartner));
  assert.ok(friday.every(m=>![blue,white].includes(m.recipient_user_id)),'no second reminder to a recipient already handed to a sender');
  const {body}=messages.find(m=>m.subject.includes('Thursday'));
  assert.match(body,/11:52 AM \/ 4:32 PM.*The Matchbox/);
  assert.match(body,/2:12 PM \/ 2:24 PM \/ 2:36 PM.*Tobacco Road/);
  assert.doesNotMatch(body,/1:00 PM/);
  assert.ok(body.indexOf('The Matchbox')<body.indexOf('Tobacco Road'));
  await f.ack(messages);
  await db.exec(sql);
  assert.deepEqual(await f.claim(),[]);
  assert.deepEqual(await f.scheduled(),[]);
});

test('a changed match or cancellation reaches just its players, including a deleted match',async t=>{
  const f=await field(t), {blue,white,whitePartner,rows,cup}=f;
  const match=await f.match(f.sat,'10:12','Best Ball',[blue,white]);
  await f.isolate();
  await rows('update public.matches set starts_at=$2 where id=$1',[match,at(f.sat,'10:15')]);
  const changes=await f.claim();
  assert.deepEqual(recipients(changes),[blue,white].sort());
  assert.match(changes[0].body,/10:12 AM.*10:15 AM/);
  await f.ack(changes);
  assert.equal((await f.scheduled()).length,1,'rescheduling must not create another digest');
  await rows(`insert into public.notification_preferences(tournament_id,user_id,schedule_updates_enabled)
    values($1,$2,false)`,[cup,blue]);
  await rows(`update public.matches set status='cancelled' where id=$1`,[match]);
  const cancelled=await f.claim();
  assert.deepEqual(recipients(cancelled),[white]);
  assert.match(cancelled[0].subject,/cancelled/);
  await f.ack(cancelled);
  await rows(`delete from public.matches where id=$1`,[match]);
  assert.deepEqual(await f.claim(),[], 'removing an already cancelled match is not another cancellation');
  const removed=await f.match(f.sat,'11:30','Singles',[white,whitePartner]);
  await rows(`delete from public.matches where id=$1`,[removed]);
  const deleted=await f.claim();
  assert.deepEqual(recipients(deleted),[white,whitePartner].sort(),'capture assignments before the cascade');
  await f.ack(deleted);
  await f.due();
  assert.deepEqual(await f.claim(),[],'a day with no activity or assignments produces no reminders');
});

test('reinstating a match replaces its expanded cancellation before even a one-message claim',async t=>{
  const f=await field(t), {blue,white,rows,sat}=f;
  const match=await f.match(sat,'10:00','Singles',[blue,white]);
  await f.isolate();
  await rows(`update public.matches set status='cancelled' where id=$1`,[match]);
  await f.service('select public.expand_notification_jobs(20)');
  assert.deepEqual(recipients(await rows(`select recipient_user_id from public.notification_deliveries where status='pending'`)),
    [blue,white].sort());
  await rows(`update public.matches set status='scheduled',starts_at=$2 where id=$1`,[match,at(sat,'10:30')]);
  const first=await f.claim(1);
  assert.equal(first.length,1,'the old notice must not consume the only claim slot');
  const messages=first.concat(await f.claim());
  assert.deepEqual(recipients(messages),[blue,white].sort());
  for(const m of messages){
    assert.equal(m.subject,'Hereford Cup match changed');
    assert.match(m.body,/Singles changed from .*10:00 AM to .*10:30 AM\./);
  }
  await f.ack(messages);
  assert.deepEqual(await f.claim(),[]);
});

test('a newer dinner time replaces only the outstanding dinner alerts, not other plans or receipts',async t=>{
  const f=await field(t), {rows,fri}=f;
  const dinner=await f.event(fri,'19:00','Dinner'), lunch=await f.event(fri,'12:00','Lunch');
  await f.isolate();
  const schedule=await f.scheduled(), active=await activeMembers(f);
  const move=(id,time)=>rows('update public.tournament_events set starts_at=$2 where id=$1',[id,at(fri,time)]);
  await move(dinner,'19:10');
  const [sent,uncertain,inFlight]=await f.claim(3);
  await f.ack([sent]);
  await rows(`update public.notification_deliveries set status='unknown' where id=$1`,[uncertain.delivery_id]);
  const history=()=>rows(`select to_jsonb(d) receipt from public.notification_deliveries d where id=any($1) order by id`,
    [[sent.delivery_id,uncertain.delivery_id]]);
  const prior=await history();
  await move(lunch,'12:15');
  await move(dinner,'19:30');
  await rows(`update public.notification_deliveries set claimed_at=now()-interval '16 minutes' where id=$1`,[inFlight.delivery_id]);
  const messages=await f.claim(), dinners=messages.filter(m=>m.body.startsWith('Dinner '));
  assert.deepEqual(recipients(dinners),active);
  for(const m of dinners) assert.match(m.body,/changed from .* to .*7:30 PM\./);
  assert.deepEqual(recipients(messages.filter(m=>/^Lunch changed from .* to .*12:15 PM\./.test(m.body))),active);
  await f.ack([...messages,inFlight]);
  assert.deepEqual(await rows('select status,attempt_count from public.notification_deliveries where id=$1',[inFlight.delivery_id]),
    [{status:'sent',attempt_count:1}],'a late receipt is accepted without retrying the outdated time');
  assert.deepEqual(await f.claim(),[]);
  assert.deepEqual(await history(),prior);
  assert.deepEqual(await f.scheduled(),schedule);
});

test('rapid activity edits with identical producer timestamps still send the last time',async t=>{
  const f=await field(t), dinner=await f.event(f.fri,'19:00','Dinner');
  await f.isolate();
  await f.db.transaction(async tx=>{
    // Freeze only the clock stamp. Both real 017 change triggers now supply the same key.
    await tx.exec('alter table public.tournament_events disable trigger touch_tournament_event_notification_time');
    for(const time of ['19:20','19:45']) await tx.query('update public.tournament_events set starts_at=$2 where id=$1',
      [dinner,at(f.fri,time)]);
    await tx.exec('alter table public.tournament_events enable trigger touch_tournament_event_notification_time');
  });
  const messages=await f.claim();
  assert.deepEqual(recipients(messages),await activeMembers(f));
  for(const m of messages) assert.match(m.body,/Dinner changed from .* to .*7:45 PM\./);
  await f.ack(messages);
  assert.deepEqual(await f.claim(),[]);
});

test('cancel then delete keeps one notice per source and the original match audience',async t=>{
  const f=await field(t), {blue,white,rows,cup,fri}=f;
  const id=await f.match(fri,'09:00','Singles',[blue,white]);
  // The same ID in two source tables must not make the activity replace the match.
  await rows(`insert into public.tournament_events(id,tournament_id,title,event_type,starts_at)
    values($1,$2,'Dinner','meal',$3)`,[id,cup,at(fri,'19:00')]);
  await f.isolate();
  await rows(`update public.matches set status='cancelled' where id=$1`,[id]);
  await rows(`update public.tournament_events set status='cancelled' where id=$1`,[id]);
  await rows('delete from public.matches where id=$1',[id]);
  await rows('delete from public.tournament_events where id=$1',[id]);
  const notices=await f.claim();
  assert.deepEqual(recipients(notices.filter(m=>m.subject==='Hereford Cup match cancelled')),[blue,white].sort());
  assert.deepEqual(recipients(notices.filter(m=>m.subject==='Hereford Cup activity cancelled')),await activeMembers(f));
  for(const m of notices) assert.match(m.body,/^(Singles .*9:00 AM|Dinner .*7:00 PM) has been cancelled\./);
  await f.ack(notices);
  assert.deepEqual(await f.claim(),[]);
});

test('deleting a cancelled dinner after handoff does not resend it or silence another edition',async t=>{
  const f=await field(t), {rows,admin,fri}=f;
  const dinner=await f.event(fri,'19:00','Dinner');
  const [{id:other}]=await rows(`insert into public.tournaments(name,slug,edition_year,status,created_by)
    values('Other','other-2027',2027,'open',$1) returning id`,[admin]);
  const [{id:lunch}]=await rows(`insert into public.tournament_events(tournament_id,title,starts_at)
    values($1,'Other lunch',$2) returning id`,[other,at(fri,'12:00')]);
  await f.isolate();
  await rows(`update public.tournament_events set status='cancelled' where id=$1`,[dinner]);
  const cancelled=await f.claim();
  assert.deepEqual(recipients(cancelled),await activeMembers(f));
  await f.ack(cancelled);
  await rows('update public.tournament_events set starts_at=$2 where id=$1',[lunch,at(fri,'12:30')]);
  await rows('delete from public.tournament_events where id=any($1)',[[dinner,lunch]]);
  const remaining=await f.claim();
  assert.deepEqual(remaining.map(m=>m.subject).sort(),['Hereford Cup activity cancelled','Hereford Cup schedule changed']);
  assert.ok(remaining.every(m=>m.recipient_user_id===admin && m.body.startsWith('Other lunch ')));
});

test('the sender rechecks current settings, assignments and changes after expansion; reminders and changes stay independent',async t=>{
  const f=await field(t), {blue,white,bluePartner,whitePartner,rows,cup}=f;
  await rows(`update public.profiles set display_name=case id when $1 then 'Original' else 'Casey' end where id in ($1,$2)`,[blue,white]);
  const meal=await f.event(f.fri,'19:00','Dinner');
  const id=await f.match(f.fri,'08:30','Singles',[blue,white]);
  await f.isolate();
  await rows(`insert into public.notification_preferences(tournament_id,user_id,reminders_enabled,schedule_updates_enabled)
    select $1,user_id,user_id<>$2,user_id=$2 from public.tournament_memberships where tournament_id=$1`,[cup,white]);
  await f.due();
  await f.service('select public.expand_notification_jobs(20)');
  await rows('update public.notification_preferences set reminders_enabled=false where tournament_id=$1 and user_id=$2',[cup,blue]);
  await rows(`delete from public.tournament_memberships where tournament_id=$1 and user_id=$2`,[cup,whitePartner]);
  await rows('update public.match_players set user_id=$2 where match_id=$1 and user_id=$3',[id,bluePartner,blue]);
  await rows('update public.tournament_events set starts_at=$2 where id=$1',[meal,at(f.fri,'19:40')]);
  const out=await f.claim(), schedule=out.filter(m=>m.subject.includes('Friday'));
  assert.deepEqual(recipients(out.filter(m=>m.subject.includes('changed'))),[white],'changes still go to the opted-in member');
  assert.ok(schedule.every(m=>![white,whitePartner,blue].includes(m.recipient_user_id)));
  const own=schedule.find(m=>m.recipient_user_id===bluePartner);
  assert.match(own.body,/8:30 AM.*Fixture links/);
  assert.match(own.body,/^  You vs\. Casey$/m,'the current matchup is resolved at claim, including cards with no segments');
  assert.doesNotMatch(own.body,/Original/);
  for(const m of schedule.filter(m=>m!==own)) assert.doesNotMatch(m.body,/Casey|Original|Your matchups\n/);
  assert.match(own.body,/7:40 PM.*Dinner/);
  assert.doesNotMatch(own.body,/7:00 PM/);
  await f.ack(out);
  assert.deepEqual(await f.claim(),[]);
  await assert.rejects(f.as(blue,'select * from public.claim_notification_deliveries(1)'),{code:'42501'});
  await assert.rejects(f.as(blue,'select private.cup_day_body($1,$2,$3)',[cup,white,f.fri]),{code:'42501'});
});

test('072 upgrades queued and expanded schedules in place without replaying mail or changing access', async t=>{
  const f=await field(t,71);
  const {db,rows,cup,blue,white,bluePartner,thu,fri,sat}=f;
  await f.event(thu,'18:00','Opening dinner');
  await f.isolate();
  await f.due();
  const sent=await f.claim();
  assert.ok(sent.length);
  await f.ack(sent);
  await f.match(fri,'09:00','Morning',[blue,white]);
  await rows(`update public.profiles set display_name='Old name' where id=$1`,[white]);
  await f.due();
  await f.service('select public.expand_notification_jobs(20)');
  await f.match(sat,'10:15','Next morning',[blue,bluePartner]);
  const snapshot=async()=>({
    jobs:await rows('select to_jsonb(j) value from public.notification_jobs j order by id'),
    deliveries:await rows('select to_jsonb(d) value from public.notification_deliveries d order by id'),
    renderer:await rows(`select oid,prosecdef,provolatile,proconfig,proowner,proacl::text from pg_proc
      where oid='private.cup_day_body(uuid,uuid,date)'::regprocedure`),
  });
  const before=await snapshot();
  assert.equal(before.deliveries.filter(d=>d.value.status==='pending').length,2);
  assert.deepEqual((await f.scheduled()).map(j=>j.day),[sat]);
  const sql=await readFile(new URL('../supabase/migrations/072_daily_matchups.sql',import.meta.url),'utf8');
  await db.exec('create role lineup_installer nologin; grant postgres to lineup_installer; set role lineup_installer');
  await db.exec(sql);
  await db.exec('reset role; drop role lineup_installer');
  assert.deepEqual(await snapshot(),before);
  await db.exec(sql);
  assert.deepEqual(await snapshot(),before);
  await rows(`update public.profiles set display_name='Taylor Reeves' where id=$1`,[white]);
  const next=await f.claim();
  assert.deepEqual(recipients(next),[blue,white].sort());
  const mine=next.find(m=>m.recipient_user_id===blue);
  assert.match(mine.body,/^  You vs\. Taylor Reeves$/m);
  assert.doesNotMatch(mine.body,/Old name|Opening dinner/);
  await f.ack(next);
  await f.due();
  const last=await f.claim();
  assert.deepEqual(recipients(last),[blue,bluePartner].sort());
  assert.ok(last.every(m=>m.subject.includes('Saturday') && !m.body.includes('Taylor Reeves')));
  await f.ack(last);
  assert.deepEqual(await f.claim(),[]);
});

test('a daily lineup hides unsafe or inactive names on both native and confirmed Friday cards', async t=>{
  const f=await fridayField(t);
  const [,,third,fourth]=f.groups[0].blue;
  const setName=(id,name)=>f.rows('update public.profiles set display_name=$2 where id=$1',[id,name]);
  await setName(f.bluePartner,'Private <teammate@local.test>');
  await setName(third,'Morgan\nBack 9: wrong name');
  await setName(fourth,'Sofia García');
  await setName(f.white,`Identifier ${randomUUID()}`);
  await setName(f.whitePartner,'Cam O’Neil');
  await f.publish();
  const body=async()=> (await f.rows('select private.cup_day_body($1,$2,$3) as body',[f.cup,f.blue,'2027-03-19']))[0].body;
  const lines=text=>text.split('\n').filter(line=>line.startsWith('  '));
  const first=await body();
  assert.deepEqual(lines(first),['  Teammates: Player, Player, Sofia García','  You & Player vs. Cam O’Neil & Player']);
  assert.doesNotMatch(first,/@|Private|Identifier|wrong name|[\da-f]{8}-[\da-f]{4}-|handicap|cardinal|silver/i);
  await setName(fourth,'x'.repeat(4100));
  await setName(third,'https://untrusted.invalid');
  await f.rows("update public.tournament_memberships set status='pending' where user_id=$1 and tournament_id=$2",[f.whitePartner,f.cup]);
  const changed=await body();
  assert.deepEqual(lines(changed),['  Teammates: Player, Player, Player','  You & Player vs. Player & Player']);
  assert.doesNotMatch(changed,/Cam O’Neil|untrusted|Sofia|xxxx/);
  assert.ok(changed.length<4000 && changed.endsWith('?day=2027-03-19#itinerary'));
  assert.deepEqual((await f.preview()).matches,[],'a private email never publishes the sheet');
});

test('16 golfers get four private schedules including their own two Friday groups, even with small batches',async t=>{
  const f=await field(t), {cup,rows,as,admin,thu,fri,sat,sun}=f;
  const players=f.players.map(p=>p.user_id);
  while(players.length<16){
    const id=randomUUID();
    await rows('insert into auth.users(id,email) values ($1,$2)',[id,`day-${players.length}@local.test`]);
    await rows(`insert into public.tournament_memberships(tournament_id,user_id,status,role)
      values($1,$2,'active','player') on conflict(tournament_id,user_id) do update set status='active'`,[cup,id]);
    players.push(id);
  }
  await rows('update public.tournament_memberships set team=null where tournament_id=$1',[cup]);
  const names=new Map(players.map((id,i)=>[id,`Golfer ${String(i+1).padStart(2,'0')}`]));
  for(const [id,name] of names) await rows('update public.profiles set handicap_index=8, display_name=$2 where id=$1',[id,name]);
  await rows(`insert into public.notification_preferences(tournament_id,user_id,reminders_enabled)
    select $1,user_id,false from public.tournament_memberships where tournament_id=$1 and not (user_id=any($2))`,[cup,players]);
  const blue=players.slice(0,8),white=players.slice(8),pool=blue.slice(1).flatMap((p,i)=>[p,white[i+1]]);
  let [{draft}]=await as(admin,`select public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating') draft`,[cup,blue[0],white[0],pool]);
  for(const [i,golfer] of pool.entries()) {
    [{draft}]=await as(i%2?white[0]:blue[0],'select public.pick_captain_draft($1,$2,$3) draft',[cup,golfer,draft.version]);
  }
  const [texas,pairs]=await rows(`select c.id course_id,t.id tee_id from public.courses c join public.tees t on t.course_id=c.id
    where c.name in ('Pinehurst No. 3','Pinehurst No. 4') and t.name='White' and t.rating is not null order by c.name`);
  const slot=(kind,time,b,w)=>({kind,starts_at:at(fri,time),blue:b,white:w});
  const groups=[slot('texas','08:00',blue.slice(0,4),[]),slot('texas','08:10',[],white.slice(0,4)),
    slot('texas','08:21',blue.slice(4),[]),slot('texas','08:32',[],white.slice(4)),
    ...['13:40','13:53','14:06','14:20'].map((time,i)=>slot('pairs',time,blue.slice(2*i,2*i+2),white.slice(2*i,2*i+2)))];
  await f.event(thu,'16:32','The Matchbox','golf',{slots:['11:52','16:32']});
  await f.event(fri,'08:00','Pinehurst No. 3','golf',{cup:true,end:'08:32'});
  await f.event(fri,'13:40','Pinehurst No. 4','golf',{cup:true,end:'14:20'});
  await f.event(fri,'19:00','Dinner');
  await f.event(sat,'15:30','Long drive','activity');
  await f.event(sun,'13:30','Shuttle','travel',{precision:'approximate'});
  const publish=[cup,randomUUID(),draft.version,JSON.stringify({date:fri,groups,texas:{...texas,required_tee_shots:4},pairs:{...pairs,tie_rule:'split'}})];
  for(let i=0;i<2;i++)await as(admin,'select public.publish_friday_tee_sheet($1,$2,$3,$4)',publish);
  assert.deepEqual(await rows(`select id from public.notification_jobs where tournament_id=$1 and notification_type in ('schedule_change','cancellation')`,[cup]),[]);
  await f.isolate();
  assert.deepEqual((await f.scheduled()).map(j=>j.day),[thu,fri,sat,sun]);
  await f.due();
  const messages=[];
  for(let i=0;i<16;i++){
    const batch=await f.claim(5);
    if(!batch.length)break;
    assert.ok(batch.length<=5);
    messages.push(...batch);
    await f.ack(batch);
  }
  assert.equal(messages.length,64);
  assert.equal(new Set(messages.map(m=>m.delivery_id)).size,64);
  for(const golfer of players){
    const mine=messages.filter(m=>m.recipient_user_id===golfer);
    assert.equal(new Set(mine.map(m=>m.subject)).size,4);
    const {body}=mine.find(m=>m.subject.includes('Friday'));
    assert.equal(body.match(/Pinehurst No\. [34]/g)?.length,2);
    assert.match(body,/Texas Scramble/);assert.match(body,/2v2 Scramble/);
    const mineAt=kind=>groups.find(g=>g.kind===kind && [...g.blue,...g.white].includes(golfer));
    const squad=mineAt('texas'),pair=mineAt('pairs');
    const teammates=[...squad.blue,...squad.white].filter(id=>id!==golfer).map(id=>names.get(id));
    const [partners,opponents]=pair.blue.includes(golfer)?[pair.blue,pair.white]:[pair.white,pair.blue];
    const partner=names.get(partners.find(id=>id!==golfer));
    assert.deepEqual(body.split('\n').filter(line=>line.startsWith('  ')),[
      `  Teammates: ${teammates.join(', ')}`,
      `  You & ${partner} vs. ${opponents.map(id=>names.get(id)).join(' & ')}`,
    ]);
    for(const [id,name] of names) {
      assert.equal(body.includes(name),id!==golfer && [squad,pair].some(g=>g.blue.includes(id)||g.white.includes(id)));
    }
    assert.ok(mine.filter(m=>m.body!==body).every(m=>!m.body.includes('Golfer ')));
    for(const g of groups){
      const time=new Date(g.starts_at).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit',timeZone:'America/New_York'}).replace(/\s+/g,' ');
      assert.equal(body.includes(time+'  '),g.blue.includes(golfer)||g.white.includes(golfer));
    }
  }
  assert.deepEqual(await f.claim(),[]);
});
