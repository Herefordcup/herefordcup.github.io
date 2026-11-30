import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';
import { playExistingFormats } from '../scripts/e2e/competition-ledger-fixture.mjs';

const migration = new URL('../supabase/migrations/047_friday_tee_sheet.sql', import.meta.url);
const GET = 'select public.get_friday_tee_sheet($1) as value';
const PUBLISH = 'select public.publish_friday_tee_sheet($1,$2,$3,$4) as value';
const day = '2027-03-19';
const slot = (kind, time, blue, white, date = day) => ({ kind, starts_at: `${date}T${time}:00-04:00`, blue: [...blue], white: [...white] });

async function field(t, { throughMigration = 47 } = {}) {
  const f = await createMixedEntryFixture({ throughMigration });
  t.after(() => f.db.close());
  const { db, as, tournament } = f;
  const rows = async (sql, args = []) => (await db.query(sql, args)).rows;
  const call = async (actor, sql, args) => (await as(actor, sql, args))[0].value;
  async function add(name, role = 'player', status = 'active') {
    const id = randomUUID();
    await db.query('insert into auth.users(id,email,raw_user_meta_data) values($1,$2,$3)', [id, `${id}@local.test`, JSON.stringify({full_name: name})]);
    await db.query(`insert into public.tournament_memberships(tournament_id,user_id,role,status) values($1,$2,$3,$4)
      on conflict (tournament_id,user_id) do update set role=excluded.role,status=excluded.status,team=null`, [tournament,id,role,status]);
    return id;
  }
  await db.query("update public.tournaments set starts_on='2027-03-18',ends_on='2027-03-21' where id=$1", [tournament]);
  const blue = [f.blue,f.bluePartner,await add('North'),await add('East')];
  const white = [f.white,f.whitePartner,await add('South'),await add('West')];
  const organizer = await add('Local organizer','admin');
  await db.query('update public.tournament_memberships set team=null where tournament_id=$1 and user_id=any($2)', [tournament,blue.concat(white)]);
  const tees = await rows(`select c.id course_id,t.id tee_id,c.name course_name,t.name tee_name from public.courses c join public.tees t on t.course_id=c.id
    where c.name in ('Pinehurst No. 3','Pinehurst No. 4') and t.name='White' and t.rating is not null and t.slope is not null order by c.name`);
  assert.equal(tees.length,2,'both released venues have usable White tee geometry');
  const layout = () => ({ date: day,
    texas: {course_id: tees[0].course_id,tee_id: tees[0].tee_id,required_tee_shots: 4},
    pairs: {course_id: tees[1].course_id,tee_id: tees[1].tee_id,tie_rule: 'split'},
    groups: [slot('texas','08:00',blue,[]),slot('texas','08:09',[],white.slice(0,2)),slot('texas','08:18',[],white.slice(2)),
      slot('pairs','13:40',blue.slice(0,2),white.slice(0,2)),slot('pairs','13:49',blue.slice(2),white.slice(2))] });
  async function draft({ cap = blue.length, extra = [], picks = 2*(cap-1), close = false } = {}) {
    const pool = blue.slice(1,cap).flatMap((b,i) => [b,white[i+1]]).concat(extra);
    let state = await call(organizer,"select public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating') as value", [tournament,blue[0],white[0],pool]);
    for (let i=0; i<picks; i++) state = await call(i%2 ? white[0] : blue[0], 'select public.pick_captain_draft($1,$2,$3) as value', [tournament,pool[i],state.version]);
    if (close) state = await call(organizer,'select public.close_captain_draft($1,$2) as value',[tournament,state.version]);
    return state;
  }
  const read = (actor=organizer,edition=tournament) => call(actor,GET,[edition]);
  const publish = (payload,version,request,actor=organizer) => call(actor,PUBLISH,[tournament,request,version,JSON.stringify(payload)]);
  return {...f,rows,call,add,blueSide:blue,whiteSide:white,organizer,tees,layout,draft,read,publish};
}

// Query independent scoring tables, not the receipt or the submitted JSON.
async function nativeGroups(f) {
  const texas = await f.rows(`select 'texas' as kind,m.id card_id,m.starts_at,s.starts_at session_time,s.course_id,s.tee_id,q.side,
    array(select p.user_id from public.texas_scramble_squad_players p where p.squad_id=q.id order by p.playing_order) squad,
    array(select p.user_id from public.match_segment_players p where p.segment_id=q.segment_id and p.side=q.side and p.team=q.side order by p.playing_order) segment,
    array(select p.user_id from public.match_players p where p.match_id=m.id and p.team=q.side order by p.user_id) assigned,
    s.required_tee_shots,q.squad_size from public.texas_scramble_squads q join public.texas_scramble_sessions s on q.session_id=s.id
    join public.matches m on m.id=q.match_id where m.tournament_id=$1 order by m.starts_at`, [f.tournament]);
  const pairs = await f.rows(`select m.id card_id,m.course_id,m.tee_id,m.roster,m.tie_rule,m.started_at,
    array(select n.nine from public.pair_scramble_nines n where n.match_id=m.id order by n.nine) nines
    from public.pair_scramble_matches m where m.tournament_id=$1 order by match_no`, [f.tournament]);
  return { texas,pairs };
}

