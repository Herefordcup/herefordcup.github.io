import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';

const migration = new URL('../supabase/migrations/054_cup_side_hole_scoring.sql', import.meta.url);

async function field(t, throughMigration = 54, missingIndex = -1) {
  const f = await createMixedEntryFixture({ throughMigration });
  t.after(() => f.db.close());
  const rows = async (sql, args = []) => (await f.db.query(sql, args)).rows;
  const [{ id: cup }] = await rows(`insert into public.tournaments(name,slug,edition_year,status,starts_on,ends_on,created_by)
    values('Side scoring fixture','hereford-cup-2027',2027,'live','2027-03-18','2027-03-21',$1) returning id`, [f.admin]);
  const [tee] = await rows(`select t.* from public.tees t join public.courses c on c.id=t.course_id
    where c.name='Fixture links' and t.name='Fixture tee' and t.rating_category='M' and t.rating=72 and t.slope=113
    and (select count(distinct h.stroke_index) from public.holes h where h.tee_id=t.id)=18`);
  assert.ok(tee && tee.id !== f.alternate.id, 'use the verified rated tee on the synthetic course');
  const names = ['First Blue', 'First White', 'Second Blue', 'Second White'];
  for (const [i, p] of f.players.entries()) {
    await rows(`insert into public.tournament_memberships(tournament_id,user_id,role,status,team) values($1,$2,'player','active',$3)
      on conflict (tournament_id,user_id) do update set role='player',status='active',team=excluded.team`, [cup, p.user_id, p.team]);
    if (i === missingIndex) await rows('update public.profiles set display_name=$2 where id=$1', [p.user_id, names[i]]);
    else await rows('update public.profiles set display_name=$2,handicap_index=$3 where id=$1', [p.user_id, names[i], [0, 0, 20, 0][i]]);
  }
  const nine = (start = 1, indexes = [0, 1, 2, 3]) => ({
    segment_number: start === 1 ? 1 : 2, start_hole: start, end_hole: start + 8, format: indexes.length === 2 ? 'singles' : 'fourball',
    scoring_mode: 'net', handicap_allowance: indexes.length === 2 ? 100 : 90, point_value: 1, entry_mode: 'individual_scores',
    players: indexes.map((i, j) => ({ ...f.players[i], playing_order: j + 1 })),
  });
  const savePlan = async (segments = [nine()], bound = true) => {
    const args = [JSON.stringify({ tournament_id: cup, course_id: tee.course_id, name: 'Synthetic matchup', session: 'Weekend',
      starts_at: '2027-03-20T13:00:00Z' }), JSON.stringify(segments)];
    const [{ id }] = bound
      ? await f.as(f.admin, 'select public.save_cup_side_match_plan($1,$2,$3) as id', [...args, tee.id])
      : await f.as(f.admin, 'select public.save_match_plan_with_entry_modes($1,$2) as id', args);
    const saved = await rows('select * from public.match_segments where match_id=$1 order by start_hole', [id]);
    return { id, segments: saved };
  };
  const card = async (actor, match, edition = cup) => (await f.as(actor,
    'select public.get_cup_side_card($1,$2) as card', [edition, match]))[0].card;
  const submit = async (actor, match, segment, hole, scores, options = {}) => (await f.as(actor,
    'select public.submit_cup_side_hole($1,$2,$3,$4,$5,$6) as receipt',
    ['edition' in options ? options.edition : cup, match, segment, 'tee' in options ? options.tee : tee.id, hole, JSON.stringify(scores)]))[0].receipt;
  return { ...f, cup, tee, rows, nine, savePlan, card, submit, names };
}

