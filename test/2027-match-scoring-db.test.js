import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { scoreIndividualHoleForSegment } from '../src/golf.js';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';

// Real migrations, synthetic members and the same authenticated writes as the portal.
async function fixture(t, throughMigration = 50) {
  const f = await createMixedEntryFixture({ throughMigration });
  t.after(() => f.db.close());
  const [{ id: cup }] = (await f.db.query(`insert into public.tournaments(name,slug,edition_year,status,starts_on,ends_on,created_by)
    values ('Scoring fixture','hereford-cup-2027',2027,'live','2027-03-18','2027-03-21',$1) returning id`, [f.admin])).rows;
  await f.db.query(`insert into public.tournament_memberships(tournament_id,user_id,role,status,team)
    select $1,user_id,'player','active',team from public.tournament_memberships where tournament_id=$2 and team is not null
    on conflict (tournament_id,user_id) do update set status='active',role='player',team=excluded.team`, [cup, f.tournament]);
  return { ...f, cup };
}

const nine = (f, start, players, fields = {}) => ({
  segment_number: start === 1 ? 1 : 2, start_hole: start, end_hole: start + 8,
  format: 'singles', scoring_mode: 'net', handicap_allowance: 100, point_value: 1,
  entry_mode: 'individual_scores', players: players.map((index, i) => ({ ...f.players[index], playing_order: i + 1 })), ...fields,
});
const save = async (f, segments, fields = {}, legacy = false) => (await f.as(f.admin,
  legacy ? 'select public.save_match_plan($1,$2) as id' : 'select public.save_match_plan_with_entry_modes($1,$2) as id',
  [JSON.stringify({ tournament_id: f.cup, course_id: f.tee.course_id, name: 'Synthetic match', session: 'Weekend',
    starts_at: '2027-03-21T11:30:00Z', ...fields }), JSON.stringify(segments)]))[0].id;
const scores = (start, gross) => Array.from({ length: 9 }, (_, i) => ({ hole_number: start + i, gross_score: gross }));
const segments = async (f, match) => (await f.db.query('select * from public.match_segments where match_id=$1 order by start_hole', [match])).rows;
const results = async (f, id) => (await segments(f, id)).map(s => [s.differential, s.holes_played]);

test('Singles caps 0 vs 20, then uses the new opponent and original stroke indexes after the turn', async t => {
  const f = await fixture(t);
  const id = await save(f, [nine(f, 1, [0, 1]), nine(f, 10, [2, 1])]);
  await f.saveScores(f.blue, await f.openRound(f.blue, id, f.tee.id, 0), scores(1, 4));
  await f.saveScores(f.white, await f.openRound(f.white, id, f.tee.id, 20), [...scores(1, 5), ...scores(10, 5)]);
  assert.equal((await f.complete(f.white, id)).finalized, false);
  await f.saveScores(f.bluePartner, await f.openRound(f.bluePartner, id, f.tee.id, 18), scores(10, 4));
  assert.equal((await f.complete(f.bluePartner, id)).finalized, true);
  // Old front: White wins the two hardest holes 2 & 1. New front: nine halves.
  // Back: White's two strokes fall on SI 1 and 2, neither on the back nine.
  assert.deepEqual(await results(f, id), [[0, 9], [5, 5]]);
  const [front, back] = await segments(f, id);
  assert.deepEqual([front.match_stroke_cap, back.match_stroke_cap], [1, 1]);
  const edition = await archive(f);
  assert.deepEqual([edition.cardinal_total, edition.silver_total], [1.5, 0.5]);
  assert.deepEqual((await rows(f, `select source_segment_id,result,cardinal_points,silver_points from public.legacy_results
    where edition_id=$1 and source_match_id=$2 order by sort_order`, [edition.id, id]))
    .map(r => [r.source_segment_id, r.result, Number(r.cardinal_points), Number(r.silver_points)]),
    [[front.id, 'Match Halved', 0.5, 0.5], [back.id, 'Blue wins 5 & 4', 1, 0]]);
});

