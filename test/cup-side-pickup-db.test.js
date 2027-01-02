import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { pickupField } from './fixtures/cup-side-pickup.mjs';

const change = (f, score, gross, who = f.admin) => f.as(who,
  "select id,gross_score from public.correct_hole_score($1,$2,'Checked with both players',$3,false,$4)",
  [score.round_id, score.hole_number, gross, score.id]);
const awards = (f, match) => f.rows(`select s.start_hole,s.status,s.holes_played,s.differential,l.result,
  l.cardinal_points::float8 blue,l.silver_points::float8 white from match_segments s
  left join competition_archive_lines l on l.source_segment_id=s.id where s.match_id=$1 order by s.start_hole`, [match]);
const ledger = (f, match) => f.rows(`select h.* from rounds r join scores h on h.round_id=r.id
  where r.match_id=$1 order by h.hole_number,h.id`, [match]);

test('Best Ball: the group can pick up 6–9 after a verified 5 & 4 and post both points without filler strokes', async t => {
  const f = await pickupField(t);
  const [front, back] = await f.plan(f.nine(1), f.nine(10)), match = front.match_id;
  for (let h = 1; h <= 5; h++) await f.play(front, h, 3, 8);
  for (let h = 10; h <= 18; h++) await f.play(back, h, 3, 8);
  assert.equal((await f.complete(f.blue, match)).finalized, false, 'the group can still play out');
  const before = await ledger(f, match);
  assert.equal(before.length, 56);
  const card = await f.read(f.blue, front), offer = card.segments[0].pickup;
  assert.ok(offer, 'the shared scorecard must offer to finish the already decided front nine');
  assert.deepEqual([offer.confirmed, offer.through_hole, offer.differential, offer.holes_played], [false, 5, 5, 5]);
  assert.ok(card.segments[0].scores.every(x => [f.blue, f.bluePartner].includes(x.user_id)), 'no opponent strokes on the card');
  assert.ok(!card.segments[1].pickup, 'the full back nine needs no pickup');
  const receipt = await f.pickup(f.blue, front, offer.revision);
  assert.deepEqual(receipt.completion, { finalized: true, already_final: false, commentary_eligible: false });
  assert.equal((await f.read(f.whitePartner, front)).segments[0].pickup.confirmed, true);
  assert.deepEqual(await awards(f, match), [1, 10].map(start_hole => ({ start_hole, status: 'final', holes_played: 5,
    differential: 5, result: 'Blue wins 5 & 4', blue: 1, white: 0 })));
  const [{ totals }] = await f.rows("select get_public_tournament_preview()->'totals' totals");
  assert.deepEqual([totals.blue, totals.white], [2, 0]);
  assert.deepEqual(await ledger(f, match), before);
  assert.deepEqual(await f.rows('select * from official_round_statistics where match_id=$1', [match]), []);
  assert.equal((await f.complete(f.white, match)).already_final, true);
  assert.deepEqual(await f.rows('select action,changed_by,new_holes_played from match_result_audit where match_id=$1', [match]),
    [front, back].map(() => ({ action: 'finalized', changed_by: f.blue, new_holes_played: 5 })));
});