test('opening a card is read-only and shows only my real segment, matchup and side', async t => {
  const f = await field(t);
  const { id, segments: [front, back] } = await f.savePlan([f.nine(1, [0, 1]), f.nine(10, [2, 1])]);
  const expected = (s, side, indexes) => ({ id: s.id, start_hole: s.start_hole, end_hole: s.end_hole, format: 'singles', status: 'scheduled',
    side, players: indexes.map(i => ({ user_id: f.players[i].user_id, name: f.names[i], side: f.players[i].side })),
    scores: [], differential: 0, holes_played: 0 });
  assert.deepEqual(await f.card(f.blue, id), { actor_id: f.blue, tournament_id: f.cup, match_id: id, course_id: f.tee.course_id,
    tee_id: f.tee.id, match_status: 'scheduled', segments: [expected(front, 'cardinal', [0, 1])] });
  assert.deepEqual((await f.card(f.white, id)).segments, [expected(front, 'silver', [0, 1]), expected(back, 'silver', [2, 1])]);
  await assert.rejects(f.card(f.whitePartner, id), { code: '42501' });
  await assert.rejects(f.card(f.admin, id), { code: '42501' }); // Organizer is not a participant.
  await assert.rejects(f.card(f.white, id, f.tournament), { code: '42501' });
  const legacy = await f.savePlan([f.nine()], false);
  await assert.rejects(f.card(f.white, legacy.id), { code: '42501' });
  assert.deepEqual(await f.rows('select id from public.rounds'), []);
  assert.deepEqual(await f.rows('select id from public.scores'), []);
});

const stroke = (user_id, gross_score) => ({ user_id, gross_score });
const nativeState = f => f.rows(`select
  (select jsonb_agg(r order by r.id) from public.rounds r) as rounds,
  (select jsonb_agg(h order by h.id) from public.scores h) as scores,
  (select jsonb_agg(s order by s.id) from public.match_segments s) as segments,
  (select jsonb_agg(a order by a.event_sequence) from public.match_result_audit a) as history`);

test('a bound nine rechecks its full rated tee; an invalid index away from the current hole writes nothing', async t => {
  const f = await field(t), {id,segments:[s]} = await f.savePlan();
  const submit = () => f.submit(f.blue,id,s.id,1,[stroke(f.blue,4),stroke(f.bluePartner,5)]);
  const before = await nativeState(f);
  await f.rows('update public.holes set stroke_index=null where tee_id=$1 and hole_number=18',[f.tee.id]);
  await assert.rejects(submit(), /hole|index/i);
  assert.deepEqual(await nativeState(f),before);
  await f.rows('update public.holes set stroke_index=18 where tee_id=$1 and hole_number=18',[f.tee.id]);
  await f.rows('update public.tees set slope=null where id=$1',[f.tee.id]);
  await assert.rejects(submit(), /rated|rating/i);
  assert.deepEqual(await nativeState(f),before);
});

test('a missing index refuses the whole side; explicit scratch and the original round snapshot survive a change of scorer', async t => {
  const f = await field(t,54,2), {id,segments:[s]} = await f.savePlan();
  assert.deepEqual(await f.rows('select handicap_needs_entry,handicap_index::int as h from public.profiles where id=$1',[f.bluePartner]),
    [{handicap_needs_entry:true,h:0}]);
  const gross = [stroke(f.blue,4),stroke(f.bluePartner,6)];
  const before = await nativeState(f);
  await assert.rejects(f.as(f.white,`insert into public.rounds(user_id,match_id,course_id,tee_id)
    values($1,$2,$3,$4)`,[f.bluePartner,id,f.tee.course_id,f.tee.id]), {code:'42501'}, 'raw round authorization precedes another side’s handicap check');
  await assert.rejects(f.submit(f.blue,id,s.id,1,gross), /confirmed handicap/i);
  assert.deepEqual(await nativeState(f),before,'no round or first golfer score survives the missing second index');
  await f.as(f.admin,'select public.set_tournament_member_handicap($1,$2,0)',[f.cup,f.bluePartner]);
  const first = await f.submit(f.blue,id,s.id,1,gross);
  await f.as(f.admin,'select public.set_tournament_member_handicap($1,$2,29)',[f.cup,f.bluePartner]);
  const next = await f.submit(f.bluePartner,id,s.id,2,gross);
  assert.deepEqual((await f.card(f.blue,id)).segments[0].scores,[...first.scores,...next.scores]);
  assert.deepEqual(await f.rows(`select r.cup_handicap_index::int as source,r.course_handicap,h.hole_number,h.submitted_by
    from public.rounds r join public.scores h on h.round_id=r.id where r.user_id=$1 order by h.hole_number`,[f.bluePartner]),
    [{source:0,course_handicap:0,hole_number:1,submitted_by:f.blue},{source:0,course_handicap:0,hole_number:2,submitted_by:f.bluePartner}]);
});