test('new ordinary plans award one point for each actual front/back nine, not one for 18 holes', async t => {
  const f = await fixture(t);
  const front = nine(f, 1, [0, 1]);
  const back = nine(f, 10, [2, 1]);
  const count = async () => (await f.db.query('select count(*)::int as n from public.matches where tournament_id=$1', [f.cup])).rows[0].n;
  for (const [plan, reason] of [
    [[{ ...front, end_hole: 18 }], /nine|1.9/i],
    [[{ ...front, end_hole: 8 }, { ...back, start_hole: 9 }], /nine|1.9/i],
    [[{ ...front, point_value: 0.5 }, back], /one.*point|1.*point/i],
    [[front, { ...back, point_value: 2 }], /one.*point|1.*point/i],
  ]) {
    await assert.rejects(save(f, plan), reason);
    assert.equal(await count(), 0, 'a rejected plan must not leave a partial match');
  }
  for (const [plan, legacy] of [[[front], true], [[back], false], [[front, back], false]]) {
    const id = await save(f, plan, {}, legacy);
    assert.deepEqual((await segments(f, id)).map(s => [s.start_hole, s.end_hole, Number(s.point_value)]),
      plan.map(s => [s.start_hole, s.end_hole, 1]));
  }
});

const rows = async (f, sql, args = []) => (await f.db.query(sql, args)).rows;
const recap = async (f, id, actor, phrase, regenerate = false) => (await f.as(actor,
  "select to_jsonb(public.create_commentary_draft($1,null,'post_match',$2,'local-test',$3)) as recap", [id, phrase, regenerate]))[0].recap;
const enableRecaps = f => rows(f, `insert into public.commentary_settings(tournament_id,enabled,tone,require_approval)
  values ($1,true,'clean',false) on conflict (tournament_id) do update set enabled=true,tone='clean',require_approval=false`, [f.cup]);
const archive = async f => (await f.as(f.admin, 'select to_jsonb(public.complete_tournament_archive($1)) as edition', [f.cup]))[0].edition;