test('Singles: a front pickup locks just that nine, including against a live edit that would erase the win', async t => {
  const f = await pickupField(t, { handicaps: [54, 0, 0, 54] });
  const [front, back] = await f.plan(f.nine(1, [0, 1]), f.nine(10, [0, 3])), match = front.match_id;
  for (let h = 1; h <= 5; h++) await f.play(front, h, h === 1 ? 5 : 4, 4);
  // The cap makes the first hole a halve, so a four-hole lead with four left is NOT a win.
  assert.ok(!(await f.read(f.blue, front)).segments[0].pickup);
  await f.play(front, 6, 4, 4);
  const { pickup } = (await f.read(f.blue, front)).segments[0];
  assert.deepEqual([pickup.differential, pickup.holes_played, pickup.through_hole], [5, 6, 6]);
  await assert.rejects(f.pickup(f.whitePartner, front, pickup.revision), { code: '42501' }, 'only assigned on the back');
  await assert.rejects(f.pickup(f.admin, front, pickup.revision), { code: '42501' });
  const [{ receipt, fenced }] = await f.as(f.blue, `with p as materialized (
    select public.finish_cup_side_nine($1,$2,$3,$4,$5) receipt)
    select receipt,exists(select from pg_locks where pid=pg_backend_pid() and locktype='advisory' and granted and mode='ShareLock'
      and objsubid=1 and ((classid::bigint << 32) | objid::bigint)=hashtextextended(p.receipt->>'tournament_id',0)) fenced from p`,
  [f.cup, match, front.id, f.tee.id, pickup.revision]);
  assert.equal(fenced, true);
  assert.equal(receipt.completion.finalized, false, 'the new opponent can still play the back');
  const flags = async () => (await f.as(f.whitePartner, 'select * from match_segments where match_id=$1 order by start_hole', [match]))
    .map(s => [s.cup_pickup_confirmed, Object.hasOwn(s, 'confirmed_by')]);
  assert.deepEqual(await flags(), [[true, false], [false, false]], 'members see the decision on the exact nine, not the reporter');
  await assert.rejects(f.as(f.admin, 'update match_segments set cup_pickup_confirmed=true where id=$1', [back.id]), { code: '42501' });
  const saved = await ledger(f, match), stroke = saved.find(h => h.user_id === f.blue && h.hole_number === 2);
  await assert.rejects(change(f, stroke, 6), /pickup/i, 'do not strand the back behind an invalidated decision');
  await assert.rejects(f.post(front, 7, 'silver', 3), /pickup|closed/i, 'an out-of-date phone cannot fill the skipped holes');
  for (const args of [[7, 3, false], [2, null, true]]) {
    await assert.rejects(f.as(f.admin, "select correct_hole_score($1,$2,'Reviewed hole',$3,$4)", [stroke.round_id, ...args]), /pickup/i);
  }
  assert.deepEqual(await ledger(f, match), saved);
  assert.deepEqual(await f.rows('select id from score_correction_audit where round_id=$1', [stroke.round_id]), []);
  await change(f, stroke, 3);
  for (let h = 10; h <= 18; h++) {
    const last = await f.play(back, h, 4, 4);
    assert.equal(last.completion.finalized, h === 18);
  }
  assert.deepEqual(await awards(f, match), [
    { start_hole: 1, status: 'final', holes_played: 6, differential: 5, result: 'Blue wins 5 & 3', blue: 1, white: 0 },
    { start_hole: 10, status: 'final', holes_played: 9, differential: 0, result: 'Match Halved', blue: 0.5, white: 0.5 },
  ]);
  assert.deepEqual(await f.rows('select user_id,holes_played,gross_total from official_round_statistics where match_id=$1', [match]),
    [{ user_id: f.whitePartner, holes_played: 9, gross_total: 36 }], 'only the complete assigned round counts');
  assert.equal((await f.read(f.white, front)).segments.length, 1);
  assert.ok(!(await f.read(f.whitePartner, back)).segments[0].pickup);
  assert.deepEqual(await flags(), [[true, false], [false, false]]);
});