async function counts(f) {
  return (await f.rows(`select (select count(*)::int from public.matches) as matches,
    (select count(*)::int from public.texas_scramble_sessions) as sessions,(select count(*)::int from public.pair_scramble_matches) as pairs,
    (select count(*)::int from public.pair_scramble_nines) as nines,(select count(*)::int from public.rounds) as rounds,
    (select count(*)::int from public.scores) as scores,(select count(*)::int from public.texas_scramble_hole_scores) as texas_holes,
    (select count(*)::int from public.pair_scramble_scores) as pair_holes`))[0];
}

test('one reviewed eight-player draft publishes five distinct playable IDs and exact ordered lineups', async t => {
  const f = await field(t), done = await f.draft(), payload = f.layout(), request = randomUUID();
  assert.equal(done.status,'complete');
  assert.deepEqual(await f.read(f.blue),{tournament_id:f.tournament,sheet:null});
  const before = await counts(f);
  const saved = await f.publish(payload,done.version,request);
  assert.equal(saved.tournament_id,f.tournament);
  assert.equal(saved.sheet.id,request);
  assert.equal(saved.sheet.date,payload.date);
  assert.deepEqual(await f.read(f.whitePartner),saved);
  const native = await nativeGroups(f);
  assert.deepEqual(saved.sheet.groups.map(g=>g.card_id), [...native.texas,...native.pairs].map(g=>g.card_id));
  assert.equal(new Set(saved.sheet.groups.map(g=>g.card_id)).size,5);
  for (const [i,g] of payload.groups.entries()) {
    const isTexas = g.kind==='texas', tee=f.tees[isTexas ? 0 : 1], read=saved.sheet.groups[i];
    assert.deepEqual([read.kind,new Date(read.starts_at).toISOString(),read.blue,read.white,read.course_id,read.tee_id,read.course_name,read.tee_name],
      [g.kind,new Date(g.starts_at).toISOString(),g.blue,g.white,tee.course_id,tee.tee_id,tee.course_name,tee.tee_name]);
    if (isTexas) {
      const n=native.texas[i], people=g.blue.concat(g.white);
      assert.deepEqual([n.side,n.squad,n.segment,n.assigned,n.squad_size,n.required_tee_shots,n.course_id,n.tee_id],
        [g.blue.length?'cardinal':'silver',people,people,[...people].sort(),people.length,4,tee.course_id,tee.tee_id]);
      assert.equal(n.starts_at.toISOString(),new Date(g.starts_at).toISOString());
      assert.equal(n.session_time.toISOString(),n.starts_at.toISOString());
    } else {
      const n=native.pairs[i-native.texas.length];
      assert.deepEqual([n.roster.map(p=>[p.user_id,p.side]),n.nines,n.tie_rule,n.started_at,n.course_id,n.tee_id],
        [[...g.blue.map(id=>[id,'cardinal']),...g.white.map(id=>[id,'silver'])],[1,2],'split',null,tee.course_id,tee.tee_id]);
    }
  }
  const memberCards = await f.call(f.white,'select public.get_pair_scramble_cards($1) as value',[f.tournament]);
  assert.deepEqual(memberCards.map(c=>c.id),native.pairs.map(g=>g.card_id));
  assert.deepEqual(await counts(f),{...before,matches:before.matches+3,sessions:before.sessions+3,pairs:before.pairs+2,nines:before.nines+4});
});

// A setup change in a hypothetical ordering never leaks to the next case.
async function isolated(f, run) {
  const rollback = new Error('test rollback');
  try { await f.db.transaction(async tx => { await run(tx); throw rollback; }); }
  catch (error) { if (error!==rollback) throw error; }
}
async function actorSQL(tx, actor) {
  await tx.exec('set local role authenticated');
  await tx.query("select set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','authenticated',true)",[actor]);
}

// Read the durable jobs (including IDs, keys and full-precision timestamps), never claim them.
const notificationJobs = async f => (await f.rows('select to_jsonb(j) as job from public.notification_jobs j order by id')).map(r => r.job);

test('new 2027 planning rules never reinterpret an already published Friday sheet or replay its reminders', async t => {
  const f=await field(t,{throughMigration:48}), blue=f.blueSide.slice(0,2), white=f.whiteSide.slice(0,2);
  await f.db.query("update public.tournaments set edition_year=2027,slug='hereford-cup-2027' where id=$1",[f.tournament]);
  await f.db.query('update public.profiles set handicap_index=0 where id=any($1)',[blue.concat(white)]);
  const draft=await f.draft({cap:2}), request=randomUUID();
  const payload={...f.layout(),groups:[slot('texas','08:00',blue,[]),slot('texas','08:12',[],white),slot('pairs','13:40',blue,white)]};
  payload.texas.required_tee_shots=1;payload.pairs.tie_rule='no_award';
  const saved=await f.publish(payload,draft.version,request),native=await nativeGroups(f);
  await f.call(blue[0],"select public.submit_pair_scramble_gross($1,$2,1,'cardinal',1,5) as value",[f.tournament,native.pairs[0].card_id]);
  const ledger=async()=>f.rows('select id,hole,gross,submitted_by,revision from public.pair_scramble_scores order by id');
  const previouslyPlayed=await ledger(),publishedCards=await nativeGroups(f),jobs=await notificationJobs(f),all=await counts(f);
  assert.equal(previouslyPlayed.length,1);assert.equal(saved.sheet.texas.required_tee_shots,1);assert.equal(saved.sheet.pairs.tie_rule,'no_award');
  const dir=new URL('../supabase/migrations/',import.meta.url),upgrade=(await readdir(dir)).filter(n=>/^(049|050|051|052)_.*\.sql$/.test(n)).sort();
  assert.deepEqual(upgrade.map(n=>n.slice(0,3)),['049','050','051','052']);
  for(const name of upgrade)await f.db.exec(await readFile(new URL(name,dir),'utf8'));
  assert.deepEqual(await f.read(white[1]),saved,'players see the original receipt');
  assert.deepEqual(await f.publish(payload,draft.version,request),saved,'a lost acknowledgement replays the original decision, not a new layout');
  assert.deepEqual(await nativeGroups(f),publishedCards);
  assert.deepEqual(await ledger(),previouslyPlayed);assert.deepEqual(await counts(f),all);
  assert.deepEqual(await notificationJobs(f),jobs,'install and identical replay do not enqueue, cancel, or dispatch reminders');
});