test('same-course groups, opposite sides and stale or malformed entries never share a score', async t => {
  const f = await field(t), {id,segments:[s]} = await f.savePlan();
  const visitors = [];
  for (const [i, p] of f.players.entries()) {
    const user_id = randomUUID();
    await f.rows('insert into auth.users(id,email) values($1,$2)', [user_id,`side-other-${i}@local.test`]);
    await f.rows(`insert into public.tournament_memberships(tournament_id,user_id,role,status,team) values($1,$2,'player','active',$3)
      on conflict (tournament_id,user_id) do update set role='player',status='active',team=excluded.team`, [f.cup,user_id,p.team]);
    await f.as(f.admin,'select public.set_tournament_member_handicap($1,$2,0)',[f.cup,user_id]);
    visitors.push({...p,user_id});
  }
  const {id:other,segments:[otherNine]} = await f.savePlan([{...f.nine(),players:visitors}]);
  const otherBlue = visitors[0].user_id, gross = [stroke(f.blue,4),stroke(f.bluePartner,5)];
  const before = await nativeState(f);
  for (const actor of [f.blue,f.whitePartner]) await assert.rejects(f.card(actor,other),{code:'42501'});
  for (const [actor, match, segment] of [[otherBlue,id,s.id],[f.admin,id,s.id],[f.blue,other,otherNine.id],
    [f.blue,id,otherNine.id],[otherBlue,other,s.id]]) {
    await assert.rejects(f.submit(actor,match,segment,1,gross),{code:'42501'});
  }
  const save = (values, hole=1, options={}) => f.submit(f.blue,id,s.id,hole,values,options);
  for (const payload of [null,{},[],[gross[0]],[...gross,gross[1]],[gross[0],gross[0]],
    [gross[0],stroke(otherBlue,5)],[gross[0],stroke(f.white,5)],[gross[0],{gross_score:5}],[gross[0],stroke(f.bluePartner.replaceAll('-',''),5)],
    [gross[0],{...gross[1],course_handicap:0}],[gross[0],{...gross[1],submitted_by:f.bluePartner}],
    ...[null,'','5',false,0,16,5.5].map(bad=>[gross[0],stroke(f.bluePartner,bad)])]) {
    await assert.rejects(save(payload));
    assert.deepEqual(await nativeState(f),before);
  }
  for (const hole of [null,0,10,19]) await assert.rejects(save(gross,hole), /outside/i);
  for (const tee of [null,f.alternate.id]) await assert.rejects(save(gross,1,{tee}), /tee/i);
  await assert.rejects(save(gross,1,{edition:f.tournament}), {code:'42501'});
  assert.deepEqual(await nativeState(f),before);
  await f.rows("update public.tournament_memberships set status='pending' where tournament_id=$1 and user_id=$2",[f.cup,f.bluePartner]);
  await assert.rejects(f.card(f.bluePartner,id),{code:'42501'});
  await assert.rejects(f.submit(f.bluePartner,id,s.id,1,gross),{code:'42501'});
  await assert.rejects(save(gross), /active/i);
  assert.deepEqual(await nativeState(f),before);
  const otherHole = await f.submit(otherBlue,other,otherNine.id,1,[stroke(otherBlue,3),stroke(visitors[2].user_id,6)]);
  assert.deepEqual((await f.card(visitors[2].user_id,other)).segments[0].scores,otherHole.scores);
  assert.deepEqual((await f.card(f.blue,id)).segments[0].scores,[]);
});

