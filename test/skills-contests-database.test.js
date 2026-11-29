import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';

const migration = new URL('../supabase/migrations/045_skills_contests.sql', import.meta.url);
const view = (f, name, who = f.organizer) => f.as(who, `select * from public.${name} where tournament_id=$1 order by 1,2`, [f.tournament]);
async function fixture(t, throughMigration = 45) {
  const f = await createMixedEntryFixture({ throughMigration });
  t.after(() => f.db.close());
  f.organizer = f.bluePartner;
  await f.as(f.admin, "select public.set_tournament_member_role($1,$2,'admin')", [f.tournament, f.organizer]);
  for (const [id, name] of [[f.blue, 'Blue One'], [f.white, 'White One'], [f.organizer, 'Blue Two'], [f.whitePartner, 'White Two']]) {
    await f.db.query('update public.profiles set display_name=$2 where id=$1', [id, name]);
  }
  f.start = async (kind, who = f.organizer) => (await f.as(who, 'select public.start_skills_contest($1,$2) as id', [f.tournament, kind]))[0].id;
  f.read = async (who = f.organizer) => (await f.as(who, 'select public.get_skills_contests($1) as sheet', [f.tournament]))[0].sheet;
  f.save = async (id, rev, player, stage, attempts = null, strokes = null, note = null, reason = null, who = f.organizer) =>
    (await f.as(who, 'select public.save_skills_entry($1,$2,$3,$4,$5,$6,$7,$8,$9) as rev',
      [f.tournament, id, rev, player, stage, attempts, strokes, note, reason]))[0].rev;
  f.confirm = async (id, rev, podium, counts, points, note, who = f.organizer) => (await f.as(who,
    'select public.confirm_skills_podium($1,$2,$3,$4,$5,$6,$7) as rev', [f.tournament,id,rev,podium,counts,points,note]))[0].rev;
  f.end = async (id, rev, pts, why, who = f.organizer) => (await f.as(who,
    'select public.end_skills_without_points($1,$2,$3,$4,$5) as rev', [f.tournament,id,rev,pts,why]))[0].rev;
  f.reopen = async (id, rev, why, who = f.organizer) => (await f.as(who,
    'select public.reopen_skills_contest($1,$2,$3,$4) as rev', [f.tournament,id,rev,why]))[0].rev;
  f.remove = async (id, rev, player, stage, why) => (await f.as(f.organizer,
    'select public.remove_skills_entry($1,$2,$3,$4,$5,$6) as rev', [f.tournament,id,rev,player,stage,why]))[0].rev;

  return f;
}

test('long drive preserves each attempt and explicit misses; qualifying order is descending, not a podium', async t => {
  const f = await fixture(t), id = await f.start('long_drive');
  let rev = await f.save(id, 1, f.blue, 'qualifying', [null, 245.25, 222]);
  rev = await f.save(id, rev, f.white, 'qualifying', [260]);
  rev = await f.save(id, rev, f.organizer, 'qualifying', [null, null]);
  rev = await f.save(id, rev, f.white, 'final', [null, 271], null, 'Won the last pair');
  const { contests: [event], editable } = await f.read(f.blue);
  assert.equal(editable, false);
  assert.deepEqual(event.entries.map(e => [e.stage,e.player_id,e.best_yards,e.drive_attempts]), [
    ['qualifying',f.white,260,[260]], ['qualifying',f.blue,245.25,[null,245.25,222]],
    ['qualifying',f.organizer,null,[null,null]], ['final',f.white,271,[null,271]]]);
  assert.equal(event.entries.some(e => e.player_id===f.whitePartner), false, 'absent is not a recorded miss');
  assert.equal(event.counts_for_cup, null);
  assert.deepEqual(event.podium, []);
  assert.equal(event.revision, rev);
  assert.equal(event.state, 'running');
  assert.deepEqual(await view(f, 'skills_cup_rows'), []);
  for (const attempts of [null, [], [0], [-4], [234.567], ['NaN']]) {
    await assert.rejects(f.save(id, rev, f.whitePartner, 'qualifying', attempts), /attempt|yards/i);
  }
  await assert.rejects(f.save(id, rev, f.whitePartner, 'final', [300]), /qualifying/i);
  await assert.rejects(f.save(id, rev, f.organizer, 'final', [300]), /qualifying/i);
  await assert.rejects(f.save(id, rev-1, f.blue, 'elimination', [299]), /revision/i);
  await assert.rejects(f.save(id, rev, f.blue, 'qualifying', [250]), /correction reason/i);
  assert.equal((await f.read()).contests[0].revision, rev);
  const updated = await f.save(id, rev, f.blue, 'qualifying', [null, 250, 222], null, null, 'Card checked');
  const [last] = await f.as(f.organizer, 'select * from public.skills_contest_audit where event_id=$1 and revision=$2', [id,updated]);
  assert.deepEqual([last.actor_id,last.reason,last.before_value.drive_attempts,last.after_value.drive_attempts],
    [f.organizer,'Card checked',[null,245.25,222],[null,250,222]]);
});