// Refuse in the afternoon planner, after the morning matches and their jobs were inserted.
async function refusePairInsert(f, publish) {
  await f.db.exec(`create function public.friday_fixture_refuse() returns trigger language plpgsql as $$
    begin raise exception 'Fixture native refusal'; end; $$;
    create trigger friday_fixture_refuse before insert on public.pair_scramble_matches for each row execute function public.friday_fixture_refuse()`);
  try { await assert.rejects(publish(),/fixture native refusal/i); }
  finally { await f.db.exec('drop trigger friday_fixture_refuse on public.pair_scramble_matches; drop function public.friday_fixture_refuse()'); }
}

test('Friday publication keeps both native 12-hour reminders and exact replay leaves the outbox untouched', async t => {
  const f = await field(t), done = await f.draft({cap:2}), request = randomUUID();
  // A July Friday next year stays ahead of 017's real clock and uses Eastern daylight time.
  const [{thu, fri, sat}] = await f.rows(`select (d-1)::text thu,d::text fri,(d+1)::text sat from
    (select date_trunc('week',make_date(extract(year from current_date)::int+1,7,7))::date+4 as d) dates`);
  await f.db.query('update public.tournaments set starts_on=$2,ends_on=$3 where id=$1',[f.tournament,thu,sat]);
  const blue = f.blueSide.slice(0,2), white = f.whiteSide.slice(0,2);
  const payload = {...f.layout(), date:fri, groups:[slot('texas','08:00',blue,[],fri),
    slot('texas','08:12',[],white,fri),slot('pairs','13:30',blue,white,fri)]};

  // A real, unrelated reschedule must retain its change notice and replacement reminder.
  const match = {tournament_id:f.tournament,course_id:f.tee.course_id,name:'Saturday singles',session:'Saturday',starts_at:`${sat}T09:00:00-04:00`};
  const segments = [{segment_number:1,start_hole:1,end_hole:18,format:'singles',scoring_mode:'gross',point_value:1,players:f.players.slice(0,2)}];
  const save = m => f.call(f.admin,'select public.save_match_plan($1,$2) as value',[JSON.stringify(m),JSON.stringify(segments)]);
  const id = await save(match), moved = `${sat}T10:15:00-04:00`;
  assert.equal(await save({...match,id,starts_at:moved}),id);
  const before = await notificationJobs(f), control = before.filter(j => j.source_type==='match' && j.source_id===id);
  const jobKind = j => `${j.notification_type}:${j.status}`;
  assert.deepEqual(control.map(jobKind).sort(),['reminder:cancelled','reminder:queued','schedule_change:queued']);
  const change = control.find(j => j.notification_type==='schedule_change');
  assert.deepEqual([Date.parse(change.payload.old_starts_at),Date.parse(change.payload.new_starts_at)],[Date.parse(match.starts_at),Date.parse(moved)]);
  assert.match(change.body,/9:00 AM .*10:15 AM/);
  assert.equal(Date.parse(control.find(j => jobKind(j)==='reminder:queued').scheduled_for),Date.parse(`${fri}T22:15:00-04:00`));

  assert.equal((await f.read()).sheet,null);
  assert.equal((await f.call(f.organizer,'select public.get_captain_draft($1) as value',[f.tournament])).version,done.version);
  assert.deepEqual(await notificationJobs(f),before,'preview reads must not enqueue anything');
  await assert.rejects(f.publish(payload,done.version-1,request),/draft version/i);
  assert.deepEqual(await notificationJobs(f),before,'a rejected confirmation must not change any job');
  await refusePairInsert(f,() => f.publish(payload,done.version,request));
  assert.deepEqual(await notificationJobs(f),before,'a late refusal must roll back both morning reminders');
  assert.equal((await f.read()).sheet,null);

  const published = await f.publish(payload,done.version,request), after = await notificationJobs(f);
  assert.deepEqual(await f.publish(payload,done.version,request),published);
  assert.deepEqual(await notificationJobs(f),after,'exact replay must not replace, cancel or add a job');
  await assert.rejects(f.publish(payload,done.version,randomUUID()),/different confirmation/i);
  assert.deepEqual(await notificationJobs(f),after);

  const cards = published.sheet.groups.filter(g => g.kind==='texas').map(g => g.card_id);
  assert.equal(cards.length,2);
  const byCard = cards.map(id => after.filter(j => j.source_type==='match' && j.source_id===id));
  assert.deepEqual(after.filter(j => j.source_type!=='match' || !cards.includes(j.source_id)),before,'all unrelated jobs, including the Saturday reschedule, are unchanged');
  assert.deepEqual(byCard.map(jobs => jobs.map(jobKind).sort()),[['reminder:queued'],['reminder:queued']]);
  for (const [i,[job]] of byCard.entries()) {
    assert.equal(job.tournament_id,f.tournament);
    assert.equal(Date.parse(job.payload.starts_at),Date.parse(payload.groups[i].starts_at));
    assert.equal(Date.parse(job.scheduled_for),Date.parse(`${thu}T${['20:00','20:12'][i]}:00-04:00`));
  }
  assert.deepEqual(await f.rows('select id from public.notification_deliveries'),[]);
});

