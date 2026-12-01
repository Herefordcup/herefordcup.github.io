import assert from 'node:assert/strict';
import test from 'node:test';
import { legacyField } from './fixtures/cup-legacy-setup.mjs';

const nativeTables = ['tournaments','tournament_memberships','profiles','matches','match_segments','match_players','match_segment_players',
  'rounds','scores','score_correction_audit','match_result_audit','match_hole_outcomes','team_score_correction_audit','match_commentaries',
  'notification_jobs','legacy_editions','legacy_results'];
async function snapshot(f) {
  const state = {};
  for (const table of nativeTables) state[table] = (await f.rows(`select to_jsonb(x) as row from public.${table} x order by to_jsonb(x)`)).map(r=>r.row);
  return state;
}

test('052 partly scored Singles: the organizer finishes ONLY the missing round; both original golfers can continue scoring', async t => {
  const f = await legacyField(t);
  const other = await f.plan(), practice = await f.openRound(f.white,null), otherEdition = await f.plan([{...f.nine,end_hole:18}],{tournament_id:f.tournament});
  await f.saveScores(f.white,practice,[{hole_number:1,gross_score:7}]);
  const otherRound = await f.openRound(f.white,otherEdition); await f.saveScores(f.white,otherRound,[{hole_number:1,gross_score:6}]);
  const beforeUpgrade = await snapshot(f);
  await f.migrate(52,55);
  // Matchup-only Play reads the assigned player's own persisted tee. The missing golfer has none;
  // even the global organizer correctly cannot convert this played card via the side planner.
  const ownRound = actor => f.as(actor,'select id,course_id,tee_id,course_handicap from public.rounds where match_id=$1 and user_id=$2',[f.id,actor]);
  assert.deepEqual(await ownRound(f.white),[]);
  assert.deepEqual(await ownRound(f.blue),[{id:f.round,course_id:f.tee.course_id,tee_id:f.tee.id,course_handicap:1}]);
  await assert.rejects(f.as(f.admin,'select public.save_cup_side_match_plan($1,$2,$3)',[JSON.stringify({...f.fields,id:f.id,enable_side_scoring:true}),JSON.stringify([f.nine]),f.tee.id]),/unbound|round|play/i);
  const old = await snapshot(f);
  const beforeColumns = (table,added) => old[table].map(row=>Object.fromEntries(Object.entries(row).filter(([col])=>col!==added)));
  assert.deepEqual({...old,matches:beforeColumns('matches','cup_tee_id'),rounds:beforeColumns('rounds','cup_handicap_index'),
    scores:beforeColumns('scores','submitted_by')},beforeUpgrade);
  const points=async()=>{const [{totals}]=await f.rows("select public.get_public_tournament_preview()->'totals' as totals");return [totals.blue,totals.white];};
  assert.deepEqual(await points(),[0,0]);
  await f.migrate(55,56); await f.migrate(55,56);
  assert.deepEqual(await snapshot(f),old,'install and replay do not set up any card');
  assert.equal((await f.rows(`select to_regprocedure('public.finish_cup_legacy_round_setup(uuid,uuid,uuid,jsonb)') is not null as available`))[0].available,true,
    'the played card has no supported organizer action to give its other assigned player an individual round');
  const receipt = await f.finish(), after = await snapshot(f), [added] = await ownRound(f.white);
  assert.deepEqual(added,{id:added.id,course_id:f.tee.course_id,tee_id:f.tee.id,course_handicap:7});
  assert.deepEqual(receipt,[{...added,user_id:f.white,match_id:f.id}]);
  const newRows = after.rounds.filter(r=>r.id===added.id);
  assert.equal(newRows.length,1); assert.equal(newRows[0].cup_handicap_index,null);
  assert.deepEqual({...after,rounds:after.rounds.filter(r=>r.id!==added.id)},old,'every other row, timestamp, audit and native value remains byte-equivalent');
  assert.deepEqual(await f.rows('select id from public.rounds where match_id=$1',[other]),[]);
  assert.deepEqual(await f.rows('select id from public.scores where round_id=$1',[added.id]),[]);
  await assert.rejects(f.finish(),/no missing|changed|already/i);
  assert.deepEqual(await snapshot(f),after); assert.deepEqual(await points(),[0,0]);
  const holes = Array.from({length:9},(_,i)=>({hole_number:i+1,gross_score:4}));
  await f.saveScores(f.blue,f.round,holes.slice(1)); assert.equal((await f.complete(f.blue,f.id)).finalized,false);
  await f.saveScores(f.white,added.id,holes); assert.equal((await f.complete(f.white,f.id)).finalized,true);
  assert.deepEqual(await f.rows('select status,differential,holes_played,point_value::int from public.match_segments where match_id=$1',[f.id]),
    [{status:'final',differential:-5,holes_played:5,point_value:1}]);
  assert.deepEqual(await points(),[0,1]);
});