test('a fourth qualifying or knockout drive cannot improve the recorded result',async t=>{
  const f=await fixture(t),id=await f.start('long_drive');
  await assert.rejects(f.save(id,1,f.blue,'qualifying',[235,null,240,300]),/three|3 attempts/i);
  const rev=await f.save(id,1,f.blue,'qualifying',[235,null,240]);
  for(const round of ['elimination','final']) await assert.rejects(f.save(id,rev,f.blue,round,[210,220,230,290]),/three|3 attempts/i);
  const [contest]=(await f.read()).contests;
  assert.equal(contest.revision,rev); assert.deepEqual(contest.entries.map(e=>[e.stage,e.best_yards]),[['qualifying',240]]);
});

test('Cradle orders only seven-hole qualifying totals; later elimination, final and chip-off results stay separate', async t => {
  const f = await fixture(t), id = await f.start('cradle');
  let rev = await f.save(id, 1, f.blue, 'qualifying', null, 25);
  rev = await f.save(id, rev, f.white, 'qualifying', null, 22);
  rev = await f.save(id, rev, f.white, 'elimination', null, null, 'Advanced on the eighth');
  rev = await f.save(id, rev, f.white, 'final', null, null, 'Tied the final hole');
  rev = await f.save(id, rev, f.white, 'tiebreak', null, null, 'Chip-off: closest to the pin');
  for (const [stage,attempts,strokes,note] of [['qualifying',null,6],['qualifying',[212],22],['qualifying',null,null],['final',null,22,'Win'],['final',null,null,'  '],['chip',null,null,'Won']]) {
    await assert.rejects(f.save(id, rev, f.blue, stage, attempts, strokes, note), /Cradle|qualifying|stage|result/i);
  }
  const { contests: [event] } = await f.read(f.white);
  assert.deepEqual(event.entries.map(e => [e.stage,e.player_id,e.qualifying_strokes,e.result_note]), [
    ['qualifying',f.white,22,null], ['qualifying',f.blue,25,null], ['elimination',f.white,null,'Advanced on the eighth'],
    ['final',f.white,null,'Tied the final hole'], ['tiebreak',f.white,null,'Chip-off: closest to the pin']]);
  assert.deepEqual(event.podium, []);
  assert.deepEqual(await view(f, 'skills_cup_rows'), []);
});

async function qualifiers(f, kind) {
  const id = await f.start(kind);
  let rev = 1;
  for (const [i, p] of [f.blue,f.white,f.organizer,f.whitePartner].entries()) {
    rev = await f.save(id, rev, p, 'qualifying', kind==='long_drive' ? [[251],[251],[237],[null]][i] : null,
      kind==='cradle' ? [21,21,24,28][i] : null);
  }
  return { id, rev };
}
const ledger = async (f, who=f.blue) => (await view(f, 'skills_cup_rows', who)).sort((a,b) => a.display_order-b.display_order);