test('publication validates both complete drafted fields, dated and ordered ET slots, and native venue prerequisites before saving', async t => {
  const f=await field(t), done=await f.draft(), before=await counts(f);
  for (const [label,edit,why] of [
    ['one missing afternoon foursome',p=>p.groups.pop(), /every|exactly once|complete field/i],
    ['no Texas',p=>p.groups=p.groups.slice(3), /every|both|complete field/i],
    ['no pairs',p=>p.groups=p.groups.slice(0,3), /every|both|complete field/i],
    ['duplicated instead of missing players',p=>p.groups[2].white=p.groups[1].white, /every|exactly once|duplicate/i],
    ['wrong sides',p=>[p.groups[3].blue,p.groups[3].white]=[p.groups[3].white,p.groups[3].blue], /side|team/i],
    ['nonparticipant',p=>p.groups[1].white[0]=f.organizer, /draft|side/i],
    ['mixed Texas card',p=>{p.groups[0].blue=p.groups[0].blue.slice(0,2);p.groups[0].white=p.groups[1].white;}, /single side|one side|one Cup side/i],
    ['unequal pairs',p=>{p.groups[3].white.pop();p.groups[3].blue.push(f.blueSide[3]);}, /two Blue|2 Blue|2\+2/i],
    ['unexpected kind',p=>p.groups[1].kind='single', /kind|Texas or pairs/i],
    ['missing blank side',p=>delete p.groups[0].white, /blue|side|group/i],
    ['null player',p=>p.groups[0].blue[1]=null, /player|member|UUID|side/i],
    ['slot is not a flat UUID array',p=>p.groups[0].blue=[p.groups[0].blue], /player|UUID|side/i],
    ['power-of-two roster not required but work is bounded',p=>p.groups=Array(65).fill(p.groups[0]), /64|size|limit/i],
    ['oversized submission',p=>p.padding='x'.repeat(70000), /size|limit|confirmation/i],
    ['absent instant offset',p=>p.groups[0].starts_at=`${day}T08:00:00`, /instant|offset/i],
    ['same instant in two notations',p=>p.groups[1].starts_at=`${day}T12:00:00Z`, /order|distinct/i],
    ['reordered slots',p=>p.groups.reverse(), /order/i],
    ['Texas afternoon',p=>p.groups[2].starts_at=`${day}T12:20:00-04:00`, /morning/i],
    ['pairs morning',p=>p.groups[3].starts_at=`${day}T10:20:00-04:00`, /afternoon/i],
    ['UTC Friday but local Thursday',p=>p.groups[0].starts_at=`${day}T02:00:00Z`, /Friday|date/i],
    ['Thursday in trip',p=>p.date='2027-03-18', /Friday/i],
    ['Friday outside trip',p=>p.date='2027-03-26', /bounds|trip|tournament dates/i],
    ['ambiguous date',p=>p.date='03/19/2027', /date|YYYY-MM-DD/i],
    ['wrong event course even with a valid tee',p=>Object.assign(p.texas,{course_id:p.pairs.course_id,tee_id:p.pairs.tee_id}), /No\. 3|course/i],
    ['wrong afternoon venue',p=>Object.assign(p.pairs,{course_id:p.texas.course_id,tee_id:p.texas.tee_id}), /No\. 4|course/i],
    ['unrelated tee',p=>p.texas.tee_id=p.pairs.tee_id, /tee/i],
    ['minimum cannot fit a four',p=>p.texas.required_tee_shots=5, /impossible|minimum/i],
    ['missing minimum',p=>delete p.texas.required_tee_shots, /tee shot|minimum|rule/i],
    ['missing tie rule',p=>delete p.pairs.tie_rule, /tie|rule/i],
    ['unknown tie rule',p=>p.pairs.tie_rule='replay', /tie|rule/i],
  ]) {
    const p=f.layout(); edit(p);
    await assert.rejects(f.publish(p,done.version,randomUUID()), why, label);
  }
  const valid=f.layout();
  for (const [label,sql,args,why] of [
    ['missing tournament dates','update public.tournaments set starts_on=null where id=$1',[f.tournament],/dates|trip|bounds/i],
    ['inactive No. 3','update public.courses set active=false where id=$1',[valid.texas.course_id],/active|available/i],
    ['future course',"update public.courses set available_from='2027-03-20' where id=$1",[valid.pairs.course_id],/active|available/i],
    ['unrated Texas tee','update public.tees set rating=null where id=$1',[valid.texas.tee_id],/rated|rating/i],
    ['unrated pairs tee','update public.tees set slope=null where id=$1',[valid.pairs.tee_id],/rated|rating/i],
    ['missing Texas hole','delete from public.holes where tee_id=$1 and hole_number=18',[valid.texas.tee_id],/holes|indexes/i],
    ['invalid pairs indexes','update public.holes set stroke_index=null where tee_id=$1 and hole_number=18',[valid.pairs.tee_id],/holes|indexes/i],
    ['redrafted member',"update public.tournament_memberships set team='silver' where tournament_id=$1 and user_id=$2",[f.tournament,f.blue],/side|roster|draft/i],
    ['inactive confirmed member',"update public.tournament_memberships set status='pending' where tournament_id=$1 and user_id=$2",[f.tournament,f.white],/active|roster|draft/i],
  ]) await isolated(f,async tx=>{
    await tx.query(sql,args); await actorSQL(tx,f.organizer);
    await assert.rejects(tx.query(PUBLISH,[f.tournament,randomUUID(),done.version,JSON.stringify(valid)]),why,label);
  });
  assert.deepEqual(await f.read(),{tournament_id:f.tournament,sheet:null});
  assert.deepEqual(await counts(f),before);
});