test('a back-only pickup keeps the 90% allowance, one recap, audited corrections, publication and archive replay', async t => {
  const f = await pickupField(t, { handicaps: [0, 0, 0, 14] });
  const [s] = await f.plan(f.nine(10)), match = s.match_id;
  await f.rows(`insert into commentary_settings(tournament_id,enabled,tone) values($1,true,'clean')
    on conflict (tournament_id) do update set enabled=true,tone='clean'`, [f.cup]);
  for (let h = 10; h <= 15; h++) await f.play(s, h, [4, 7], [5, h === 15 ? 3 : 4]);
  const { pickup } = (await f.read(f.whitePartner, s)).segments[0];
  // At 90%, a 14 receives on SI 10–13 but NOT on 14. At 100% this ends a hole earlier.
  assert.deepEqual([pickup.differential, pickup.holes_played, pickup.through_hole], [-5, 6, 15]);
  const finish = () => f.pickup(f.whitePartner, s, pickup.revision);
  const { completion } = await finish();
  assert.deepEqual(completion, { finalized: true, already_final: false, commentary_eligible: true });
  await assert.rejects(finish(), /closed|final/i);
  const recap = async (actor, redo) => (await f.as(actor,
    "select to_jsonb(create_commentary_draft($1,null,'post_match','clean_steady','fixture',$2)) c", [match, redo]))[0].c;
  const original = await recap(f.white, false);
  assert.match(original.facts.result, /wins 5 & 3/);
  const scores = await ledger(f, match);
  const shot = n => scores.find(h => h.hole_number === n && h.user_id === f.whitePartner);
  await assert.rejects(change(f, shot(10), 6), /pickup/i);
  await assert.rejects(change(f, shot(10), 3, f.white), /administrator/i);
  await assert.rejects(f.as(f.admin, "select correct_hole_score($1,16,'Missing hole',4,false)", [shot(10).round_id]), /missing score/i);
  assert.deepEqual(await ledger(f, match), scores);
  assert.deepEqual(await change(f, shot(14), 3), [{ id: shot(14).id, gross_score: 3 }]);
  const corrected = await recap(f.admin, true);
  assert.equal(corrected.id, original.id);
  assert.match(corrected.facts.result, /wins 5 & 4/);
  assert.deepEqual(await f.rows(`select score_id,old_gross_score,new_gross_score,corrected_by from score_correction_audit`),
    [{ score_id: shot(14).id, old_gross_score: 4, new_gross_score: 3, corrected_by: f.admin }]);
  assert.deepEqual(await f.rows(`select action,new_differential,new_holes_played,changed_by,change_reason from match_result_audit
    where segment_id=$1 order by event_sequence`, [s.id]), [
    { action: 'finalized', new_differential: -5, new_holes_played: 6, changed_by: f.whitePartner, change_reason: 'Completed automatically from verified scorecards.' },
    { action: 'recalculated', new_differential: -5, new_holes_played: 5, changed_by: f.admin, change_reason: 'Checked with both players' },
  ]);
  const publish = async () => (await f.as(f.admin, 'select to_jsonb(complete_tournament_archive($1)) e', [f.cup]))[0].e;
  const edition = await publish();
  assert.deepEqual([edition.published, edition.cardinal_total, edition.silver_total], [true, 0, 1]);
  const archived = () => f.rows('select * from legacy_results where edition_id=$1', [edition.id]);
  const saved = await archived();
  assert.deepEqual(saved.map(r => [r.source_match_id, r.source_segment_id, Number(r.cardinal_points), Number(r.silver_points)]), [[match, s.id, 0, 1]]);
  assert.deepEqual(await publish(), edition);
  await f.rows("update tournaments set status='live' where id=$1", [f.cup]);
  await assert.rejects(finish(), /archiv/i);
  await assert.rejects(change(f, shot(14), 4), /archiv/i);
  assert.deepEqual(await archived(), saved);
  assert.deepEqual(await f.rows('select * from official_round_statistics where match_id=$1', [match]), []);
});