test('a capped Blue allowance survives recap replay, exact audited correction and publication', async t => {
  const f = await fixture(t);
  await enableRecaps(f);
  const id = await save(f, [nine(f, 1, [0, 1])]);
  const blueRound = await f.openRound(f.blue, id, f.tee.id, 20);
  const whiteRound = await f.openRound(f.white, id, f.tee.id, 0);
  await f.saveScores(f.blue, blueRound, scores(1, 5));
  await f.saveScores(f.white, whiteRound, scores(1, 4));
  assert.deepEqual(await f.complete(f.white, id), { finalized: true, already_final: false, commentary_eligible: true });
  const [segment] = await segments(f, id);
  const [initial] = await rows(f, `select result,cardinal_points::float8 as blue,silver_points::float8 as white
    from public.competition_archive_lines where source_segment_id=$1`, [segment.id]);
  assert.deepEqual(initial, { result: 'Match Halved', blue: 0.5, white: 0.5 });
  assert.deepEqual(await rows(f, `select user_id,holes_played,gross_total from public.official_round_statistics
    where match_id=$1 order by gross_total`, [id]), [
    { user_id: f.white, holes_played: 9, gross_total: 36 }, { user_id: f.blue, holes_played: 9, gross_total: 45 },
  ]);
  const [personal] = await rows(f, `select r.course_handicap, s.gross_score, h.stroke_index from public.rounds r
    join public.scores s on s.round_id=r.id join public.holes h on h.tee_id=r.tee_id and h.hole_number=s.hole_number
    where r.id=$1 and s.hole_number=1`, [blueRound]);
  assert.equal(scoreIndividualHoleForSegment({ grossScore: personal.gross_score, courseHandicap: personal.course_handicap,
    strokeIndex: personal.stroke_index, segment }), 3, 'personal net remains gross 5 less two; only the match gets one');
  const first = await recap(f, id, f.white, 'clean_halved_even');
  assert.equal(first.facts.result, 'Match halved');
  assert.equal(first.facts.turningPoint, 'Every counted hole was halved; neither side found an opening.');
  assert.deepEqual(first.facts.segment, { id: segment.id, startHole: 1, endHole: 9, differential: 0, holesPlayed: 9 });

  const reason = 'Confirmed the ninth hole on the submitted card';
  const [submitted] = await rows(f, 'select id from public.scores where round_id=$1 and hole_number=9', [whiteRound]);
  const fix = 'select * from public.correct_hole_score($1,9,$2,3,false,$3)';
  const args = [whiteRound, reason, submitted.id];
  await assert.rejects(f.as(f.white, fix, args), /administrator/i);
  const [corrected] = await f.as(f.admin, fix, args);
  assert.deepEqual([corrected.id, corrected.gross_score], [submitted.id, 3]);
  assert.deepEqual(await results(f, id), [[-1, 9]]);
  assert.deepEqual(await rows(f, `select old_gross_score,new_gross_score,correction_reason,corrected_by
    from public.score_correction_audit where score_id=$1`, [submitted.id]), [
    { old_gross_score: 4, new_gross_score: 3, correction_reason: reason, corrected_by: f.admin },
  ]);
  assert.deepEqual(await rows(f, `select segment_id,old_differential,new_differential,new_holes_played,change_reason,changed_by
    from public.match_result_audit where match_id=$1 and action='recalculated'`, [id]), [
    { segment_id: segment.id, old_differential: 0, new_differential: -1, new_holes_played: 9, change_reason: reason, changed_by: f.admin },
  ]);
  const revised = await recap(f, id, f.admin, 'clean_steady', true);
  assert.equal(revised.id, first.id);
  assert.equal(revised.facts.result, `${revised.facts.participants.white} wins 1 Up`);
  assert.equal(revised.facts.turningPoint, `${revised.facts.participants.white} took the lead for good on hole 9.`);
  assert.deepEqual(await rows(f, 'select id,facts from public.match_commentaries where match_id=$1', [id]), [{ id: first.id, facts: revised.facts }]);

  const edition = await archive(f);
  assert.deepEqual([edition.source_tournament_id, edition.published, edition.cardinal_total, edition.silver_total], [f.cup, true, 0, 1]);
  const archived = () => rows(f, `select * from public.legacy_results where edition_id=$1 order by id`, [edition.id]);
  const receipt = await archived();
  assert.deepEqual(receipt.map(r => [r.source_match_id, r.source_segment_id, r.result, Number(r.cardinal_points), Number(r.silver_points)]),
    [[id, segment.id, 'White wins 1 Up', 0, 1]]);
  assert.deepEqual(await archive(f), edition);
  await assert.rejects(f.as(f.admin, fix, args), /completed or archived/i);
  const preserved = await matchState(f, id);
  await f.db.exec(await migration050());
  assert.deepEqual(await matchState(f, id), preserved);
  assert.equal((await segments(f, id))[0].match_stroke_cap, 1);
  assert.deepEqual(await archived(), receipt);
});