test('an open draft is not final; early close admits exactly the four confirmed players, not the unpicked pool or other members',async t=>{
  const f=await field(t), extra=f.blueSide[2];
  await assert.rejects(f.publish(f.layout(),0,randomUUID()),/finish|close/i);
  const open=await f.draft({cap:2,extra:[extra]});
  const p=f.layout(); p.groups=[slot('texas','08:00',f.blueSide.slice(0,2),[]),slot('texas','08:10',[],f.whiteSide.slice(0,2)),
    slot('pairs','13:30',f.blueSide.slice(0,2),f.whiteSide.slice(0,2))];
  assert.equal(open.status,'open');
  await assert.rejects(f.publish(p,open.version,randomUUID()),/complete|finish|close/i);
  const closed=await f.call(f.organizer,'select public.close_captain_draft($1,$2) as value',[f.tournament,open.version]);
  assert.equal(closed.status,'closed');
  await assert.rejects(f.publish(p,open.version,randomUUID()),/version|draft changed/i);
  const wrong=structuredClone(p); wrong.groups[0].blue[1]=extra;
  await assert.rejects(f.publish(wrong,closed.version,randomUUID()),/draft|side/i);
  const saved=await f.publish(p,closed.version,randomUUID());
  assert.deepEqual(saved.sheet.groups.map(g=>[g.blue,g.white]),p.groups.map(g=>[g.blue,g.white]));
});

test('only the authorized edition can publish under its archive lock; exact competing confirmations replay, different ones never mint cards',async t=>{
  const f=await field(t), done=await f.draft(), initial=f.layout(), req1=randomUUID();
  const pending=await f.add('Pending','player','pending'), outsider=await f.add('Other organizer');
  const other=(await f.rows(`insert into public.tournaments(name,slug,edition_year,status,created_by)
    values('Different annual event','other-friday-event',2100,'open',$1) returning id`,[f.admin]))[0].id;
  await f.db.query('delete from public.tournament_memberships where user_id=$1 and tournament_id=$2',[outsider,f.tournament]);
  await f.db.query(`insert into public.tournament_memberships(user_id,tournament_id,role,status) values($1,$2,'admin','active')
    on conflict(tournament_id,user_id) do update set role='admin',status='active'`,[outsider,other]);
  for(const actor of [pending,outsider]) await assert.rejects(f.read(actor),{code:'42501'});
  for(const actor of [pending,outsider,f.blue]) await assert.rejects(f.publish(initial,done.version,req1,actor),{code:'42501'});
  for(const sql of [GET,PUBLISH]) await assert.rejects(f.db.transaction(async tx=>{
    await tx.exec('set local role anon'); await tx.query(sql,sql===GET?[f.tournament]:[f.tournament,req1,done.version,JSON.stringify(initial)]);
  }),{code:'42501'});
  for(const table of ['friday_tee_sheets','friday_tee_groups']) {
    const col=table==='friday_tee_sheets'?'id':'starts_at';
    for (const sql of [`select * from public.${table}`,`update public.${table} set ${col}=${col}`,`delete from public.${table}`,`insert into public.${table} default values`,`truncate public.${table}`]) {
      await assert.rejects(f.as(f.organizer,sql),{code:'42501'});
    }
  }
  const spectator=await f.add('Non-playing active member');
  const before=await counts(f);
  await assert.rejects(f.publish(initial,done.version-1,req1),/draft version|draft changed/i);
  // PGlite queues transactions. Inspect the actual PostgreSQL lock while held,
  // then race queued retries; this is not a two-backend isolation test.
  const submit=(payload,id)=>f.db.transaction(async tx=>{
    await actorSQL(tx,f.organizer);
    const saved=(await tx.query(PUBLISH,[f.tournament,id,done.version,JSON.stringify(payload)])).rows[0].value;
    assert.equal((await tx.query(`select exists(select 1 from pg_locks where pid=pg_backend_pid() and locktype='advisory' and granted
      and mode='ExclusiveLock' and objsubid=1 and ((classid::bigint << 32) | objid::bigint)=hashtextextended($1,0)) held`,[f.tournament])).rows[0].held,true);
    return saved;
  });
  const alternative=structuredClone(initial), req2=randomUUID(); alternative.pairs.tie_rule='no_award';
  const competing=await Promise.allSettled([submit(initial,req1),submit(alternative,req2)]);
  assert.deepEqual(competing.map(v=>v.status).sort(),['fulfilled','rejected']);
  assert.match(competing.find(v=>v.status==='rejected').reason.message,/already published|confirmation conflict/i);
  const winner=competing.find(v=>v.status==='fulfilled').value;
  const [p,req]=winner.sheet.id===req1?[initial,req1]:[alternative,req2];
  const first=await Promise.all([submit(p,req),submit(p,req)]); assert.deepEqual(first,[winner,winner]);
  const original=await nativeGroups(f), after=await counts(f);
  assert.deepEqual(after,{...before,matches:before.matches+3,sessions:before.sessions+3,pairs:before.pairs+2,nines:before.nines+4});
  assert.deepEqual(await f.read(spectator),first[0]);
  assert.deepEqual(await f.read(outsider,other),{tournament_id:other,sheet:null});
  assert.ok(original.pairs.every(g=>g.tie_rule===p.pairs.tie_rule));
  const changed=structuredClone(p); changed.pairs.tie_rule=p.pairs.tie_rule==='no_award'?'split':'no_award';
  for(const [payload,version,id] of [[changed,done.version,req],[p,done.version-1,req],[p,done.version,randomUUID()]])
    await assert.rejects(f.publish(payload,version,id),/already published|confirmation conflict/i);
  for (const sql of ["update public.tournaments set status='complete' where id=$1", "update public.tournaments set status='archived' where id=$1"]) {
    await isolated(f,async tx=>{ await tx.query(sql,[f.tournament]); await actorSQL(tx,f.organizer);
      assert.deepEqual((await tx.query(GET,[f.tournament])).rows[0].value,first[0]);
      await assert.rejects(tx.query(PUBLISH,[f.tournament,req,done.version,JSON.stringify(p)]),/archived|current/i);
    });
  }
  assert.deepEqual(await nativeGroups(f),original); assert.deepEqual(await counts(f),after);
});