for (const kind of ['long_drive','cradle']) {
  test(`${kind}: manual tie decision, explicit amounts, frozen names/sides and stable idempotent award rows`, async t => {
    const f = await fixture(t), { id,rev } = await qualifiers(f,kind);
    const podium = [f.white,f.blue,f.organizer], points = kind==='cradle' ? [1.5,1,0.5] : [1,0.5,0];
    const reason = kind==='cradle' ? 'White One won the chip-off.' : 'White One won the drive-off.';
    for (const [entrants,counts,pts,why,expected=rev] of [
      [podium,null,points,reason], [podium,true,null,reason], [podium,true,[1,null,0],reason], [podium,true,[1,-0.5,0],reason],
      [podium,true,[1,0.25,0],reason], [podium,true,['NaN',1,0],reason], [podium,true,[1,1],reason], [podium,false,points,reason],
      [podium,true,points,' \t'], [podium,true,points,reason,rev-1], [podium,true,points,reason,null],
      [[f.blue,f.blue,f.white],true,points,reason], [[f.blue,f.white],true,points,reason], [[f.blue,null,f.white],true,points,reason],
      [[f.blue,f.white,randomUUID()],true,points,reason], ...(kind==='long_drive' ? [[[f.whitePartner,f.white,f.blue],true,points,reason]] : [])]) {
      await assert.rejects(f.confirm(id,expected,entrants,counts,pts,why), /choose|point|entrant|reason|decision|revision|qualifying|place/i);
    }
    await assert.rejects(f.confirm(id,rev,podium,true,points,reason,f.blue), /administrator/i);
    assert.deepEqual(await ledger(f), []);
    const finalRev = await f.confirm(id,rev,podium,true,points,reason);
    assert.equal(await f.confirm(id,rev,podium,true,points,reason), finalRev, 'exact replay is a read, not another award');
    await assert.rejects(f.confirm(id,rev,podium,true,points,'Something else'), /revision|reopen/i);
    const eventName = kind==='cradle' ? 'The Cradle' : 'Long Drive';
    const rows = await ledger(f);
    assert.deepEqual(rows.map(r => [r.event_name,r.result_label,Number(r.blue_points),Number(r.white_points)]), [
      [eventName,'1st · White One · White',0,points[0]], [eventName,'2nd · Blue One · Blue',points[1],0],
      [eventName,'3rd · Blue Two · Blue',points[2],0]]);
    assert.equal(new Set(rows.map(r=>r.source_id)).size,3);
    assert.deepEqual((await view(f,'skills_cup_events')).map(r=>[r.event_id,r.finished]), [[id,true]]);
    let event = (await f.read()).contests[0];
    assert.deepEqual([event.state,event.revision,event.counts_for_cup,event.decision_note],['confirmed',finalRev,true,reason]);
    assert.deepEqual(event.podium.map(p=>[p.player_id,p.side,p.points]), [[f.white,'silver',points[0]],[f.blue,'cardinal',points[1]],[f.organizer,'cardinal',points[2]]]);
    assert.equal((await f.as(f.organizer,"select * from public.skills_contest_audit where event_id=$1 and action='confirm'",[id])).length,1);
    await f.as(f.admin,"select public.set_tournament_member_team($1,$2,'cardinal')",[f.tournament,f.white]);
    await f.db.query("update public.profiles set display_name='Renamed' where id=$1",[f.white]);
    assert.deepEqual(await ledger(f), rows, 'membership/profile edits must not rewrite confirmed awards');
    await assert.rejects(f.save(id,finalRev,f.white,'final',null,null,'Different outcome'), /reopen/i);
    await assert.rejects(f.reopen(id,finalRev,'  '), /reason/i);
    const openRev = await f.reopen(id,finalRev,'Reviewed the original final card');
    assert.deepEqual(await ledger(f), []);
    const withdrawn=(await f.read()).contests[0];
    assert.deepEqual(withdrawn.podium, []);
    assert.deepEqual(withdrawn.previous_decision.podium.map(p=>[p.display_name,p.points]), [['White One',points[0]],['Blue One',points[1]],['Blue Two',points[2]]]);
    assert.equal(Object.hasOwn((await f.read(f.blue)).contests[0],'previous_decision'),false);
    assert.equal((await view(f,'skills_cup_events'))[0].finished,false);
    await f.confirm(id,openRev,[f.blue,f.white,f.organizer],true,points,'Rechecked the final; Blue One won.');
    const fixed = await ledger(f);
    assert.deepEqual(fixed.map(p=>p.source_id),rows.map(p=>p.source_id),'source identities survive changes of occupant');
    assert.deepEqual(fixed.map(p=>p.result_label),['1st · Blue One · Blue','2nd · Renamed · Blue','3rd · Blue Two · Blue']);
    const [opened] = await f.as(f.organizer,"select * from public.skills_contest_audit where event_id=$1 and action='reopen'",[id]);
    assert.deepEqual([opened.actor_id,opened.reason,opened.before_value.podium[0].display_name],[f.organizer,'Reviewed the original final card','White One']);
  });
}