test('new Singles and Best Ball plans require their net format settings; other ordinary formats keep their mode', async t => {
  const f = await fixture(t);
  for (const [format, players, allowance] of [['singles', [0, 1], 100], ['fourball', [0, 1, 2, 3], 90]]) {
    for (const entry_mode of ['individual_scores', 'hole_outcomes']) {
      const front = nine(f, 1, players, { format, handicap_allowance: allowance, entry_mode });
      for (const fields of [{ scoring_mode: 'gross', handicap_allowance: null }, { handicap_allowance: allowance - 10 }]) {
        await assert.rejects(save(f, [{ ...front, ...fields }], {}, true), /net.*(?:90|100)|(?:90|100).*net/i);
      }
      const [saved] = await segments(f, await save(f, [front]));
      assert.deepEqual([saved.format, saved.scoring_mode, Number(saved.handicap_allowance), saved.match_stroke_cap, saved.entry_mode],
        [format, 'net', allowance, 1, entry_mode]);
    }
  }
  const foursomes = nine(f, 10, [0, 1, 2, 3], { format: 'foursomes', scoring_mode: 'gross', handicap_allowance: null, entry_mode: 'hole_outcomes' });
  const [gross] = await segments(f, await save(f, [{ ...foursomes, match_stroke_cap: 1 }]));
  assert.equal(gross.match_stroke_cap, null, 'the caller cannot manufacture a cap for a gross nine');

  // Texas uses net scoring and the same match_segments table, but it is a
  // shared team card against par, not a head-to-head one-point nine.
  const [{ id: session }] = await f.as(f.admin, 'select public.save_texas_scramble_plan($1,$2) as id', [
    JSON.stringify({ tournament_id: f.cup, name: 'Shared card', session_label: 'Morning', starts_at: '2027-03-19T13:00Z',
      start_hole: 1, end_hole: 18, required_tee_shots: 4 }),
    JSON.stringify([{ side: 'cardinal', squad_number: 1, label: 'Synthetic squad', player_ids: [f.blue, f.bluePartner] }]),
  ]);
  assert.deepEqual(await rows(f, `select s.match_stroke_cap,s.start_hole,s.end_hole,s.point_value::int as points
    from public.match_segments s join public.texas_scramble_squads q on q.segment_id=s.id where q.session_id=$1`, [session]),
    [{ match_stroke_cap: null, start_hole: 1, end_hole: 18, points: 0 }]);
});

test('two Singles nines rotate opponents, with either side as the returning golfer of a foursome', async t => {
  const f = await fixture(t);
  const front = nine(f, 1, [0, 1]);
  for (const ids of [[0, 1], [1, 0], [2, 3]]) {
    const back = nine(f, 10, ids);
    await assert.rejects(save(f, [front, back]), /opponent|returning player/i);
  }
  const flipSides = s => ({ ...s, players: s.players.map(p => ({ ...p, side: p.side === 'cardinal' ? 'silver' : 'cardinal' })) });
  await assert.rejects(save(f, [front, flipSides(nine(f, 10, [1, 0]))]), /opponent|returning player/i);
  await assert.rejects(save(f, [front, flipSides(nine(f, 10, [0, 3]))]), /opponent|returning player/i);
  // Four golfers, two simultaneous cards. Either Blue or White can stay on
  // the same card; all four play different opponents on the back nine.
  for (const [frontIds, backIds] of [[[0, 1], [0, 3]], [[2, 3], [2, 1]], [[0, 1], [2, 1]], [[2, 3], [0, 3]]]) {
    const plan = [nine(f, 1, frontIds), nine(f, 10, backIds)];
    const match = await save(f, plan);
    assert.deepEqual(await rows(f, `select p.user_id,p.side from public.match_segment_players p join public.match_segments s on s.id=p.segment_id
      where s.match_id=$1 order by s.start_hole,p.playing_order`, [match]), plan.flatMap(s => s.players.map(({ user_id, side }) => ({ user_id, side }))));
  }
});

