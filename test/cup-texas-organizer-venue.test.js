import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile,readdir } from 'node:fs/promises';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';

// A real pre-release Texas lineup, with an old drive minimum and no venue. Go
// through the organizer action rather than changing the players' original card.
test('an organizer can finish venue setup on an old assigned Texas lineup without rebuilding its matchups', async t => {
  const f=await createMixedEntryFixture({throughMigration:48});t.after(()=>f.db.close());
  const rows=async(sql,args=[]) => (await f.db.query(sql,args)).rows;
  const {tournament,admin,blue,bluePartner,white,whitePartner}=f;
  await rows("update public.tournaments set slug='hereford-cup-2027',edition_year=2027 where id=$1",[tournament]);
  for(const id of [white,whitePartner]) await f.as(admin,"select public.set_tournament_member_team($1,$2,'cardinal')",[tournament,id]);
  const [{id}]=await f.as(admin,'select public.save_texas_scramble_plan($1,$2) id',[
    JSON.stringify({tournament_id:tournament,name:'Morning foursome',session_label:'Friday',starts_at:'2027-03-19T13:00:00Z',start_hole:1,end_hole:18,required_tee_shots:3}),
    JSON.stringify([{label:'Morning foursome',side:'cardinal',squad_number:1,player_ids:[blue,bluePartner,white,whitePartner]}]),
  ]);
  const card=async()=>(await f.as(bluePartner,'select to_jsonb(s) card from public.texas_scramble_sessions s where s.id=$1',[id]))[0].card;
  const identities=async()=>f.as(bluePartner,`select q.id,q.match_id,q.segment_id,p.user_id,p.playing_order from public.texas_scramble_squads q
    join public.texas_scramble_squad_players p on p.squad_id=q.id where q.session_id=$1 order by p.playing_order`,[id]);
  const old=await card(), initialIds=await identities();assert.equal(old.tee_id,null);assert.equal(initialIds.length,4);
  const dir=new URL('../supabase/migrations/',import.meta.url);
  for(const filename of (await readdir(dir)).filter(n=>/^\d+_.*\.sql$/.test(n)&&parseInt(n,10)>48).sort()) await f.db.exec(await readFile(new URL(filename,dir),'utf8'));
  assert.deepEqual(await card(),old);assert.deepEqual(await identities(),initialIds);
  const [{ready}]=await rows("select to_regprocedure('public.set_cup_texas_venue(uuid,uuid,timestamptz,uuid,uuid)') is not null ready");
  assert.ok(ready,'the organizer needs a targeted way to finish this saved lineup, not a second plan');
  const [approvedTee]=await rows("select t.id,t.course_id from public.tees t join public.courses c on c.id=t.course_id where c.name='Pinehurst No. 3' and t.name='White' and t.rating_category='M'");
  const [wrongTee]=await rows("select id from public.tees where course_id=$1 and name='Green' and rating_category='M'",[approvedTee.course_id]);
  const set=(actor,stamp=old.updated_at,tee=approvedTee.id)=>f.as(actor,'select public.set_cup_texas_venue($1,$2,$3,$4,$5) as receipt',[tournament,id,stamp,approvedTee.course_id,tee]);
  const nativeFirstChoice=actor=>f.as(actor,'select public.select_texas_scramble_course_tee($1,$2,$3) as receipt',[id,approvedTee.course_id,approvedTee.id]);
  // An old open player page must not become the organizer when it sends a venue choice.
  await assert.rejects(nativeFirstChoice(blue),/organizer|administrator/i);
  assert.deepEqual(await card(),old);assert.deepEqual(await identities(),initialIds);
  await assert.rejects(set(blue),/administrator/i);await assert.rejects(set(admin,'2000-01-01T00:00:00Z'),/changed|refresh/i);
  await assert.rejects(set(admin,old.updated_at,wrongTee.id),/White tee/i);assert.deepEqual(await card(),old);
  await rows("update public.tournament_memberships set role='admin' where user_id=$1 and tournament_id=$2",[whitePartner,tournament]);
  for(const [i,player] of [blue,white,bluePartner].entries())await f.as(admin,'select public.set_tournament_member_handicap($1,$2,$3)',[tournament,player,i]);
  assert.equal((await rows('select handicap_needs_entry from public.profiles where id=$1',[whitePartner]))[0].handicap_needs_entry,true);
  await assert.rejects(set(whitePartner),/confirmed.*handicap|handicap.*confirmed/i);
  assert.deepEqual(await card(),old,'a placeholder zero cannot lock a squad handicap');
  await f.as(admin,'select public.set_tournament_member_handicap($1,$2,0)',[tournament,whitePartner]);
  const [{receipt}]=await set(whitePartner), saved=await card();
  assert.deepEqual(receipt,saved);assert.deepEqual(saved,{...old,course_id:approvedTee.course_id,tee_id:approvedTee.id,updated_at:saved.updated_at,status:'live'});
  assert.deepEqual(await identities(),initialIds,'every participant keeps the original match, segment and squad');
  assert.deepEqual((await nativeFirstChoice(blue))[0].receipt,saved,'existing members may read the same locked venue');
  assert.deepEqual(await rows('select id from public.rounds where match_id=$1',[initialIds[0].match_id]),[]);
  assert.deepEqual(await rows('select id from public.texas_scramble_hole_scores where squad_id=$1',[initialIds[0].id]),[]);
});

test('a new Cup Texas lineup cannot commit without its organizer-selected venue; other editions keep optional setup',async t=>{
  const f=await createMixedEntryFixture();t.after(()=>f.db.close());
  const save=()=>f.as(f.admin,'select public.save_texas_scramble_plan($1,$2) id',[JSON.stringify({tournament_id:f.tournament,name:'Two players',session_label:'Early',starts_at:'2027-03-19T13:00:00Z',start_hole:1,end_hole:18,required_tee_shots:4}),JSON.stringify([{label:'Early group',side:'cardinal',squad_number:1,player_ids:[f.blue,f.bluePartner]}])]);
  const prior=(await save())[0].id;
  await f.db.query("update public.tournaments set slug='hereford-cup-2027',edition_year=2027 where id=$1",[f.tournament]);
  const state=async()=>Promise.all(['texas_scramble_sessions','texas_scramble_squads','matches','match_segments','match_players','notification_jobs'].map(async table=>(await f.db.query(`select to_jsonb(x) as row from public.${table} x order by to_jsonb(x)`)).rows));
  const before=await state();assert.ok(before[0].some(s=>s.row.id===prior && s.row.tee_id===null));
  await assert.rejects(save(),/course and tee|venue/i);
  assert.deepEqual(await state(),before,'refusing a new unfinished Cup plan leaves even the old lineup and reminders unchanged');
});