async function refused(f,options,why) {
  const before=await snapshot(f);
  await assert.rejects(f.finish(options),why);
  assert.deepEqual(await snapshot(f),before,'refusal never changes any round, score, membership, result or audit');
}

test('only the exact current edition’s organizer can finish a started unbound card with the reviewed roster and confirmed indexes',async t=>{
  const f=await legacyField(t,{unconfirmed:3}), blank=await f.plan(), foreign=await f.plan([{...f.nine,end_hole:18}],{tournament_id:f.tournament});
  await f.rows('update public.tournaments set edition_year=2027 where id=$1',[f.tournament]); // Same year, different edition.
  const noIndex=await f.plan([{...f.nine,players:[f.players[0],{...f.players[3],playing_order:2}]}]); await f.openRound(f.blue,noIndex);
  await f.migrate(52,56);
  assert.deepEqual(await f.as(f.bluePartner,'select public.is_admin() as global,public.is_tournament_admin($1) as local',[f.cup]),[{global:false,local:true}]);
  const signature='public.finish_cup_legacy_round_setup(uuid,uuid,uuid,jsonb)';
  assert.deepEqual(await f.rows(`select has_function_privilege('authenticated',$1,'execute') as member,
    has_function_privilege('anon',$1,'execute') as guest,has_function_privilege('service_role',$1,'execute') as service`,[signature]),
  [{member:true,guest:false,service:false}]);
  await f.as(f.admin,"select public.set_tournament_member_role($1,$2,'admin')",[f.tournament,f.whitePartner]);
  const [bound]=await f.as(f.bluePartner,'select public.save_cup_side_match_plan($1,$2,$3) as id',[JSON.stringify(f.fields),JSON.stringify([f.nine]),f.tee.id]);
  for(const [opts,why] of [[{actor:f.white},/administrator/i],[{actor:f.whitePartner},/administrator/i],
    [{actor:f.admin,edition:f.tournament,match:foreign},/2027 Cup/i],[{match:foreign},/this edition/i],
    [{match:blank},/no individual round/i],[{match:bound.id},/original individual/i],
    [{indexes:{[f.white]:0}},/changed/i],[{indexes:{[f.blue]:23.4,[f.white]:6.5}},/changed/i],
    [{expected:{segments:[foreign],indexes:{[f.white]:6.5}}},/changed/i],[{tee:null},/tee/i]]) await refused(f,opts,why);
  await f.rows("update public.tournament_memberships set status='pending' where tournament_id=$1 and user_id=$2",[f.cup,f.white]);
  await refused(f,{},/roster/i);
  await f.rows("update public.tournament_memberships set status='active',team='cardinal' where tournament_id=$1 and user_id=$2",[f.cup,f.white]);
  await refused(f,{},/roster/i);
  await f.as(f.admin,"select public.set_tournament_member_team($1,$2,'silver')",[f.cup,f.white]);
  await refused(f,{match:noIndex,indexes:{[f.whitePartner]:0}},/confirm.*handicap/i);
  await f.as(f.admin,'select public.set_tournament_member_handicap($1,$2,0)',[f.cup,f.white]);
  await refused(f,{},/indexes changed/i);
  await f.rows("update public.matches set status='cancelled' where id=$1",[f.id]);await refused(f,{},/unfinished/i);
  await f.rows("update public.matches set status='scheduled' where id=$1",[f.id]);
  await f.as(f.admin,"select public.set_tournament_member_role($1,$2,'player')",[f.cup,f.bluePartner]);
  await refused(f,{indexes:{[f.white]:0}},/administrator/i);
  const [saved]=await f.finish({actor:f.admin,indexes:{[f.white]:0}});assert.equal(saved.course_handicap,0);
  await f.rows("update public.matches set status='final' where id=$1",[f.id]);await refused(f,{actor:f.admin},/unfinished/i);
  await f.rows("update public.tournaments set status='complete' where id=$1",[f.cup]);await refused(f,{actor:f.admin},/current|archived/i);
});