test('a no-Cup podium and explicit cancellation both end a registered contest without awards', async t => {
  const f = await fixture(t), { id,rev }=await qualifiers(f,'cradle');
  await f.confirm(id,rev,[f.white,f.blue,f.organizer],false,[0,0,0],'Exhibition only; chip-off decided first.');
  let event=(await f.read()).contests[0];
  assert.deepEqual([event.counts_for_cup,event.podium.length,event.podium.map(p=>p.points)],[false,3,[0,0,0]]);
  assert.deepEqual(await ledger(f),[]);
  const other=await f.start('long_drive');
  for(const [pts,why] of [[null,'Cancelled'],[[0,0,null],'Cancelled'],[[0,0,0.5],'Cancelled'],[[0,0,0],' ']]) {
    await assert.rejects(f.end(other,1,pts,why),/zero|reason/i);
  }
  const closed=await f.end(other,1,[0,0,0],'Rained out before qualifying');
  assert.equal(await f.end(other,1,[0,0,0],'Rained out before qualifying'),closed);
  event=(await f.read()).contests.find(e=>e.id===other);
  assert.deepEqual([event.state,event.counts_for_cup,event.podium],['closed_no_points',false,[]]);
  assert.deepEqual((await view(f,'skills_cup_events')).map(r=>[r.finished,r.no_cup_awards]),[[true,true],[true,true]]);
  assert.deepEqual(await ledger(f),[]);
});

test('mistaken entries can be withdrawn with an audit; do not orphan later-stage results', async t => {
  const f=await fixture(t),{id,rev}=await qualifiers(f,'long_drive');
  const next=await f.save(id,rev,f.blue,'final',[290]);
  await assert.rejects(f.remove(id,next,f.blue,'qualifying','Wrong player'), /later stage/i);
  await assert.rejects(f.save(id,next,f.blue,'qualifying',[null],null,null,'Wrong player'), /later stage/i);
  await assert.rejects(f.remove(id,next,f.blue,'final',' '), /reason/i);
  const r=await f.remove(id,next,f.blue,'final','Wrong player in final');
  const end=await f.remove(id,r,f.blue,'qualifying','Wrong player on sheet');
  assert.equal((await f.read()).contests[0].entries.some(e=>e.player_id===f.blue),false);
  const [a]=await f.as(f.organizer,'select * from public.skills_contest_audit where event_id=$1 and revision=$2',[id,end]);
  assert.deepEqual([a.action,a.actor_id,a.reason,a.before_value.drive_attempts,a.after_value],['remove_entry',f.organizer,'Wrong player on sheet',[251],null]);
});


test('both counted schedules aggregate exactly; oversized or missing podium names never create an unarchivable award',async t=>{
  const f=await fixture(t),long=await qualifiers(f,'long_drive'),cradle=await qualifiers(f,'cradle');
  for(const name of ['', 'n'.repeat(121)]) {
    await f.db.query('update public.profiles set display_name=$2 where id=$1',[f.blue,name]);
    await assert.rejects(f.confirm(long.id,long.rev,[f.blue,f.white,f.organizer],true,[1,0.5,0.5],'Organizer checked'),/display name/i);
    assert.deepEqual(await ledger(f),[]);
  }
  await f.db.query("update public.profiles set display_name='Blue One' where id=$1",[f.blue]);
  await f.confirm(long.id,long.rev,[f.blue,f.white,f.organizer],true,[1,0.5,0.5],'Blue won the drive-off');
  await f.confirm(cradle.id,cradle.rev,[f.white,f.blue,f.whitePartner],true,[1.5,1,0.5],'White won the chip-off');
  const rows=await ledger(f);
  assert.deepEqual(rows.map(r=>[r.display_order,r.event_name]),[[1,'Long Drive'],[2,'Long Drive'],[3,'Long Drive'],[4,'The Cradle'],[5,'The Cradle'],[6,'The Cradle']]);
  assert.equal(new Set(rows.map(r=>r.source_id)).size,6);
  assert.deepEqual((await f.as(f.blue,'select sum(blue_points)::text as blue,sum(white_points)::text as white from public.skills_cup_rows where tournament_id=$1',[f.tournament]))[0],{blue:'2.5',white:'2.5'});
  assert.deepEqual((await f.db.query('select (select count(*)::int from public.matches where tournament_id=$1) as matches,(select count(*)::int from public.rounds) as rounds,(select count(*)::int from public.scores) as scores',[f.tournament])).rows,[{matches:0,rounds:0,scores:0}]);
});