test('Singles uses the assigned nine, including the new opponent at the turn, and reuses the returning golfer’s round', async t => {
  const f = await field(t), {id,segments:[front,back]} = await f.savePlan([f.nine(1,[0,1]),f.nine(10,[2,1])]);
  const hole = (who,s,h) => f.submit(who,id,s.id,h,[stroke(who,4)]);
  await assert.rejects(hole(f.blue,back,10),{code:'42501'});
  await assert.rejects(hole(f.bluePartner,front,9),{code:'42501'});
  await assert.rejects(hole(f.white,back,9),/outside/i);
  const a = await hole(f.white,front,9), b = await hole(f.white,back,10);
  await hole(f.blue,front,9);
  await hole(f.bluePartner,back,10);
  const own = (await f.card(f.white,id)).segments;
  assert.deepEqual(own.map(s=>s.scores), [a.scores,b.scores]);
  assert.deepEqual(await f.rows(`select count(distinct r.id)::int as rounds,count(*)::int as holes from public.rounds r
    join public.scores h on h.round_id=r.id where r.user_id=$1 and r.match_id=$2`,[f.white,id]),[{rounds:1,holes:2}]);
  await f.rows("update public.matches set status='cancelled' where id=$1",[id]);
  const cancelled = await nativeState(f);
  await assert.rejects(hole(f.white,back,11),/final|closed|cancelled/i);
  assert.deepEqual(await nativeState(f),cancelled);
});

test('competing teammate requests have one winner; neither identical nor conflicting retries replace an owner’s row', async t => {
  const f = await field(t), {id,segments:[s]} = await f.savePlan();
  const low = [stroke(f.blue,3),stroke(f.bluePartner,4)], high = [stroke(f.blue,8),stroke(f.bluePartner,9)];
  // PGlite queues transactions on one backend. These are overlapping requests,
  // not a claim that two PostgreSQL sessions contended on a lock in this test.
  const calls = await Promise.allSettled([f.submit(f.blue,id,s.id,1,low),f.submit(f.bluePartner,id,s.id,1,high)]);
  assert.deepEqual(calls.map(x=>x.status).sort(),['fulfilled','rejected']);
  assert.equal(calls.find(x=>x.status==='rejected').reason.code,'23505');
  const winner = calls.find(x=>x.status==='fulfilled').value;
  const expected = winner.actor_id===f.blue ? low : high;
  assert.deepEqual(winner.scores.map(({user_id,gross_score})=>({user_id,gross_score})),expected);
  const before = await nativeState(f);
  for (const retry of [low,high]) await assert.rejects(f.submit(f.blue,id,s.id,1,retry),{code:'23505'});
  assert.deepEqual(await nativeState(f),before);
  assert.deepEqual((await f.card(f.bluePartner,id)).segments[0].scores,winner.scores);
  assert.deepEqual(await f.rows('select submitted_by,count(*)::int n from public.scores group by submitted_by'),[{submitted_by:winner.actor_id,n:2}]);
  assert.equal(before[0].rounds.length,2);
  const [lock] = await f.as(f.white,`with posted as materialized (select public.submit_cup_side_hole($1,$2,$3,$4,1,$5) as receipt)
    select exists(select from pg_locks where pid=pg_backend_pid() and locktype='advisory' and granted and mode='ShareLock' and objsubid=1
      and ((classid::bigint << 32) | objid::bigint)=hashtextextended(posted.receipt->>'tournament_id',0)) as publication_fenced from posted`,
    [f.cup,id,s.id,f.tee.id,JSON.stringify([stroke(f.white,4),stroke(f.whitePartner,5)])]);
  assert.equal(lock.publication_fenced,true,'the actual RPC holds the archive/roster lock until commit');
});

const points = (f, segment) => f.rows(`select result,cardinal_points::float8 as blue,silver_points::float8 as white
  from public.competition_archive_lines where source_segment_id=$1`, [segment]);