const texasPlan=(f,p,g,id=null) => [JSON.stringify({tournament_id:f.tournament,...(id?{id}:{}),name:'Manual Texas',session_label:'Prior round',
  starts_at:g.starts_at,course_id:p.texas.course_id,tee_id:p.texas.tee_id,required_tee_shots:1}),
  JSON.stringify([{label:'Existing group',side:'cardinal',squad_number:1,player_ids:g.blue}])];
const SAVE_TEXAS='select public.save_texas_scramble_plan($1,$2) as id';
const SAVE_PAIRS="select public.save_pair_scramble_match($1,$2,$3,'Manual match',$4,$5,$6,$7,'split',true) as id";
const pairPlan=(f,p,g,id=randomUUID(),version=0)=>[f.tournament,id,version,p.pairs.course_id,p.pairs.tee_id,g.blue,g.white];

test('existing manual scorecards are never claimed, duplicated, or overwritten; a refusal leaves no unilateral Friday cards',async t=>{
  const f=await field(t), done=await f.draft(), p=f.layout(), args=[f.tournament,randomUUID(),done.version,JSON.stringify(p)];
  for (const kind of ['texas','pairs','undated']) await isolated(f,async tx=>{
    await actorSQL(tx,f.admin);
    if(kind==='texas') {
      const x=(await tx.query(SAVE_TEXAS,texasPlan(f,p,{...p.groups[0],starts_at:`${day}T08:03:00-04:00`}))).rows[0].id;
      const q=(await tx.query('select id from public.texas_scramble_squads where session_id=$1',[x])).rows[0].id;
      await actorSQL(tx,f.blue); await tx.query('select public.submit_texas_scramble_hole($1,1,5,$2)',[q,f.blue]);
    } else if (kind==='pairs') {
      const {id}=(await tx.query(SAVE_PAIRS,pairPlan(f,p,p.groups[3]))).rows[0];
      await actorSQL(tx,f.blue); await tx.query("select public.submit_pair_scramble_gross($1,$2,1,'cardinal',1,5)",[f.tournament,id]);
    } else {
      const [a,b]=[f.blueSide[0],f.whiteSide[0]];
      await tx.query('select public.save_match_plan($1,$2)',[JSON.stringify({tournament_id:f.tournament,course_id:null,name:'Unscheduled manual card',session:'Unscheduled'}),
        JSON.stringify([{segment_number:1,start_hole:1,end_hole:18,format:'singles',scoring_mode:'gross',point_value:1,
          players:[{user_id:a,side:'cardinal',team:'cardinal',playing_order:1},{user_id:b,side:'silver',team:'silver',playing_order:2}]}])]);
    }
    await tx.exec('reset role'); const prior=await snapshot(tx); await actorSQL(tx,f.organizer);
    await tx.exec('savepoint manual_preflight');
    await assert.rejects(tx.query(PUBLISH,args),/manual|overlap|existing.*card/i,kind);
    await tx.exec('rollback to savepoint manual_preflight');
    assert.equal((await tx.query(GET,[f.tournament])).rows[0].value.sheet,null);
    await tx.exec('reset role'); assert.deepEqual(await snapshot(tx),prior);
  });
  // An unrelated dated, already-scored match in this edition stays intact.
  const saturday={...p.groups[0],starts_at:'2027-03-20T08:00:00-04:00'};
  const [{id:session}]=await f.as(f.organizer,SAVE_TEXAS,texasPlan(f,p,saturday));
  const [{id:squad}]=await f.rows('select id from public.texas_scramble_squads where session_id=$1',[session]);
  await f.as(f.blue,'select public.submit_texas_scramble_hole($1,1,5,$2)',[squad,f.blue]);
  const holes=()=>f.rows('select * from public.texas_scramble_hole_scores where squad_id=$1',[squad]);
  const existing=await holes();
  const before=await counts(f);
  await refusePairInsert(f,() => f.publish(p,done.version,args[1]));
  assert.deepEqual(await counts(f),before); assert.equal((await f.read()).sheet,null); assert.deepEqual(await holes(),existing);
  // Refuse to issue a receipt if a native writer returns a different layout.
  await f.db.exec(`create function public.friday_fixture_shift() returns trigger language plpgsql as $$
    begin new.starts_at:=new.starts_at+interval '1 minute'; return new; end; $$;
    create trigger friday_fixture_shift before insert on public.matches for each row execute function public.friday_fixture_shift()`);
  await assert.rejects(f.publish(p,done.version,args[1]),/native.*review|review.*native/i);
  assert.deepEqual(await counts(f),before); assert.equal((await f.read()).sheet,null);
  await f.db.exec('drop trigger friday_fixture_shift on public.matches; drop function public.friday_fixture_shift()');
  const saved=await f.publish(p,done.version,args[1]); assert.equal(saved.sheet.groups.length,p.groups.length);
  assert.deepEqual(await holes(),existing);
});