test('a clinch is optional: incomplete sides, gaps, stale offers or a missing tee cannot post a nine', async t => {
  const f = await pickupField(t);
  const [s] = await f.plan(f.nine(1)), match = s.match_id;
  const offer = async () => (await f.read(f.blue, s)).segments[0].pickup;
  const rejected = async revision => {
    const before = await ledger(f, match);
    await assert.rejects(f.pickup(f.blue, s, revision));
    assert.deepEqual(await ledger(f, match), before);
    assert.deepEqual(await f.rows('select * from private.cup_side_pickups'), []);
    assert.deepEqual(await f.rows('select * from match_result_audit'), []);
    assert.equal((await f.complete(f.blue, match)).finalized, false);
  };
  // Five wins across six holes are not a prefix. Fill the missing side, not a winner.
  for (const h of [1, 2, 4, 5, 6]) await f.play(s, h, 4, 6);
  assert.ok(!await offer());
  await rejected('0'.repeat(64));
  await f.post(s, 3, 'cardinal', 4);
  assert.ok(!await offer());
  await rejected(null);
  const next = await f.post(s, 3, 'silver', 6);
  assert.equal(next.pickup.through_hole, 6);
  const first = await offer();
  assert.deepEqual([first.holes_played, first.through_hole], [5, 6], 'a later played hole does not change the first clinch');
  await rejected(next.pickup.revision); // Different reporter.
  await rejected(null);
  await assert.rejects(f.pickup(f.blue, s, first.revision, f.alternate.id), /tee/i);
  const partnerShot = (await ledger(f, match)).find(h => h.user_id === f.whitePartner && h.hole_number === 2);
  await change(f, partnerShot, 7); // Exact same winner: the hidden opponent's score still changed.
  await rejected(first.revision);
  const { revision } = await offer();
  assert.notEqual(revision, first.revision);
  await f.rows('update holes set stroke_index=null where tee_id=$1 and hole_number=18', [f.tee.id]);
  assert.ok(!await offer());
  await rejected(revision);
  await f.rows('update holes set stroke_index=18 where tee_id=$1 and hole_number=18', [f.tee.id]);
  await f.rows("update tournament_memberships set status='pending' where tournament_id=$1 and user_id=$2", [f.cup, f.blue]);
  await assert.rejects(f.pickup(f.blue, s, revision), { code: '42501' });
  await f.rows("update tournament_memberships set status='active' where tournament_id=$1 and user_id=$2", [f.cup, f.blue]);
  await f.post(s, 7, 'silver', 6);
  assert.ok(!await offer(), 'an opponent is playing on');
  await rejected(revision);
  await f.post(s, 7, 'cardinal', 4);
  const throughSeven = await offer();
  await rejected(revision);
  await f.play(s, 8, 4, 6);
  await rejected(throughSeven.revision);
  const final = await f.play(s, 9, 4, 6);
  assert.equal(final.completion.finalized, true, 'the original final save still settles a fully played card');
  assert.ok(!final.pickup && !await offer());
  assert.deepEqual(await f.rows('select * from private.cup_side_pickups'), []);
  assert.deepEqual(await awards(f, match), [{ start_hole: 1, status: 'final', holes_played: 5, differential: 5,
    result: 'Blue wins 5 & 4', blue: 1, white: 0 }]);
  assert.deepEqual(await f.rows('select holes_played,gross_total from official_round_statistics where match_id=$1 order by gross_total', [match]),
    [36, 36, 54, 55].map(gross_total => ({ holes_played: 9, gross_total })));
});