test('two scorers post four real Best Ball rounds; native net points, recap, audited correction and archive agree', async t => {
  const f = await field(t);
  await f.rows('update public.tees set slope=123,rating=70.5,rating_par=71 where id=$1', [f.tee.id]);
  const { id, segments: [s] } = await f.savePlan();
  await f.rows(`insert into public.commentary_settings(tournament_id,enabled,tone,require_approval) values($1,true,'clean',false)
    on conflict(tournament_id) do update set enabled=true,tone='clean',require_approval=false`, [f.cup]);
  const allBlue = [], allWhite = [];
  for (let h=1; h<=9; h++) {
    for (const [actor, side, partner, gross, secondGross, expected] of [
      [f.blue,'cardinal',f.bluePartner,7,h === 9 ? 4 : 5,allBlue], [f.white,'silver',f.whitePartner,4,8,allWhite],
    ]) {
      const post = () => f.submit(actor, id, s.id, h, [stroke(partner,secondGross), stroke(actor,gross)]);
      if (h === 9 && actor === f.white) {
        // Disposable fault at the real finalizer's final match UPDATE: its
        // refusal must also roll back both strokes and the segment audit event.
        const before = await nativeState(f);
        await f.db.exec("alter table public.matches add constraint fixture_refuse_final check (status<>'final') not valid");
        await assert.rejects(post(),{code:'23514'});
        assert.deepEqual(await nativeState(f),before);
        await f.db.exec('alter table public.matches drop constraint fixture_refuse_final');
      }
      const saved = await post();
      assert.deepEqual(saved, { actor_id:actor, tournament_id:f.cup, match_id:id, segment_id:s.id, tee_id:f.tee.id,
        hole_number:h, side, scores:saved.scores, completion:h === 9 && actor === f.white
          ? {finalized:true,already_final:false,commentary_eligible:true}
          : {finalized:false,already_final:false,reason:'incomplete_scores',commentary_eligible:true} });
      assert.equal(saved.scores.length, 2);
      for (const [i, [owner, value]] of [[actor,gross],[partner,secondGross]].entries()) {
        const score = saved.scores[i];
        assert.ok(score.id);
        assert.deepEqual(score, {id:score.id,user_id:owner,hole_number:h,gross_score:value});
      }
      expected.push(...saved.scores);
    }
  }
  const blueCard = await f.card(f.bluePartner, id);
  assert.deepEqual([blueCard.match_status,blueCard.segments[0].status,blueCard.segments[0].differential,blueCard.segments[0].holes_played],
    ['final','final',1,9]);
  assert.deepEqual(blueCard.segments[0].scores,allBlue);
  assert.deepEqual((await f.card(f.whitePartner,id)).segments[0].scores,allWhite);
  await assert.rejects(f.submit(f.bluePartner,id,s.id,9,[stroke(f.blue,7),stroke(f.bluePartner,4)]), /final/i);
  assert.deepEqual(await points(f,s.id), [{result:'Blue wins 1 Up',blue:1,white:0}], 'White had the lowest gross on the first eight holes');
  const native = await f.rows(`select r.id,r.match_id,r.course_id,r.tee_id,r.user_id,r.course_handicap,h.submitted_by,
      count(*)::int as holes,sum(h.gross_score)::int as gross from public.rounds r join public.scores h on h.round_id=r.id and h.user_id=r.user_id
      group by r.id,h.submitted_by order by gross`);
  assert.deepEqual(native, [[f.white,0,f.white,36],[f.bluePartner,21,f.blue,44],[f.blue,0,f.blue,63],[f.whitePartner,0,f.white,72]]
    .map(([user_id,course_handicap,submitted_by,gross], i) => ({id:native[i].id,match_id:id,course_id:f.tee.course_id,tee_id:f.tee.id,
      user_id,course_handicap,submitted_by,holes:9,gross})), 'four round owners, two actual submitters; no extra or standalone round');
  assert.equal((await f.rows('select count(*)::int n from public.official_round_statistics where match_id=$1',[id]))[0].n,4);
  assert.deepEqual(await f.complete(f.white,id), {finalized:true,already_final:true,commentary_eligible:true});
  assert.deepEqual(await f.rows('select changed_by,new_differential from public.match_result_audit where match_id=$1',[id]),
    [{changed_by:f.white,new_differential:1}]);
  const recap = async (actor, phrase, regenerate) => (await f.as(actor,
    "select to_jsonb(public.create_commentary_draft($1,null,'post_match',$2,'fixture',$3)) as row", [id,phrase,regenerate]))[0].row;
  const initial = await recap(f.white,'clean_steady',false);
  assert.match(initial.facts.result,/wins 1 Up/);

  const score = allBlue.find(r => r.hole_number === 9 && r.user_id === f.bluePartner);
  const fix = `select id,user_id,submitted_by,gross_score from public.correct_hole_score($1,9,'Reviewed the ninth gross',5,false,$2)`;
  const args = [native[1].id,score.id];
  await assert.rejects(f.as(f.blue,fix,args), /administrator/i);
  assert.deepEqual(await f.as(f.admin,fix,args), [{id:score.id,user_id:f.bluePartner,submitted_by:f.blue,gross_score:5}]);
  assert.deepEqual((await f.card(f.blue,id)).segments[0].scores.find(h=>h.id===score.id), {...score,gross_score:5});
  assert.deepEqual(await f.rows('select old_gross_score,new_gross_score,corrected_by from public.score_correction_audit where score_id=$1',[score.id]),
    [{old_gross_score:4,new_gross_score:5,corrected_by:f.admin}]);
  assert.deepEqual(await points(f,s.id), [{result:'Match Halved',blue:0.5,white:0.5}]);
  const revised = await recap(f.admin,'clean_halved_even',true);
  assert.equal(revised.id,initial.id);
  assert.equal(revised.facts.result,'Match halved');
  const archive = async () => (await f.as(f.admin,'select to_jsonb(public.complete_tournament_archive($1)) as row',[f.cup]))[0].row;
  const published = await archive();
  assert.deepEqual([published.published,published.cardinal_total,published.silver_total],[true,0.5,0.5]);
  const finalCard = await f.card(f.bluePartner,id);
  await assert.rejects(f.submit(f.blue,id,s.id,9,[stroke(f.blue,7),stroke(f.bluePartner,4)]), /closed|archiv|read.only|final|locked/i);
  await assert.rejects(f.as(f.admin,fix,args), /completed or archived/i);
  await f.db.exec(await readFile(migration,'utf8'));
  assert.deepEqual(await f.card(f.bluePartner,id),finalCard);
  assert.deepEqual(await archive(),published);
});