test('Best Ball keeps different historical tees, ignores differences on the unplayed nine, and opens only the two missing individual rounds',async t=>{
  const f=await legacyField(t,{unconfirmed:3}), ball={...f.nine,format:'fourball',handicap_allowance:90,players:f.players};
  const id=await f.plan([ball]);
  const [{id:chosen}]=await f.rows(`insert into public.tees(course_id,name,rating_category,rating,slope,rating_par,par)
    values($1,'Copper','U',71,113,70,72) returning id`,[f.tee.course_id]);
  await f.rows('insert into public.holes(tee_id,hole_number,par,stroke_index) select $1,n,4,n from generate_series(1,18)n',[chosen]);
  const ra=await f.openRound(f.blue,id,f.tee.id,-2), rb=await f.openRound(f.white,id,f.alternate.id,17);
  await f.saveScores(f.blue,ra,[{hole_number:1,gross_score:3}]);await f.saveScores(f.white,rb,[{hole_number:1,gross_score:4}]);
  await f.migrate(52,56);
  const opts={match:id,tee:chosen,indexes:{[f.bluePartner]:0,[f.whitePartner]:-1.5}};
  await refused(f,opts,/confirm.*handicap/i); // No partial insert for the other missing partner.
  await f.as(f.admin,'select public.set_tournament_member_handicap($1,$2,-1.5)',[f.cup,f.whitePartner]);
  await refused(f,opts,/compatible stroke indexes/i); // Both tees have valid SI permutations, but disagree on this net nine.
  await f.rows('update public.holes set stroke_index=null where tee_id=$1',[f.alternate.id]);
  await f.rows('update public.holes set stroke_index=case when hole_number<=9 then hole_number else 28-hole_number end where tee_id=$1',[f.alternate.id]);
  const before=await snapshot(f),added=await f.finish(opts),after=await snapshot(f);
  assert.deepEqual(added.map(r=>[r.user_id,r.course_handicap]).sort(),[[f.bluePartner,1],[f.whitePartner,0]].sort());
  assert.equal(added.every(r=>r.match_id===id && r.tee_id===chosen && r.course_id===f.tee.course_id),true);
  assert.deepEqual({...after,rounds:after.rounds.filter(r=>!added.some(a=>a.id===r.id))},before);
  assert.equal(after.rounds.length,before.rounds.length+2);
  assert.deepEqual(after.rounds.filter(r=>added.some(a=>a.id===r.id)).map(r=>[r.id,r.tee_id,r.course_handicap,r.cup_handicap_index]).sort(),
    added.map(a=>[a.id,chosen,a.course_handicap,null]).sort());
  await refused(f,opts,/no missing/i);
});

test('mixed entry and historical closed nines do not open rounds for outcome-only or finished players',async t=>{
  const f=await legacyField(t);
  const fourball={...f.nine,segment_number:2,start_hole:10,end_hole:18,format:'fourball',entry_mode:'hole_outcomes',players:f.players,handicap_allowance:90};
  const mixed=await f.plan([f.nine,fourball]), closed=await f.plan([f.nine,{...f.nine,segment_number:2,start_hole:10,end_hole:18,players:[f.players[0],{...f.players[3],playing_order:2}]}]);
  for(const m of [mixed,closed])await f.openRound(f.blue,m);
  await f.rows("update public.match_segments set status='final' where match_id=$1 and start_hole=10",[closed]);
  await f.migrate(52,56);
  for(const match of [mixed,closed]) {
    const before=await snapshot(f),[added]=await f.finish({match}),after=await snapshot(f);
    assert.deepEqual(added,{id:added.id,match_id:match,course_id:f.tee.course_id,tee_id:f.tee.id,user_id:f.white,course_handicap:7});
    assert.deepEqual({...after,rounds:after.rounds.filter(r=>r.id!==added.id)},before);
  }
});

test('an old opened round whose player was replaced before scoring is not authority to populate a new roster',async t=>{
  const f=await legacyField(t), match=await f.plan(), original=await f.openRound(f.blue,match);
  const replacement=f.players.slice(2).map((p,i)=>({...p,playing_order:i+1}));
  assert.equal(await f.plan([{...f.nine,players:replacement}],{id:match}),match);
  await f.migrate(52,56);
  assert.deepEqual(await f.rows('select id,user_id from public.rounds where match_id=$1',[match]),[{id:original,user_id:f.blue}]);
  await refused(f,{match,indexes:{[f.bluePartner]:0,[f.whitePartner]:-1.5}},/saved round.*lineup|round.*assignment/i);
});

