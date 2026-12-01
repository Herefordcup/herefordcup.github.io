import assert from 'node:assert/strict';
import test from 'node:test';
import { legacyField } from './fixtures/cup-legacy-setup.mjs';

// The 052 general planner remains a supported source of native mixed scorecards.
// This is an explicit setup action on one saved match, never a migration backfill.
test('an empty 052 mixed card can open just the unfinished individual leg; neither a blank standard card nor a missing course qualifies',async t=>{
  const f=await legacyField(t),out={...f.nine,segment_number:1,format:'fourball',handicap_allowance:90,players:f.players,entry_mode:'hole_outcomes'};
  const ind={...f.nine,segment_number:2,start_hole:10,end_hole:18}; // Only two of the four golfers play this nine.
  const mixed=await f.plan([out,ind]),noCourse=await f.plan([out,ind],{course_id:null});
  const signature='public.save_match_plan_with_entry_modes(jsonb,jsonb)';
  const grants=()=>f.rows('select pg_get_userbyid(proowner) owner,proacl::text acl from pg_proc where oid=$1::regprocedure',[signature]);
  const previousGrants=await grants();await f.migrate(52,56);await f.migrate(55,56);
  assert.deepEqual(await grants(),previousGrants);
  const blank=await f.plan([f.nine]),pureWinners=await f.plan([out]);
  const indexes={[f.blue]:23.4,[f.white]:6.5};
  for(const [match,reason] of [[blank,/no individual round/i],[pureWinners,/no unfinished/i],[noCourse,/no saved course/i]]) {
    await assert.rejects(f.finish({match,indexes}),reason);assert.deepEqual(await f.rows('select id from public.rounds where match_id=$1',[match]),[]);
  }
  await assert.rejects(f.finish({actor:f.white,match:mixed,indexes}),/administrator/i);
  const roundUsers=()=>f.rows('select user_id,course_id,tee_id,course_handicap,cup_handicap_index from public.rounds where match_id=$1 order by course_handicap',[mixed]);
  const unchanged=()=>Promise.all([
    f.rows('select * from public.matches where id=$1',[mixed]),f.rows('select * from public.match_segments where match_id=$1 order by id',[mixed]),
    f.rows('select * from public.match_players where match_id=$1 order by user_id',[mixed]),
    f.rows('select a.* from public.match_segment_players a join public.match_segments s on s.id=a.segment_id where s.match_id=$1 order by a.segment_id,a.user_id',[mixed]),
    f.rows('select * from public.match_hole_outcomes order by id'), f.rows('select * from public.scores order by id'),
    f.rows('select * from public.match_result_audit order by id'),f.rows("select public.get_public_tournament_preview()->'totals' as totals"),
  ]);
  const before=await unchanged();assert.deepEqual(await roundUsers(),[]);
  const opened=await f.finish({match:mixed,indexes});assert.equal(opened.length,2);
  assert.deepEqual(await roundUsers(),[[f.white,7],[f.blue,23]].map(([user_id,course_handicap])=>({user_id,course_handicap,
    course_id:f.tee.course_id,tee_id:f.tee.id,cup_handicap_index:null})));
  assert.deepEqual(await unchanged(),before,'setup neither binds the card, scores, awards, audits, nor modifies a lineup');
  await assert.rejects(f.finish({match:mixed,indexes}),/no missing/i);
  const second=await f.plan([out,ind]); // Old planner still works, but extra outcome-only golfers cannot be requested.
  await assert.rejects(f.finish({match:second,indexes:{...indexes,[f.whitePartner]:-1.5}}),/changed/i);
  assert.deepEqual(await f.rows('select id from public.rounds where match_id=$1',[second]),[]);
  const [outcome,individual]=await f.rows('select * from public.match_segments where match_id=$1 order by segment_number',[mixed]);
  const holes=Array.from({length:9},(_,i)=>({hole_number:i+10,gross_score:4}));
  for(const r of opened)await f.saveScores(r.user_id,r.id,holes);
  assert.equal((await f.complete(f.white,mixed)).finalized,false);
  for(let n=1;n<=5;++n)await f.saveOutcome(f.whitePartner,outcome.id,n,'cardinal'); // Outcome-only golfer, no round needed.
  const [result]=await f.rows('select status,cup_tee_id from public.matches where id=$1',[mixed]);
  assert.deepEqual(result,{status:'final',cup_tee_id:null});
  assert.deepEqual(await f.rows('select segment_id,hole_number,winner from public.match_hole_outcomes where segment_id=$1 order by hole_number',[outcome.id]),
    Array.from({length:5},(_,i)=>({segment_id:outcome.id,hole_number:i+1,winner:'cardinal'})));
  assert.deepEqual(await f.rows('select id,status,entry_mode from public.match_segments where match_id=$1 order by segment_number',[mixed]),
    [{id:outcome.id,status:'final',entry_mode:'hole_outcomes'},{id:individual.id,status:'final',entry_mode:'individual_scores'}]);
  assert.equal((await roundUsers()).length,2);
});