test('upgrading a published unbound match twice preserves its rows, archive, scorer and privilege boundaries', async t => {
  const f = await field(t,53), {id} = await f.savePlan([f.nine(1,[0,1])],false);
  for (const who of [f.blue,f.white]) {
    const r = await f.openRound(who,id,f.tee.id,0);
    await f.saveScores(who,r,Array.from({length:9},(_,i)=>({hole_number:i+1,gross_score:4})));
  }
  assert.equal((await f.complete(f.white,id)).finalized,true);
  const publish = async () => (await f.as(f.admin,'select to_jsonb(public.complete_tournament_archive($1)) as row',[f.cup]))[0].row;
  const edition = await publish();
  const original = () => f.rows(`select (select jsonb_agg(to_jsonb(r)-'cup_handicap_index' order by r.id) from public.rounds r) as rounds,
    (select jsonb_agg(to_jsonb(h)-'submitted_by' order by h.id) from public.scores h) as scores,
    (select jsonb_agg(s order by s.id) from public.match_segments s) as segments,
    (select jsonb_agg(a order by a.event_sequence) from public.match_result_audit a) as history,
    (select jsonb_agg(l order by l.id) from public.legacy_results l where l.edition_id=$1) as archive`,[edition.id]);
  const routinePrivileges = () => f.rows(`select roles.name,p.oid::regprocedure::text as signature from pg_proc p
    cross join (values('anon'),('authenticated'),('service_role')) roles(name) where p.pronamespace='public'::regnamespace
    and has_function_privilege(roles.name,p.oid,'execute') order by 1,2`);
  const native = () => f.rows(`select oid,pg_get_functiondef(oid) as def from pg_proc where pronamespace='public'::regnamespace
    and proname in ('complete_match_if_ready','finalize_match_results','correct_hole_score','create_commentary_draft') order by oid`);
  const before = await original(), privs = await routinePrivileges(), originalScorer = await native();
  await f.db.exec('alter default privileges in schema public grant execute on functions to anon,authenticated,service_role');
  for (let i=0; i<2; i++) {
    await f.db.exec(await readFile(migration,'utf8'));
    assert.deepEqual(await original(),before);
    assert.deepEqual(await native(),originalScorer);
    assert.deepEqual(await publish(),edition);
    assert.deepEqual(await f.rows(`select (select count(cup_handicap_index)::int from public.rounds) as new_rounds,
      (select count(submitted_by)::int from public.scores) as new_scores`),[{new_rounds:0,new_scores:0}]);
    const now = await routinePrivileges(), originalKeys = new Set(privs.map(r=>JSON.stringify(r)));
    assert.deepEqual(now.filter(r=>originalKeys.has(JSON.stringify(r))),privs);
    assert.deepEqual(now.filter(r=>!originalKeys.has(JSON.stringify(r))),[
      {name:'authenticated',signature:'get_cup_side_card(uuid,uuid)'},
      {name:'authenticated',signature:'submit_cup_side_hole(uuid,uuid,uuid,uuid,integer,jsonb)'},
    ]);
    await assert.rejects(f.card(f.blue,id),{code:'42501'});
  }
});