// Owner/organizer snapshots compare every field, including row IDs and times.
async function snapshot(db) {
  const tables=['tournaments','tournament_events','captain_drafts','captain_draft_entries','matches','match_players','match_segments','match_segment_players',
    'rounds','scores','match_hole_outcomes','texas_scramble_sessions','texas_scramble_squads','texas_scramble_squad_players',
    'texas_scramble_hole_scores','team_score_correction_audit','match_result_audit','pair_scramble_matches','pair_scramble_nines','pair_scramble_scores',
    'pair_scramble_audit','legacy_editions','legacy_results','notification_jobs','notification_deliveries','notification_preferences'];
  const state={};
  for(const table of tables) state[table]=(await db.query(`select to_jsonb(r) row from public.${table} r order by to_jsonb(r)`)).rows.map(r=>r.row);
  return state;
}

test('047 accepts a real zero but honors the optional needs-entry marker when installed',async t=>{
  const f=await field(t), done=await f.draft(), p=f.layout();
  await f.db.exec('alter table public.profiles add column handicap_needs_entry boolean not null default false');
  await f.db.query('update public.profiles set handicap_index=0,handicap_needs_entry=true where id=$1',[f.blue]);
  await assert.rejects(f.publish(p,done.version,randomUUID()),/handicap|index/i);
  assert.equal((await f.read()).sheet,null);
  await f.db.query('update public.profiles set handicap_needs_entry=false where id=$1',[f.blue]);
  assert.equal((await f.publish(p,done.version,randomUUID())).sheet.groups.length,p.groups.length);
});

test('published native cards resist old editors, new ambiguous plans and structural drift while all score and correction paths still work',async t=>{
  const f=await field(t), done=await f.draft({cap:2}), p=f.layout(), req=randomUUID();
  p.groups=[slot('texas','08:07',f.blueSide.slice(0,2),[]),slot('texas','08:17',[],f.whiteSide.slice(0,2)),
    slot('pairs','13:47',f.blueSide.slice(0,2),f.whiteSide.slice(0,2))];
  const saved=await f.publish(p,done.version,req), before=await nativeGroups(f);
  const [b,w,pair]=saved.sheet.groups;
  const [q]=await f.rows('select * from public.texas_scramble_squads where match_id=$1',[b.card_id]);
  const [ws]=await f.rows('select * from public.texas_scramble_squads where match_id=$1',[w.card_id]);
  const replacement={...p.groups[2],blue:[...p.groups[2].blue].reverse()};
  await assert.rejects(f.as(f.organizer,SAVE_PAIRS,pairPlan(f,p,replacement,pair.card_id,1)),/published Friday|Friday sheet/i);
  await assert.rejects(f.as(f.organizer,SAVE_TEXAS,texasPlan(f,p,{...p.groups[0],starts_at:`${day}T08:30:00-04:00`},q.session_id)),/published Friday|Friday sheet/i);
  await assert.rejects(f.as(f.organizer,SAVE_PAIRS,pairPlan(f,p,p.groups[2])),/manual|overlap/i);
  await assert.rejects(f.as(f.organizer,SAVE_TEXAS,texasPlan(f,p,p.groups[0])),/manual|overlap/i);
  // All of these can be legitimate writes on an ordinary unlinked card. Even
  // with owner access, a published playing-card pointer or lineup cannot move.
  for(const [sql,args] of [
    ['update public.matches set starts_at=starts_at+interval \'10 minutes\' where id=$1',[b.card_id]],
    ['update public.texas_scramble_sessions set required_tee_shots=3 where id=$1',[q.session_id]],
    ["update public.texas_scramble_squads set side='silver' where id=$1",[q.id]],
    ['delete from public.texas_scramble_squad_players where squad_id=$1 and user_id=$2',[q.id,f.blue]],
    ['delete from public.match_segment_players where segment_id=$1 and user_id=$2',[q.segment_id,f.blue]],
    ['delete from public.match_players where match_id=$1 and user_id=$2',[b.card_id,f.blue]],
    ["insert into public.match_players(match_id,user_id,team) values($1,$2,'cardinal')",[b.card_id,f.organizer]],
    ['update public.match_segments set start_hole=2 where id=$1',[q.segment_id]],
    ["update public.pair_scramble_matches set tie_rule='no_award' where id=$1",[pair.card_id]],
  ]) await assert.rejects(f.db.query(sql,args),/published Friday|Friday sheet/i);
  assert.deepEqual(await nativeGroups(f),before); assert.deepEqual(await f.read(),saved);
  let firstTexas;
  for(const [group,squad] of [[b,q],[w,ws]]) {
    const players=group.blue.concat(group.white);
    for(let n=1;n<=18;n++) {
      const actor=players[(n-1)%2];
      const result=await f.call(actor,'select public.submit_texas_scramble_hole($1,$2,3,$3) as value',[squad.id,n,actor]);
      if(!firstTexas) firstTexas=result.hole;
      if(n===18) assert.equal(result.finalized,true);
    }
  }
  await f.as(f.organizer,"select public.correct_team_score_entry('texas_scramble_hole',$1,'Reviewed shared strokes',4,$2,null)",[firstTexas.id,f.blue]);
  let firstPair;
  for(const n of [1,2,3,4,5,10,11,12,13,14]) {
    const score=(await f.as(f.blue,"select * from public.submit_pair_scramble_gross($1,$2,1,'cardinal',$3,3)",[f.tournament,pair.card_id,n]))[0];
    firstPair??=score;
    await f.as(f.white,"select public.submit_pair_scramble_gross($1,$2,1,'silver',$3,10)",[f.tournament,pair.card_id,n]);
  }
  await f.as(f.organizer,"select public.correct_pair_scramble_gross($1,$2,'cardinal',1,$3,1,4,'Organizer verified')",[f.tournament,pair.card_id,firstPair.id]);
  const tally=await counts(f); assert.deepEqual([tally.rounds,tally.scores,tally.texas_holes,tally.pair_holes],[0,0,36,20]);
  assert.deepEqual(await f.rows('select gross_score from public.texas_scramble_hole_scores where id=$1',[firstTexas.id]),[{gross_score:4}]);
  assert.deepEqual(await f.rows('select gross,revision from public.pair_scramble_scores where id=$1',[firstPair.id]),[{gross:4,revision:2}]);
  assert.deepEqual(await f.read(f.white),saved); assert.deepEqual(await f.publish(p,done.version,req),saved);
  await f.db.exec("insert into public.legacy_editions(edition_year,venue,destination,status,published) values(2099,'Test venue','Test destination','planned',false)");
  const archive=()=>f.call(f.organizer,'select to_jsonb(public.complete_tournament_archive($1)) as value',[f.tournament]);
  const edition=await archive(); assert.equal(edition.published,true); assert.deepEqual(await archive(),edition);
  const resultRows=await f.rows(`select source_match_id,source_id,source_type from public.legacy_results where edition_id=$1`,[edition.id]);
  assert.deepEqual(resultRows.filter(r=>r.source_match_id).map(r=>r.source_match_id).sort(),[b.card_id,w.card_id].sort());
  assert.deepEqual(resultRows.filter(r=>r.source_type==='pair_scramble').map(r=>r.source_id).sort(),
    (await f.rows('select id from public.pair_scramble_nines where match_id=$1 order by id',[pair.card_id])).map(n=>n.id));
  assert.deepEqual(await f.read(f.blue),saved);
  await assert.rejects(f.publish(p,done.version,req),/current|archived/i);
  // Even an inconsistent legacy status must not authorize writes over a linked archive.
  await isolated(f,async tx=>{ await tx.query("update public.tournaments set status='live' where id=$1",[f.tournament]); await actorSQL(tx,f.organizer);
    await assert.rejects(tx.query(PUBLISH,[f.tournament,req,done.version,JSON.stringify(p)]),/current|archived/i);
  });
});