test('each rotated Singles nine has its own pickup: both actors, duplicate submissions and rollback', async t => {
  const f = await pickupField(t);
  const [front, back] = await f.plan(f.nine(1, [0, 1]), f.nine(10, [2, 1])), match = front.match_id;
  for (let h = 1; h <= 5; h++) {
    await f.play(front, h, 5, 4);
    await f.play(back, h + 9, 4, 5);
  }
  const offer = async (who, s) => (await f.read(who, s)).segments.find(seg => seg.id === s.id).pickup;
  const first = await offer(f.bluePartner, back);
  await f.rows("update tournament_memberships set status='pending' where tournament_id=$1 and user_id=$2", [f.cup, f.white]);
  assert.ok(!await offer(f.bluePartner, back), 'a player left this matchup before confirmation');
  await assert.rejects(f.pickup(f.bluePartner, back, first.revision));
  await f.rows("update tournament_memberships set status='active' where tournament_id=$1 and user_id=$2", [f.cup, f.white]);
  const receipts = () => f.rows('select segment_id,confirmed_by,through_hole from private.cup_side_pickups order by through_hole');
  // The fixture queues overlapping requests on one PostgreSQL backend.
  const other = await offer(f.white, back);
  const calls = await Promise.allSettled([f.pickup(f.bluePartner, back, first.revision), f.pickup(f.white, back, other.revision)]);
  assert.deepEqual(calls.map(c => c.status).sort(), ['fulfilled', 'rejected']);
  const winner = calls.find(c => c.status === 'fulfilled').value;
  assert.equal(winner.completion.finalized, false);
  const one = [{ segment_id: back.id, confirmed_by: winner.actor_id, through_hole: 14 }];
  assert.deepEqual(await receipts(), one);
  assert.equal((await offer(f.white, back)).confirmed, true);
  assert.equal((await offer(f.white, front)).confirmed, false);
  const { revision } = await offer(f.blue, front);
  await f.db.exec("alter table matches add constraint pickup_rollback check (status <> 'final') not valid");
  await assert.rejects(f.pickup(f.blue, front, revision), { code: '23514' });
  assert.deepEqual(await receipts(), one, 'a refused native final must also roll back its new marker');
  assert.deepEqual(await f.rows('select id from match_segments where cup_pickup_confirmed'), [{ id: back.id }]);
  assert.deepEqual(await f.rows('select * from match_result_audit'), []);
  await f.db.exec('alter table matches drop constraint pickup_rollback');
  assert.equal((await f.pickup(f.blue, front, revision)).completion.finalized, true);
  assert.deepEqual(await receipts(), [{ segment_id: front.id, confirmed_by: f.blue, through_hole: 5 }, ...one]);
  assert.deepEqual(await awards(f, match), [
    { start_hole: 1, status: 'final', holes_played: 5, differential: -5, result: 'White wins 5 & 4', blue: 0, white: 1 },
    { start_hole: 10, status: 'final', holes_played: 5, differential: 5, result: 'Blue wins 5 & 4', blue: 1, white: 0 },
  ]);
  assert.equal((await ledger(f, match)).length, 20);
  assert.deepEqual(await f.rows('select * from official_round_statistics'), []);
});

test('071 upgrades populated 067 without changing the native scorer, archived data, existing strokes or access', async t => {
  const f = await pickupField(t, { throughMigration: 67 });
  const [whole] = await f.plan(f.nine(1, [0, 1]));
  const [partial] = await f.plan(f.nine(10));
  for (let h = 1; h <= 9; h++) await f.play(whole, h, 3, 5);
  for (let h = 10; h <= 14; h++) await f.play(partial, h, 5, 3);
  assert.equal((await f.complete(f.blue, partial.match_id)).finalized, false);
  const snapshot = () => f.rows(`select
    (select jsonb_agg(m order by m.id) from matches m) matches,
    (select jsonb_agg(s order by s.id) from match_segments s) nines,
    (select jsonb_agg(r order by r.id) from rounds r) rounds,
    (select jsonb_agg(h order by h.id) from scores h) scores,
    (select jsonb_agg(o order by o.round_id) from official_round_statistics o) stats,
    (select jsonb_agg(a order by a.event_sequence) from match_result_audit a) history,
    (select jsonb_agg(l order by l.id) from legacy_results l) archive,
    (select jsonb_agg(pg_get_functiondef(oid) order by oid) from pg_proc where pronamespace='public'::regnamespace
      and proname in ('complete_match_if_ready','finalize_match_results','correct_hole_score','relative_match_hole_strokes')) scorer`);
  const original = await snapshot();
  assert.equal(original[0].stats.length, 2);
  assert.equal(original[0].history.length, 1);
  // An early win before 071 (including a fully played 5 & 4) is not a pickup.
  for (const s of original[0].nines) s.cup_pickup_confirmed = false;
  const migration = await readFile(new URL('../supabase/migrations/071_cup_side_pickups.sql', import.meta.url), 'utf8');
  await f.db.exec(`create role pickup_installer nologin; grant postgres to pickup_installer; set role pickup_installer;
    alter default privileges grant execute on functions to anon,authenticated,service_role;
    alter default privileges grant all on tables to anon,authenticated,service_role`);
  await f.db.exec(migration);
  await f.db.exec(`alter default privileges revoke execute on functions from anon,authenticated,service_role;
    alter default privileges revoke all on tables from anon,authenticated,service_role; reset role; drop role pickup_installer`);
  assert.deepEqual(await snapshot(), original);
  assert.deepEqual(await f.rows(`select role_name,
    has_function_privilege(role_name,'public.finish_cup_side_nine(uuid,uuid,uuid,uuid,text)','execute') finish,
    has_function_privilege(role_name,'private.cup_pickup_fields(public.match_segments,boolean)','execute') proof,
    has_function_privilege(role_name,'private.protect_cup_pickup()','execute') guard,
    has_table_privilege(role_name,'private.cup_side_pickups','select,insert,update,delete,truncate') direct
    from (values('anon'),('authenticated'),('service_role')) a(role_name) order by role_name`),
  ['anon', 'authenticated', 'service_role'].map(role_name => ({ role_name, finish: role_name === 'authenticated', proof: false, guard: false, direct: false })));
  assert.ok(!(await f.read(f.blue, whole)).segments[0].pickup);
  const { revision } = (await f.read(f.white, partial)).segments[0].pickup;
  assert.equal((await f.pickup(f.white, partial, revision)).completion.finalized, true);
  const publish = async () => (await f.as(f.admin, 'select to_jsonb(complete_tournament_archive($1)) e', [f.cup]))[0].e;
  const edition = await publish(), finished = await snapshot();
  const card = await f.read(f.white, partial);
  assert.deepEqual([edition.cardinal_total, edition.silver_total], [1, 1]);
  await f.db.exec(migration);
  assert.deepEqual(await f.read(f.white, partial), card);
  assert.deepEqual(await publish(), edition);
  assert.deepEqual(await snapshot(), finished);
});