test('a pre-cutover round is preserved, never adopted as a trusted handicap by either side', async t => {
  const f = await field(t,53), {id,segments:[s]} = await f.savePlan();
  // Represents an already-started card at the 053 -> 054 boundary. No
  // historical index/provenance may be inferred from today's profile.
  const [{id:oldRound}] = await f.rows(`insert into public.rounds(user_id,match_id,course_id,tee_id,course_handicap)
    values($1,$2,$3,$4,17) returning id`,[f.blue,id,f.tee.course_id,f.tee.id]);
  await f.saveScores(f.blue,oldRound,[{hole_number:1,gross_score:4}]);
  await f.db.exec(await readFile(migration,'utf8'));
  const before = await nativeState(f);
  assert.deepEqual([before[0].rounds[0].cup_handicap_index,before[0].scores[0].submitted_by],[null,null]);
  for (const [actor,partner] of [[f.white,f.whitePartner],[f.blue,f.bluePartner]]) {
    await assert.rejects(f.submit(actor,id,s.id,2,[stroke(actor,4),stroke(partner,5)]), /existing round|prior round/i);
    assert.deepEqual(await nativeState(f),before);
  }
  assert.deepEqual((await f.card(f.bluePartner,id)).segments[0].scores.map(({user_id,hole_number,gross_score})=>[user_id,hole_number,gross_score]),
    [[f.blue,1,4]]);
});