test('Best Ball applies 90% before comparing four players, including a plus handicap', async t => {
  const f = await fixture(t);
  const ball = start => nine(f, start, [0, 1, 2, 3], { format: 'fourball', handicap_allowance: 90 });
  const id = await save(f, [ball(1), ball(10)]);
  // Playing handicaps -2, 18, 8, 0. White receives at most one, and Blue's
  // partner receives ten relative strokes (one at SI 10, not at SI 11).
  for (const [user, handicap, gross] of [[f.blue, -2, 4], [f.white, 20, 5], [f.bluePartner, 9, 7], [f.whitePartner, 0, 8]]) {
    const card = [...scores(1, gross), ...scores(10, gross)];
    if (user === f.bluePartner) { card[9].gross_score = 4; card[10].gross_score = 4; }
    await f.saveScores(user, await f.openRound(user, id, f.tee.id, handicap), card);
  }
  assert.equal((await f.complete(f.whitePartner, id)).finalized, true);
  assert.deepEqual(await results(f, id), [[0, 9], [1, 9]]);
  assert.deepEqual((await rows(f, 'select course_handicap from public.rounds where match_id=$1 order by course_handicap', [id]))
    .map(r => r.course_handicap), [-2, 0, 9, 20]);
});

const legacyPlan = f => [{ ...nine(f, 1, [0, 1]), end_hole: 18, point_value: 2 }];
async function legacyFinal(f, tournament_id = f.cup) {
  const id = await save(f, legacyPlan(f), { tournament_id });
  const blueRound = await f.openRound(f.blue, id, f.tee.id, 0);
  const whiteRound = await f.openRound(f.white, id, f.tee.id, 20);
  await f.saveScores(f.blue, blueRound, [...scores(1, 4), ...scores(10, 4)]);
  await f.saveScores(f.white, whiteRound, [...scores(1, 5), ...scores(10, 5)]);
  assert.equal((await f.complete(f.white, id)).finalized, true);
  assert.deepEqual(await results(f, id), [[-2, 17]], 'the legacy match gets two strokes at SI 1 and 2');
  return { id, blueRound, whiteRound };
}

test('same year with another slug and same slug in another year keep the old planning and scoring', async t => {
  const f = await fixture(t);
  await rows(f, 'update public.tournaments set edition_year=2028 where id=$1', [f.cup]);
  await rows(f, 'update public.tournaments set edition_year=2027 where id=$1', [f.tournament]);
  for (const tournament_id of [f.tournament, f.cup]) {
    const { id } = await legacyFinal(f, tournament_id);
    const [old] = await segments(f, id);
    assert.deepEqual([old.start_hole, old.end_hole, Number(old.point_value), old.match_stroke_cap], [1, 18, 2, null]);
    await assert.rejects(save(f, [nine(f, 1, [0, 1])], { tournament_id }), /1 through 18/i);
    const repeated = [nine(f, 1, [0, 1], { scoring_mode: 'gross', handicap_allowance: null }),
      nine(f, 10, [0, 1], { handicap_allowance: 85, point_value: 0.5, match_stroke_cap: 1 })];
    const repeatId = await save(f, repeated, { tournament_id }, true);
    assert.deepEqual((await segments(f, repeatId)).map(s => s.match_stroke_cap), [null, null]);
  }
});

const migration050 = () => readFile(new URL('../supabase/migrations/050_2027_match_scoring.sql', import.meta.url), 'utf8');
// Compare complete records (including identities and timestamps). Ignore only the
// new column, which is checked separately for every match after each application.
const matchState = async (f, id) => (await rows(f, `select to_jsonb(m) as match,
  (select jsonb_agg(to_jsonb(s)-'match_stroke_cap' order by s.id) from public.match_segments s where s.match_id=m.id) as segments,
  (select jsonb_agg(p order by p.user_id) from public.match_players p where p.match_id=m.id) as players,
  (select jsonb_agg(p order by p.segment_id,p.user_id) from public.match_segment_players p join public.match_segments s on s.id=p.segment_id where s.match_id=m.id) as lineups,
  (select jsonb_agg(r order by r.id) from public.rounds r where r.match_id=m.id) as rounds,
  (select jsonb_agg(s order by s.id) from public.scores s join public.rounds r on s.round_id=r.id where r.match_id=m.id) as scores,
  (select jsonb_agg(a order by a.id) from public.score_correction_audit a join public.rounds r on a.round_id=r.id where r.match_id=m.id) as corrections,
  (select jsonb_agg(a order by a.event_sequence) from public.match_result_audit a where a.match_id=m.id) as history,
  (select jsonb_agg(c order by c.id) from public.match_commentaries c where c.match_id=m.id) as recaps
  from public.matches m where m.id=$1`, [id]))[0];