test('an incompatible historical course and ineligible new tees are reported without changing previously opened rounds',async t=>{
  const f=await legacyField(t), match=await f.plan();await f.openRound(f.blue,match);
  const [another]=await f.rows(`select t.id,t.course_id from public.tees t join public.courses c on c.id=t.course_id
    where c.name='Pinehurst No. 2' and t.name='White' and t.rating_category='M'`);
  assert.equal(await f.plan([f.nine],{id:match,course_id:another.course_id}),match);
  await f.migrate(52,56);
  await refused(f,{match,tee:another.id},/saved round.*different course/i);
  await refused(f,{tee:another.id},/selected course/i);
  const preview=await f.expectedSetup(f.id,{[f.white]:6.5},f.tee.id);
  await f.rows('update public.tees set rating=71.5 where id=$1',[f.tee.id]);
  await refused(f,{expected:preview},/tee.*changed/i);
  await f.rows("update public.tees set name='Blue / White' where id=$1",[f.alternate.id]);
  await refused(f,{tee:f.alternate.id},/non-Blue/i);
  await f.rows("update public.tees set name='Forward',rating=null where id=$1",[f.alternate.id]);
  await refused(f,{tee:f.alternate.id},/rated/i);
  await f.rows('update public.tees set rating=72 where id=$1',[f.alternate.id]);
  await f.rows('update public.holes set stroke_index=null where tee_id=$1 and hole_number=18',[f.alternate.id]);
  await refused(f,{tee:f.alternate.id},/stroke indexes/i);
});

test('a published edition stays byte-equivalent on upgrade, repeat setup and migration replay',async t=>{
  const f=await legacyField(t), white=await f.openRound(f.white,f.id);
  const holes=Array.from({length:9},(_,i)=>({hole_number:i+1,gross_score:4}));
  await f.saveScores(f.blue,f.round,holes.slice(1));await f.saveScores(f.white,white,holes);
  assert.equal((await f.complete(f.white,f.id)).finalized,true);
  const [{edition}]=await f.as(f.admin,'select to_jsonb(public.complete_tournament_archive($1)) as edition',[f.cup]);assert.equal(edition.published,true);
  await f.migrate(52,55);const before=await snapshot(f);assert.equal(before.legacy_results.filter(r=>r.edition_id===edition.id).length,1);
  for(let i=0;i<2;++i){await f.migrate(55,56);await refused(f,{actor:f.admin},/current|archived/i);assert.deepEqual(await snapshot(f),before);}
});

test('grandfathered gross Singles retain their original format and Blue tee; unmatched stroke indexes are not compared on gross holes',async t=>{
  const f=await legacyField(t);
  // Publish under the original uncapped rules before identifying this synthetic edition as the Cup.
  const match=await f.plan([{...f.nine,end_hole:18,scoring_mode:'gross',handicap_allowance:null}],{tournament_id:f.tournament});
  await f.rows("update public.tees set name='Blue' where id=$1",[f.tee.id]);
  const old=await f.openRound(f.blue,match,f.tee.id,9);await f.saveScores(f.blue,old,[{hole_number:1,gross_score:4}]);
  await f.rows("update public.tournaments set slug='unrelated-fixture' where id=$1",[f.cup]);
  await f.rows("update public.tournaments set slug='hereford-cup-2027',edition_year=2027 where id=$1",[f.tournament]);
  await f.migrate(52,56);const before=await snapshot(f);
  const [added]=await f.finish({actor:f.admin,edition:f.tournament,match,tee:f.alternate.id});
  const after=await snapshot(f);
  assert.deepEqual(added,{id:added.id,match_id:match,course_id:f.tee.course_id,tee_id:f.alternate.id,user_id:f.white,course_handicap:7});
  assert.deepEqual({...after,rounds:after.rounds.filter(r=>r.id!==added.id)},before);
  assert.deepEqual(await f.rows('select format,scoring_mode,match_stroke_cap,entry_mode from public.match_segments where match_id=$1',[match]),
    [{format:'singles',scoring_mode:'gross',match_stroke_cap:null,entry_mode:'individual_scores'}]);
});