test('direct authenticated inserts cannot open or score a bound round; legacy, personal and exact audited edits remain', async t => {
  const f = await field(t);
  const {id,segments:[s]} = await f.savePlan();
  const old = await f.savePlan([f.nine()],false);
  const round = (who, owner, match, tee, handicap, index = null) => f.as(who, `insert into public.rounds
    (user_id,match_id,course_id,tee_id,course_handicap,cup_handicap_index) values($1,$2,$3,$4,$5,$6) returning id`,
    [owner,match,f.tee.course_id,tee,handicap,index]);
  for (const [actor,owner,tee,index] of [[f.blue,f.blue,f.tee.id,null],[f.blue,f.blue,f.alternate.id,null],
    [f.blue,f.bluePartner,f.tee.id,0],[f.admin,f.blue,f.tee.id,0],[f.admin,f.blue,f.tee.id,null]]) {
    await assert.rejects(round(actor,owner,id,tee,53,index));
  }
  assert.deepEqual(await f.rows('select id from public.rounds'), []);
  const posted = await f.submit(f.blue,id,s.id,1,[stroke(f.blue,4),stroke(f.bluePartner,5)]);
  const [partner] = await f.rows('select * from public.rounds where match_id=$1 and user_id=$2',[id,f.bluePartner]);
  assert.deepEqual([partner.tee_id,partner.course_handicap,partner.cup_handicap_index],[f.tee.id,20,'20.0']);
  const direct = (actor,r,owner,h,by) => f.as(actor, `insert into public.scores(round_id,user_id,hole_number,gross_score,submitted_by)
    values($1,$2,$3,4,$4) returning id`, [r,owner,h,by]);
  for (const [who,owner,by] of [[f.bluePartner,f.bluePartner,null],[f.bluePartner,f.bluePartner,f.blue],
    [f.blue,f.bluePartner,f.blue],[f.blue,f.blue,null],[f.admin,f.bluePartner,null]]) {
    await assert.rejects(direct(who,partner.id,owner,2,by));
  }
  await assert.rejects(f.as(f.bluePartner,'update public.scores set gross_score=3 where id=$1',[posted.scores[1].id]),{code:'42501'});
  await assert.rejects(f.as(f.bluePartner,'delete from public.scores where id=$1',[posted.scores[1].id]),{code:'42501'});
  await assert.rejects(f.as(f.bluePartner,'update public.rounds set course_handicap=53 where id=$1',[partner.id]),{code:'42501'});
  assert.deepEqual((await f.card(f.bluePartner,id)).segments[0].scores,posted.scores);

  // Existing open-card administrator correction may insert a genuinely missing
  // stroke within the player's nine. It is not attributed to the golfer by fiat.
  await assert.rejects(f.as(f.admin,"select public.correct_hole_score($1,10,'Outside the assigned nine',6,false)",[partner.id]),/assigned Cup round and hole/i);
  const [correction] = await f.as(f.admin,"select id,submitted_by from public.correct_hole_score($1,2,'Recovered the missing gross',6,false)",[partner.id]);
  assert.equal(correction.submitted_by,f.admin);
  // The missing first owner's stroke must roll back when the second owner's row already exists.
  const partial = (await f.card(f.blue,id)).segments[0].scores;
  await assert.rejects(f.submit(f.blue,id,s.id,2,[stroke(f.blue,4),stroke(f.bluePartner,4)]),{code:'23505'});
  assert.deepEqual((await f.card(f.blue,id)).segments[0].scores,partial);
  assert.deepEqual(await f.rows('select id,user_id,submitted_by,gross_score from public.scores where hole_number=2'),
    [{id:correction.id,user_id:f.bluePartner,submitted_by:f.admin,gross_score:6}]);
  for (const match of [old.id,null]) {
    const [r] = await round(f.blue,f.blue,match,f.alternate.id,17);
    await f.saveScores(f.blue,r.id,[{hole_number:1,gross_score:5}]);
    await assert.rejects(direct(f.blue,r.id,f.blue,2,f.white),{code:'42501'});
    await assert.rejects(direct(f.white,r.id,f.white,2,null));
    assert.deepEqual(await f.rows(`select r.course_handicap,r.cup_handicap_index,h.user_id,h.gross_score,h.submitted_by from public.rounds r
      join public.scores h on h.round_id=r.id where r.id=$1`,[r.id]),
      [{course_handicap:17,cup_handicap_index:null,user_id:f.blue,gross_score:5,submitted_by:null}]);
  }
});