test('incomplete partner evidence and an untrusted original round on the other nine cannot be bypassed with a pickup', async t => {
  const f = await pickupField(t);
  const [front, back] = await f.plan(f.nine(1), f.nine(10));
  for (let h = 1; h <= 5; h++) await f.play(front, h, 4, 6);
  const offer = async () => (await f.read(f.blue, front)).segments[0].pickup;
  const { revision } = await offer();
  const stroke = (await ledger(f, front.match_id)).find(h => h.user_id === f.whitePartner && h.hole_number === 1);
  await f.as(f.admin, "select correct_hole_score($1,1,'Missing second partner',null,true)", [stroke.round_id]);
  assert.ok(!await offer());
  await assert.rejects(f.pickup(f.blue, front, revision), /pickup/i);
  await f.as(f.admin, "select correct_hole_score($1,1,'Recovered actual gross',6,false)", [stroke.round_id]);
  assert.notEqual((await offer()).revision, revision);
  await assert.rejects(f.pickup(f.blue, front, revision), /pickup/i);
  for (let h = 10; h <= 18; h++) await f.play(back, h, 4, 4);
  assert.equal((await f.pickup(f.blue, front, (await offer()).revision)).completion.finalized, true);
  const [a, b] = await f.plan(f.nine(1, [0, 1]), f.nine(10, [0, 3]));
  for (let h = 1; h <= 5; h++) await f.play(a, h, 4, 6);
  for (let h = 10; h <= 18; h++) await f.play(b, h, 4, 4);
  const prior = (await f.read(f.blue, a)).segments[0].pickup;
  // An untrusted prior round is a match-wide stop in submit_cup_side_hole,
  // even when the golfer isn't assigned to the nine that is being posted.
  await f.rows('update rounds set cup_handicap_index=null where match_id=$1 and user_id=$2', [a.match_id, f.whitePartner]);
  await assert.rejects(f.post(a, 6, 'cardinal', 4), /existing round/i);
  assert.ok(!(await f.read(f.blue, a)).segments[0].pickup);
  await assert.rejects(f.pickup(f.blue, a, prior.revision), /pickup|existing round/i);
  assert.deepEqual(await f.rows('select * from private.cup_side_pickups where match_id=$1', [a.match_id]), []);
});