test('only active same-tournament readers see score sheets and awards; clients cannot write tables or call private helpers', async t => {
  const f=await fixture(t),{id,rev}=await qualifiers(f,'cradle');
  const outsider=randomUUID(), other=randomUUID();
  await f.db.query("insert into auth.users(id,email) values($1,'outside-skills@local.test')",[outsider]);
  await f.db.query("insert into public.tournaments(id,name,slug,edition_year,status,created_by) values($1,'Other','other-skills',2098,'open',$2)",[other,f.admin]);
  await f.db.query("update public.tournament_memberships set role='admin',status='active' where tournament_id=$1 and user_id=$2",[other,outsider]);
  await assert.rejects(f.save(id,rev,outsider,'qualifying',null,21),/active member/i);
  await f.as(f.admin,'select public.set_tournament_member_team($1,$2,null)',[f.tournament,f.blue]);
  await assert.rejects(f.confirm(id,rev,[f.blue,f.white,f.organizer],true,[1,0.5,0.5],'Card checked'),/side/i);
  await f.as(f.admin,"select public.set_tournament_member_team($1,$2,'cardinal')",[f.tournament,f.blue]);
  await f.as(f.admin,"select public.delete_tournament_membership($1,$2,'Disposable membership check')",[f.tournament,f.whitePartner]);
  await assert.rejects(f.confirm(id,rev,[f.blue,f.white,f.whitePartner],true,[1,0.5,0.5],'Card checked'),/active entrant/i);
  await f.confirm(id,rev,[f.blue,f.white,f.organizer],true,[1,0.5,0.5],'Drive-off checked');
  for(const who of [outsider,f.whitePartner]) {
    await assert.rejects(f.read(who),/active tournament access/i);
    await assert.rejects(f.start('long_drive',who),/administrator/i);
    await assert.rejects(f.reopen(id,rev+1,'Not my edition',who),/administrator/i);
    for (const table of ['skills_contests','skills_entries','skills_places','skills_contest_audit','skills_cup_events','skills_cup_rows']) {
      assert.deepEqual(await view(f,table,who),[],`${table} must not leak scores, names or private history`);
    }
  }
  for (const table of ['skills_contests','skills_entries','skills_places','skills_contest_audit','skills_cup_events','skills_cup_rows']) {
    const [acl]=(await f.db.query(`select has_table_privilege('authenticated',$1,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as writes,
      has_table_privilege('anon',$1,'SELECT') as anon,has_table_privilege('authenticated',$1,'SELECT') as reads`,[table])).rows;
    assert.deepEqual(acl,{writes:false,anon:false,reads:true});
    await assert.rejects(f.as(f.organizer,`delete from public.${table} where tournament_id=$1`,[f.tournament]),/permission denied|cannot delete|not automatically updatable/i);
  }
  assert.deepEqual(await view(f,'skills_contest_audit',f.blue),[]);
  const bind=(await f.as(outsider,"select public.start_skills_contest($1,'cradle') as id",[other]))[0].id;
  await assert.rejects(f.as(outsider,'select public.reopen_skills_contest($1,$2,1,$3)',[other,id,'Crossed scopes']),/not found/i);
  assert.notEqual(bind,id);
  const api=(await f.db.query(`select p.proname,has_function_privilege('authenticated',p.oid,'EXECUTE') as auth,
    has_function_privilege('anon',p.oid,'EXECUTE') as anon from pg_proc p where p.pronamespace='public'::regnamespace and p.proname like '%skills%'`)).rows;
  assert.deepEqual(api.filter(p=>p.auth).map(p=>p.proname).sort(), ['confirm_skills_podium','end_skills_without_points','get_skills_contests','remove_skills_entry','reopen_skills_contest','save_skills_entry','start_skills_contest']);
  assert.equal(api.some(p=>p.anon),false);
  assert.equal((await f.read()).contests[0].history.at(-1).action,'start');
  assert.equal(Object.hasOwn((await f.read(f.blue)).contests[0],'history'),false);
});