const editionState = async f => (await rows(f, `select to_jsonb(t) as tournament, to_jsonb(e) as edition,
  (select jsonb_agg(r order by r.id) from public.legacy_results r where r.edition_id=e.id) as results
  from public.tournaments t join public.legacy_editions e on e.edition_year=t.edition_year where t.id=$1`, [f.cup]))[0];
const rpcGrants = f => rows(f, `select r.name, p.oid::regprocedure::text as signature from pg_proc p
  cross join (values ('anon'),('authenticated'),('service_role')) as r(name) where p.pronamespace='public'::regnamespace
  and has_function_privilege(r.name,p.oid,'execute') order by 1,2`);
const contracts = f => rows(f, `select oid,oid::regprocedure::text as signature,proowner,proacl::text,proconfig,prosecdef,provolatile
  from pg_proc where pronamespace='public'::regnamespace and proname in
  ('rebuild_unplayed_match_plan','save_match_plan_with_entry_modes','save_match_plan','finalize_match_results','correct_hole_score','create_commentary_draft') order by oid`);

// Compare the actual installed scorer and composer, not the text of a superseded migration.
async function scoringFrames(f) {
  const routines = await rows(f, `select proname,prosrc from pg_proc where pronamespace='public'::regnamespace
    and proname in ('finalize_match_results','create_commentary_draft') order by proname`);
  assert.equal(routines.length, 2);
  return routines.map(({ prosrc }) => {
    const body = prosrc.replaceAll('\r\n', '\n');
    const received = /(score_record\.gross_score - case when segment_record\.scoring_mode = 'net' then)\n\s*[\s\S]*?(\n\s*else 0 end\n\s*end\))/g;
    assert.equal([...body.matchAll(received)].length, 2, 'one expression for each side');
    return body.replace(received, '$1 <received strokes>$2');
  });
}

async function checkUpgrade(f, matches) {
  const before = await Promise.all(matches.map(id => matchState(f, id)));
  const edition = await editionState(f), originalContracts = await contracts(f), originalFrames = await scoringFrames(f);
  await f.db.exec(await readFile(new URL('../supabase/migrations/049_2027_cup_scope.sql', import.meta.url), 'utf8'));
  const originalGrants = await rpcGrants(f); // 049 supplies the shared edition predicate; 050 must add no public API.
  const sql = await migration050();
  for (let run = 0; run < 2; ++run) {
    await f.db.exec(sql);
    assert.deepEqual(await Promise.all(matches.map(id => matchState(f, id))), before);
    assert.deepEqual(await editionState(f), edition);
    assert.deepEqual(await rpcGrants(f), originalGrants, 'no new client-executable RPCs');
    assert.deepEqual(await contracts(f), originalContracts, 'preserve OIDs, owners, ACLs, security modes and search paths');
    assert.deepEqual(await scoringFrames(f), originalFrames, 'only the received-strokes expression may change');
    for (const id of matches) assert.ok((await segments(f, id)).every(s => s.match_stroke_cap === null));
    assert.deepEqual(await rows(f, `select data_type,is_nullable,column_default from information_schema.columns
      where table_schema='public' and table_name='match_segments' and column_name='match_stroke_cap'`),
      [{ data_type: 'smallint', is_nullable: 'YES', column_default: null }]);
  }
}