test('upgrading a scored and archived 046 database twice leaves every existing card, result, score and audit unchanged',async t=>{
  const f=await createMixedEntryFixture({throughMigration:46}); t.after(()=>f.db.close());
  await playExistingFormats(f);
  const pair=randomUUID();
  await f.as(f.admin,SAVE_PAIRS,[f.tournament,pair,0,f.tee.course_id,f.tee.id,[f.blue,f.bluePartner],[f.white,f.whitePartner]]);
  let first;
  for(const hole of [1,2,3,4,5,10,11,12,13,14]) {
    const [score]=await f.as(f.blue,"select * from public.submit_pair_scramble_gross($1,$2,1,'cardinal',$3,3)",[f.tournament,pair,hole]);
    first??=score;
    await f.as(f.white,"select public.submit_pair_scramble_gross($1,$2,1,'silver',$3,6)",[f.tournament,pair,hole]);
  }
  await f.as(f.admin,"select public.correct_pair_scramble_gross($1,$2,'cardinal',1,$3,1,4,'Prior season correction')",[f.tournament,pair,first.id]);
  await f.db.exec("insert into public.legacy_editions(edition_year,venue,destination,status,published) values(2099,'Existing venue','Test destination','planned',false)");
  const archive=async()=>(await f.as(f.admin,'select to_jsonb(public.complete_tournament_archive($1)) as edition',[f.tournament]))[0].edition;
  const edition=await archive(), original=await snapshot(f.db);
  assert.equal(original.scores.length,18); assert.equal(original.texas_scramble_hole_scores.length,2);
  assert.equal(original.pair_scramble_scores.length,20); assert.equal(original.pair_scramble_audit.length,1);
  assert.ok(original.match_result_audit.length>0); assert.ok(original.legacy_results.some(r=>r.edition_id===edition.id));
  const sql=await readFile(migration,'utf8'); await f.db.exec(sql); await f.db.exec(sql);
  assert.deepEqual(await snapshot(f.db),original); assert.deepEqual(await archive(),edition);
  assert.deepEqual(await f.as(f.blue,GET,[f.tournament]),[{value:{tournament_id:f.tournament,sheet:null}}]);
  assert.deepEqual((await f.db.query('select (select count(*)::int from public.friday_tee_sheets) sheets,(select count(*)::int from public.friday_tee_groups) groups')).rows,[{sheets:0,groups:0}]);
  assert.deepEqual(await snapshot(f.db),original);
});