test('all skill writes freeze after publication even if status regresses; the archive lock is held through commit', async t=>{
  const f=await fixture(t),{id,rev}=await qualifiers(f,'cradle');
  await f.db.transaction(async tx=>{
    await tx.exec('set local role authenticated');
    await tx.query("select set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','authenticated',true)",[f.organizer]);
    await tx.query('select public.confirm_skills_podium($1,$2,$3,$4,true,$5,$6)',[f.tournament,id,rev,[f.blue,f.white,f.organizer],[1,0.5,0.5],'Chip-off witnessed']);
    const [lock]=(await tx.query(`select exists(select from pg_locks where pid=pg_backend_pid() and locktype='advisory' and granted and mode='ExclusiveLock' and objsubid=1
      and ((classid::bigint << 32) | objid::bigint)=hashtextextended($1::text,0)) as held`,[f.tournament])).rows;
    assert.equal(lock.held,true);
  });
  await f.as(f.admin,"update public.tournaments set starts_on='2099-03-20',ends_on='2099-03-21' where id=$1",[f.tournament]);
  await f.as(f.admin,"insert into public.legacy_editions(edition_year,venue,destination,status,published) values(2099,'Fixture','Fixture','planned',false)");
  const {id:match}=await f.plan({backMode:'individual_scores',outcomeFormat:'singles'});
  const card=Array.from({length:18},(_,i)=>({hole_number:i+1,gross_score:4}));
  for(const p of [f.blue,f.white]) await f.saveScores(p,await f.openRound(p,match),card);
  await f.complete(f.white,match);
  await f.as(f.organizer,'select public.complete_tournament_archive($1)',[f.tournament]);
  const [published]=(await f.db.query('select published from public.legacy_editions where source_tournament_id=$1',[f.tournament])).rows;
  assert.equal(published.published,true);
  const baseline=[await f.read(),await ledger(f),await view(f,'skills_contest_audit')];
  assert.equal(baseline[0].editable,false);
  for(const status of ['complete','archived','live']) {
    await f.as(f.admin,'update public.tournaments set status=$2 where id=$1',[f.tournament,status]);
    for(const action of [()=>f.start('long_drive'),()=>f.save(id,rev+1,f.blue,'final',null,null,'X'),()=>f.remove(id,rev+1,f.blue,'qualifying','X'),
      ()=>f.confirm(id,rev,[f.blue,f.white,f.organizer],true,[1,0.5,0.5],'Chip-off witnessed'),()=>f.end(id,rev+1,[0,0,0],'X'),()=>f.reopen(id,rev+1,'X')]) {
      await assert.rejects(action(),/completed or archived/i);
    }
    assert.deepEqual([await f.read(),await ledger(f),await view(f,'skills_contest_audit')],baseline);
  }
});

test('042 upgrade and migration replay preserve populated records, stable slot IDs and the invoker-view contracts', async t=>{
  const f=await fixture(t,42),sql=await readFile(migration,'utf8');
  const plan=await f.plan();
  const prior=(await f.db.query('select * from public.matches where id=$1',[plan.id])).rows;
  await f.db.exec(sql);
  const {id,rev}=await qualifiers(f,'long_drive');
  await f.confirm(id,rev,[f.blue,f.white,f.organizer],true,[1,0.5,0.5],'Final drive-off recorded');
  const before=[await f.read(),await ledger(f),await view(f,'skills_contest_audit')];
  await f.db.exec(sql);
  assert.deepEqual([await f.read(),await ledger(f),await view(f,'skills_contest_audit')],before);
  assert.deepEqual((await f.db.query('select * from public.matches where id=$1',[plan.id])).rows,prior);
  const views=(await f.db.query(`select tablename,columnname,typename from (select c.relname as tablename,a.attname as columnname,t.typname as typename,a.attnum as n
    from pg_class c join pg_attribute a on a.attrelid=c.oid and a.attnum>0 join pg_type t on t.oid=a.atttypid where c.relname in ('skills_cup_events','skills_cup_rows')
    and c.relkind='v' and 'security_invoker=true'=any(c.reloptions)) v order by tablename,n`)).rows;
  assert.deepEqual(views.map(r=>[r.columnname,r.typename]), [['tournament_id','uuid'],['event_id','uuid'],['finished','bool'],['no_cup_awards','bool'],['tournament_id','uuid'],['source_id','uuid'],
    ['display_order','int4'],['event_name','text'],['result_label','text'],['blue_points','numeric'],['white_points','numeric']]);
});


test('itinerary alone never registers a skills blocker; only an organizer can explicitly start each kind once', async t => {
  const f = await fixture(t);
  assert.deepEqual(await view(f, 'skills_cup_events'), []);
  await assert.rejects(f.start('long_drive', f.blue), /administrator/i);
  await assert.rejects(f.start('scramble'), /contest kind/i);
  const id = await f.start('long_drive');
  assert.equal(await f.start('long_drive'), id);
  assert.deepEqual(await view(f, 'skills_cup_events'), [{ tournament_id: f.tournament, event_id: id, finished: false, no_cup_awards: false }]);
  const other = await f.start('cradle');
  assert.notEqual(other, id);
  assert.equal((await view(f, 'skills_cup_events')).length, 2);
});