test('populated upgrade leaves historical decisions and posted plans untouched, including later correction and replay', async t => {
  const f = await fixture(t, 48);
  await enableRecaps(f);
  const { id, blueRound } = await legacyFinal(f);
  const oldRecap = await recap(f, id, f.white, 'clean_steady');
  const oldNines = [nine(f, 1, [0, 1], { point_value: 2 }), nine(f, 10, [0, 1], { point_value: 3 })];
  const started = await save(f, oldNines), unplayed = await save(f, legacyPlan(f));
  const r = await f.openRound(f.blue, started);
  await f.saveScores(f.blue, r, [scores(1, 4)[0]]);
  await f.as(f.admin, "select public.correct_hole_score($1,1,'Confirmed first posted hole',5,false)", [r]);
  await checkUpgrade(f, [id, started, unplayed]);

  // Member read and both normal planner generations remain usable on a saved
  // nonfinal plan. Its name-only replay must not replace the posted score/lineup.
  const before = await matchState(f, started);
  const [postedSegment] = await segments(f, started);
  // Even an administrative maintenance update cannot silently retrofit a posted plan.
  await assert.rejects(rows(f, 'update public.match_segments set match_stroke_cap=1 where id=$1', [postedSegment.id]), /stroke cap.*snapshot/i);
  for (const legacy of [false, true]) assert.equal(await save(f, oldNines, { id: started }, legacy), started);
  assert.deepEqual(await matchState(f, started), before);
  assert.deepEqual((await f.as(f.blue, `select id,point_value::int as points,match_stroke_cap from public.match_segments
    where match_id=$1 order by start_hole`, [started])).map(s => [s.points, s.match_stroke_cap]), [[2, null], [3, null]]);
  await assert.rejects(save(f, [nine(f, 1, [0, 1])], { id: started }), /play|score/i);
  assert.deepEqual(await matchState(f, started), before);
  await f.as(f.admin, "select public.correct_hole_score($1,1,'Withdraw posted score',null,true)", [r]);
  const withdrawn = await matchState(f, started);
  assert.equal(withdrawn.scores, null);
  assert.equal(withdrawn.corrections.length, 2);
  await assert.rejects(save(f, [nine(f, 1, [0, 1])], { id: started }), /play|score/i,
    'removing the last score by audited correction does not make this a new plan');
  assert.deepEqual(await matchState(f, started), withdrawn);
  assert.equal(await save(f, [nine(f, 10, [0, 3])], { id: unplayed }), unplayed);
  assert.equal((await segments(f, unplayed))[0].match_stroke_cap, 1, 'an explicitly rebuilt unplayed plan is prospective');

  assert.deepEqual(await recap(f, id, f.white, 'clean_steady'), oldRecap);
  const [submitted] = await rows(f, 'select id from public.scores where round_id=$1 and hole_number=1', [blueRound]);
  await f.as(f.admin, "select public.correct_hole_score($1,1,'Confirmed original opening hole',3,false,$2)", [blueRound, submitted.id]);
  assert.deepEqual(await results(f, id), [[-1, 18]], 'uncapped correction still awards White a win; a capped replay would award Blue');
  const updated = await recap(f, id, f.admin, 'clean_steady', true);
  assert.equal(updated.id, oldRecap.id);
  assert.equal(updated.facts.result, `${updated.facts.participants.white} wins 1 Up`);
});

test('upgrading a published Cup keeps the archive receipt, exact source rows and recap immutable on migration replay', async t => {
  const f = await fixture(t, 48);
  await enableRecaps(f);
  const { id, blueRound } = await legacyFinal(f);
  await recap(f, id, f.white, 'clean_steady');
  const edition = await archive(f);
  const receipt = await editionState(f);
  assert.deepEqual([edition.cardinal_total, edition.silver_total], [0, 2]);
  await checkUpgrade(f, [id]);
  assert.deepEqual(await archive(f), edition);
  await assert.rejects(f.as(f.admin, "select public.correct_hole_score($1,1,'Archive stays frozen',3,false)", [blueRound]), /completed or archived/i);
  assert.deepEqual(await editionState(f), receipt);
});
