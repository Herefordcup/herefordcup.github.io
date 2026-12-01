import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';

// Native migrations, including the exclusion constraint, and one authenticated
// transaction per organizer action. No player session is needed to plan a card.
async function field(t, throughMigration = 53) {
  const f = await createMixedEntryFixture({ throughMigration });
  t.after(() => f.db.close());
  const rows = async (sql, args = []) => (await f.db.query(sql, args)).rows;
  const [{ id: cup }] = await rows(`insert into public.tournaments(name,slug,edition_year,status,starts_on,ends_on,created_by)
    values('Planning fixture','hereford-cup-2027',2027,'open','2027-03-18','2027-03-21',$1) returning id`, [f.admin]);
  await rows(`insert into public.tournament_memberships(tournament_id,user_id,role,status,team)
    select $1,user_id,'player','active',team from public.tournament_memberships where tournament_id=$2 and team is not null
    on conflict (tournament_id,user_id) do update set status='active',role='player',team=excluded.team`, [cup, f.tournament]);
  await rows('update public.tournaments set edition_year=2027 where id=$1', [f.tournament]);
  await f.as(f.admin, "select public.set_tournament_member_role($1,$2,'admin')", [cup, f.blue]);
  return { ...f, cup, rows };
}
const match = f => ({ tournament_id: f.cup, course_id: f.tee.course_id, name: 'Morning group', session: 'Saturday',
  starts_at: '2027-03-20T14:12:00Z' });
const nine = (f, start = 1, ids = [0, 1, 2, 3]) => ({ segment_number: start === 1 ? 1 : 2,
  start_hole: start, end_hole: start + 8, format: ids.length === 2 ? 'singles' : 'fourball', scoring_mode: 'net',
  entry_mode: 'individual_scores', handicap_allowance: ids.length === 2 ? 100 : 90, point_value: 1,
  players: ids.map((index, i) => ({ ...f.players[index], playing_order: i + 1 })) });
const plan = async (f, payload = match(f), segments = [nine(f)], tee = f.tee.id, actor = f.blue) =>
  (await f.as(actor, 'select public.save_cup_side_match_plan($1,$2,$3) as id', [JSON.stringify(payload), JSON.stringify(segments), tee]))[0].id;

test('the exact edition organizer plans one shared tee for four golfers without opening a player round', async t => {
  const f = await field(t);
  assert.deepEqual(await f.as(f.blue, 'select public.is_admin() as global, public.is_tournament_admin($1) as organizer', [f.cup]),
    [{ global: false, organizer: true }]);
  // Only an organizer is involved, including when a partner has not entered an index yet.
  await f.as(f.admin, 'select public.set_tournament_member_handicap($1,$2,0)', [f.cup, f.white]);
  const indexes = () => f.rows('select id,handicap_index,handicap_needs_entry from public.profiles where id=any($1::uuid[]) order by id',
    [f.players.map(p => p.user_id)]);
  const before = await indexes();
  assert.equal(before.find(p => p.id === f.white).handicap_needs_entry, false);
  assert.equal(before.find(p => p.id === f.whitePartner).handicap_needs_entry, true);

  const id = await plan(f);
  const readPlan = user => f.as(user, `select m.course_id,m.cup_tee_id,m.status,s.format,s.entry_mode,s.handicap_allowance::int,
    s.start_hole,s.end_hole,s.point_value::int,s.match_stroke_cap,
    (select array_agg(p.user_id order by p.playing_order) from public.match_segment_players p where p.segment_id=s.id) as lineup
    from public.matches m join public.match_segments s on s.match_id=m.id where m.id=$1`, [id]);
  const expected = [{ course_id: f.tee.course_id, cup_tee_id: f.tee.id, status: 'scheduled', format: 'fourball',
    entry_mode: 'individual_scores', handicap_allowance: 90, start_hole: 1, end_hole: 9, point_value: 1, match_stroke_cap: 1,
    lineup: f.players.map(p => p.user_id) }];
  const beforeRead = await snapshot(f);
  assert.deepEqual(await readPlan(f.blue), expected);
  assert.deepEqual(await readPlan(f.whitePartner), expected);
  assert.deepEqual(await snapshot(f), beforeRead, 'opening the saved match did not write or start it');
  assert.deepEqual(await f.rows('select id from public.rounds where match_id=$1', [id]), []);
  assert.deepEqual(await f.rows('select id from public.scores'), []);
  assert.deepEqual(await indexes(), before);
});

// Compare native identities, timestamps, lineup, evidence and outbox, not just row counts.
const planTables = ['matches', 'match_segments', 'match_segment_players', 'match_players', 'rounds', 'scores',
  'match_hole_outcomes', 'match_result_audit', 'score_correction_audit', 'team_score_correction_audit', 'match_commentaries',
  'tournament_events', 'notification_jobs'];
async function snapshot(f, { omitBinding = false } = {}) {
  const state = {};
  for (const table of planTables) {
    const projection = table === 'matches' && omitBinding ? "to_jsonb(r)-'cup_tee_id'" : 'to_jsonb(r)';
    state[table] = (await f.rows(`select ${projection} as row from public.${table} r order by ${projection}`)).map(x => x.row);
  }
  return state;
}

const legacy = async (f, payload, segments, actor = f.admin, firstGeneration = false) => (await f.as(actor,
  firstGeneration ? 'select public.save_match_plan($1,$2) as id' : 'select public.save_match_plan_with_entry_modes($1,$2) as id',
  [JSON.stringify(payload), JSON.stringify(segments)]))[0].id;

const rename = (f, id, name, edition = f.cup) => ({ intent:'rename', tournament_id:edition, id, name });

test('rename intent needs an existing bound match in the organizer’s exact Cup edition, never a create or conversion', async t => {
  const f = await field(t), card = [nine(f)], bound = await plan(f), unbound = await legacy(f, match(f), card);
  const otherMatch = (await f.plan()).id, request = rename(f, bound, 'New label');
  const original = await snapshot(f);
  for (const [payload, segments, tee, actor, reason] of [
    [rename(f, undefined, 'Missing match'), [], null, f.blue, /reopen/i],
    [rename(f, unbound, 'Original scorecard'), [], null, f.blue, /reopen/i],
    [rename(f, otherMatch, 'Wrong match'), [], null, f.admin, /reopen/i],
    [rename(f, otherMatch, 'Same year, other edition', f.tournament), [], null, f.admin, /edition/i],
    [request, [], null, f.white, /administrator/i],
    [{...request, name:'   '}, [], null, f.blue, /name/i],
    [{...request, course_id:f.tee.course_id}, [], null, f.blue, /name-only/i],
    [request, card, f.alternate.id, f.blue, /name-only/i],
    [{...match(f), intent:'rename'}, card, f.tee.id, f.blue, /name-only/i],
  ]) {
    await assert.rejects(plan(f, payload, segments, tee, actor), reason);
    assert.deepEqual(await snapshot(f), original);
  }
});

test('a repeated rename preserves a scored card, its handicap snapshots and audit; finalized and published awards stay locked', async t => {
  const f = await field(t,54), card = [nine(f,1,[0,1])], id = await plan(f,match(f),card);
  const [{id:segment}] = await f.rows('select id from public.match_segments where match_id=$1',[id]);
  for (const [player,index] of [[f.blue,8],[f.white,0]]) await f.as(f.admin,'select public.set_tournament_member_handicap($1,$2,$3)',[f.cup,player,index]);
  const post = (who,hole,gross) => f.as(who,'select public.submit_cup_side_hole($1,$2,$3,$4,$5,$6)',
    [f.cup,id,segment,f.tee.id,hole,JSON.stringify([{user_id:who,gross_score:gross}])]);
  await post(f.blue,1,5); await post(f.white,1,6);
  const [{id:round}] = await f.rows('select id from public.rounds where match_id=$1 and user_id=$2',[id,f.blue]);
  await f.as(f.admin,"select public.correct_hole_score($1,1,'Confirmed with both golfers',4,false)",[round]);
  const before = await snapshot(f), label = 'Saturday Singles', request = rename(f,id,label);
  assert.deepEqual([before.rounds.find(r=>r.id===round).cup_handicap_index,before.rounds.find(r=>r.id===round).course_handicap,
    before.scores.find(s=>s.round_id===round).gross_score,before.score_correction_audit.length], [8,8,4,1]);
  assert.equal(await plan(f, request, [], null), id);
  const after = await snapshot(f);
  assert.deepEqual(after.matches, [{...before.matches[0],name:label,updated_at:after.matches[0].updated_at}]);
  for (const table of planTables.filter(k=>!['matches','notification_jobs'].includes(k))) assert.deepEqual(after[table],before[table],table);
  // An unchanged rename does no UPDATE; the target row and the edition's publication/roster fence must still be locked.
  const [repeat] = await f.as(f.blue, `with receipt as materialized (select public.save_cup_side_match_plan($1,'[]'::jsonb,null) as id)
    select id,(select m.xmax::text = pg_current_xact_id()::text from public.matches m where m.id=receipt.id) as match_locked,
      exists(select from pg_locks l join public.matches m on m.id=receipt.id where l.pid=pg_backend_pid() and l.granted
        and l.locktype='advisory' and l.mode='ExclusiveLock' and l.objsubid=1
        and ((l.classid::bigint << 32) | l.objid::bigint)=hashtextextended(m.tournament_id::text,0)) as edition_locked from receipt`,[JSON.stringify(request)]);
  assert.deepEqual(repeat,{id,match_locked:true,edition_locked:true});
  await assert.rejects(plan(f,{...match(f),id},card,f.alternate.id), /round|play/i);
  assert.deepEqual(await snapshot(f),after,'a repeat rename does not touch the match timestamp, outbox, rounds or scores');
  for (let h=2; h<=9; h++) { await post(f.blue,h,4); await post(f.white,h,6); }
  const points = () => f.rows('select source_segment_id,cardinal_points::int,silver_points::int from public.competition_archive_lines where source_segment_id=$1',[segment]);
  const awarded = [{source_segment_id:segment,cardinal_points:1,silver_points:0}];
  assert.deepEqual(await points(),awarded);
  const closed = await snapshot(f);
  await assert.rejects(plan(f,rename(f,id,'After final'),[],null), /reopen/i);
  assert.deepEqual(await snapshot(f),closed); assert.deepEqual(await points(),awarded);
  await f.as(f.admin,'select public.complete_tournament_archive($1)',[f.cup]);
  const published = () => f.rows('select to_jsonb(e) as edition,to_jsonb(r) as result from public.legacy_editions e join public.legacy_results r on r.edition_id=e.id where r.source_segment_id=$1',[segment]);
  const archived = await published(); assert.equal(archived[0].edition.published,true);
  await assert.rejects(plan(f,rename(f,id,'After publication'),[],null), /current|archived/i);
  assert.deepEqual(await published(),archived); assert.deepEqual(await points(),awarded);
});

test('only the Cup organizer planner can change a bound plan; both older callers can rename without losing its tee', async t => {
  const f = await field(t), front = nine(f, 1, [0, 1]), back = nine(f, 10, [2, 1]);
  const id = await plan(f, match(f), [front, back]);
  const base = { ...match(f), id };
  const read = () => f.rows(`select m.name,m.course_id,m.cup_tee_id,s.id,s.format,s.match_stroke_cap
    from public.matches m join public.match_segments s on s.match_id=m.id where m.id=$1 order by s.start_hole`, [id]);
  const initial = await read();
  // Tee only: keep the original segment identities. Repeated exact saves are reads.
  assert.equal(await plan(f, base, [front, back], f.alternate.id), id);
  assert.deepEqual(await read(), initial.map(row => ({ ...row, cup_tee_id: f.alternate.id })));
  const exact = await snapshot(f);
  assert.equal(await plan(f, base, [front, back], f.alternate.id), id);
  assert.deepEqual(await snapshot(f), exact);
  for (const firstGeneration of [false, true]) {
    const name = firstGeneration ? 'Renamed by original planner' : 'Renamed by entry-mode planner';
    const input = firstGeneration ? [front, back].map(({ entry_mode, ...s }) => s) : [front, back];
    assert.equal(await legacy(f, { ...base, name }, input, f.admin, firstGeneration), id);
    assert.deepEqual(await read(), initial.map(row => ({ ...row, name, cup_tee_id: f.alternate.id })));
    const original = await snapshot(f);
    for (const [payload, segments] of [[base, [back]], [{ ...base, course_id: null }, input],
      [base, [{ ...front, entry_mode: 'hole_outcomes' }, back]]]) {
      await assert.rejects(legacy(f, payload, segments, f.admin, firstGeneration), /bound|official tee|Cup side/i);
      assert.deepEqual(await snapshot(f), original);
    }
  }
  // A different REAL course and tee may be configured together before any rounds exist.
  const [other] = await f.rows(`select t.id,t.course_id from public.tees t join public.courses c on c.id=t.course_id
    where c.name='Pinehurst No. 2' and t.name='White' and t.rating_category='M'`);
  const name = 'Replanned Best Ball';
  assert.equal(await plan(f, { ...base, name, course_id: other.course_id }, [nine(f)], other.id), id);
  const rebuilt = await read();
  assert.equal(rebuilt.length, 1);
  assert.deepEqual(rebuilt[0], { id: rebuilt[0].id, name, course_id: other.course_id, cup_tee_id: other.id, format: 'fourball', match_stroke_cap: 1 });
  assert.ok(initial.every(s => s.id !== rebuilt[0].id));
  const saved = await snapshot(f);
  await assert.rejects(plan(f, { ...base, name: 'Stale course' }, [nine(f)], other.id), /course/i);
  assert.deepEqual(await snapshot(f), saved);
});

test('changing only the tee still requires the originally assigned golfers to be active on their recorded teams', async t => {
  const f = await field(t), card = [nine(f)], id = await plan(f), base = { ...match(f), id };
  await f.as(f.admin, "select public.set_tournament_member_team($1,$2,'cardinal')", [f.cup, f.whitePartner]);
  const unchanged = await snapshot(f);
  await assert.rejects(plan(f, base, card, f.alternate.id), /team|roster|lineup/i);
  assert.deepEqual(await snapshot(f), unchanged);
  assert.equal(await plan(f, { ...base, name: 'Same scorecard' }, card), id, 'name-only saves need not requalify the lineup');
  await f.as(f.admin, "select public.set_tournament_member_team($1,$2,'silver')", [f.cup, f.whitePartner]);
  assert.equal(await plan(f, base, card, f.alternate.id), id);
});

test('prospective Cup plans refuse stale rules and incomplete rosters before leaving any native rows', async t => {
  const f = await field(t), front = nine(f), back = nine(f, 10), singles = nine(f, 1, [0, 1]);
  const before = await snapshot(f);
  for (const [changes, segments, reason] of [
    [{ status: 'final' }, [front], /status|scheduled/i],
    [{ scoring_mode: 'gross' }, [front], /scoring|net/i],
    [{ format: 'singles' }, [front], /format/i],
    [{}, [{ ...front, match_stroke_cap: null }], /cap|stroke/i],
    [{}, [{ ...front, match_stroke_cap: 2 }], /cap|stroke/i],
    [{}, [], /segment/i],
    [{}, [front, { ...back, entry_mode: 'hole_outcomes' }], /individual|entry/i],
    [{}, [{ ...front, format: 'foursomes' }], /Singles|Best Ball/i],
    [{}, [{ ...front, end_hole: 18 }], /nine/i],
    [{}, [{ ...front, point_value: 2 }], /point/i],
    [{}, [{ ...singles, handicap_allowance: 90 }], /100/],
    [{}, [front, { ...back, scoring_mode: 'gross', handicap_allowance: null }], /net/i],
    [{}, [singles, nine(f, 10, [0, 1])], /opponent/i],
    [{}, [front, { ...back, players: back.players.slice(1) }], /per side/i],
    [{}, [front, { ...back, players: back.players.map((p, i) => i ? p : { ...p, team: 'silver' }) }], /team/i],
  ]) {
    await assert.rejects(plan(f, { ...match(f), ...changes }, segments), reason);
    assert.deepEqual(await snapshot(f), before);
  }
  await f.rows("update public.tournament_memberships set status='pending' where tournament_id=$1 and user_id=$2", [f.cup, f.whitePartner]);
  await assert.rejects(plan(f), /active tournament member/i);
  assert.deepEqual(await snapshot(f), before);
});

test('tee selection requires the chosen available course, a rated non-Blue tee and the whole 18-hole SI scale', async t => {
  const f = await field(t), payload = match(f), course = f.tee.course_id;
  const before = await snapshot(f);
  const reject = async (tee, reason, changes = {}) => {
    await assert.rejects(plan(f, { ...payload, ...changes }, [nine(f)], tee), reason);
    assert.deepEqual(await snapshot(f), before, 'a refused choice leaves the entire native plan and outbox untouched');
  };
  const [{ id: otherCourse }] = await f.rows("insert into public.courses(name) values('Second fixture course') returning id");
  await reject(null, /tee/i);
  await reject(f.tee.id, /course/i, { course_id: null });
  await reject(f.tee.id, /course/i, { course_id: otherCourse });
  await f.rows("update public.tees set name='  White / bLUE Tee  ' where id=$1", [f.alternate.id]);
  await reject(f.alternate.id, /non-Blue/i);
  await f.rows("update public.tees set name='White',rating=null where id=$1", [f.alternate.id]);
  await reject(f.alternate.id, /rated|rating/i);
  await f.rows('update public.tees set rating=72,slope=null where id=$1', [f.alternate.id]);
  await reject(f.alternate.id, /rated|slope/i);
  await f.rows('update public.tees set slope=113 where id=$1', [f.alternate.id]);
  await f.rows('update public.holes set stroke_index=null where tee_id=$1 and hole_number=18', [f.alternate.id]);
  await reject(f.alternate.id, /stroke index/i);
  await f.rows('delete from public.holes where tee_id=$1 and hole_number=18', [f.alternate.id]);
  await reject(f.alternate.id, /holes|stroke index/i);
  await f.rows('update public.courses set active=false where id=$1', [course]);
  await reject(f.tee.id, /active|available/i);
  await f.rows("update public.courses set active=true,available_from='2027-03-21' where id=$1", [course]);
  await reject(f.tee.id, /available/i);
  await f.rows("update public.courses set available_from=null,unavailable_until='2027-03-20' where id=$1", [course]);
  await reject(f.tee.id, /available/i, { starts_at: '2027-03-21T02:00:00Z' }); // still Saturday Eastern
  await reject(f.tee.id, /available/i, { starts_at: null }); // unknown tee time cannot ignore dated closures
  await f.rows("update public.courses set unavailable_until=null,available_from='2027-03-20' where id=$1", [course]);
  await f.rows("update public.tees set name='Bluegrass',rating_category='U' where id=$1", [f.tee.id]);
  const id = await plan(f, payload, [nine(f, 10, [2, 1])], f.tee.id, f.admin);
  assert.deepEqual(await f.rows(`select m.cup_tee_id,s.start_hole,s.end_hole,s.handicap_allowance::int,s.match_stroke_cap
    from public.matches m join public.match_segments s on s.match_id=m.id where m.id=$1`, [id]),
  [{ cup_tee_id: f.tee.id, start_hole: 10, end_hole: 18, handicap_allowance: 100, match_stroke_cap: 1 }]);
});

test('the new permission is only for the active exact-edition organizer, never the older planners or a same-year edition', async t => {
  const f = await field(t), card = [nine(f, 1, [0, 1])], payload = match(f);
  await f.as(f.admin, "select public.set_tournament_member_role($1,$2,'admin')", [f.tournament, f.whitePartner]);
  await f.rows("update public.tournament_memberships set role='captain' where tournament_id=$1 and user_id=$2", [f.cup, f.bluePartner]);
  const otherPayload = { ...payload, tournament_id: f.tournament };
  const otherPlan = [{ ...card[0], end_hole: 18, scoring_mode: 'gross', handicap_allowance: null }];
  const oldId = await legacy(f, otherPayload, otherPlan);
  await f.rows('delete from public.tournament_memberships where user_id=$1 and tournament_id=$2', [f.admin, f.cup]);
  const id = await plan(f, payload, card, f.tee.id, f.admin); // global organizer, no local membership
  const before = await snapshot(f);
  for (const [actor, target, reason] of [[f.white, payload, /administrator/i], [f.bluePartner, payload, /administrator/i],
    [f.whitePartner, payload, /administrator/i], [f.blue, otherPayload, /administrator|edition/i],
    [f.whitePartner, otherPayload, /administrator|edition/i], [f.admin, otherPayload, /edition/i],
    [f.blue, { ...payload, id: oldId }, /not found.*tournament/i]]) {
    await assert.rejects(plan(f, target, card, f.tee.id, actor), reason);
  }
  for (const firstGeneration of [true, false]) {
    await assert.rejects(legacy(f, { ...payload, id }, card, f.blue, firstGeneration), /administrator/i);
    await assert.rejects(legacy(f, payload, card, f.blue, firstGeneration), /administrator/i);
  }
  assert.deepEqual(await snapshot(f), before);
  await f.as(f.admin, "select public.set_tournament_member_role($1,$2,'admin')", [f.cup, f.whitePartner]);
  assert.ok(await plan(f, payload, card, f.tee.id, f.whitePartner), 'an organizer need not be playing in the match');
  await f.rows("update public.tournament_memberships set status='pending' where tournament_id=$1 and user_id=$2", [f.cup, f.whitePartner]);
  const pending = await snapshot(f);
  await assert.rejects(plan(f, payload, card, f.tee.id, f.whitePartner), /administrator/i);
  assert.deepEqual(await f.as(f.whitePartner, 'select cup_tee_id from public.matches where id=$1', [id]), []);
  assert.deepEqual(await snapshot(f), pending);
  await f.rows('update public.tournaments set edition_year=2028 where id=$1', [f.cup]);
  await assert.rejects(plan(f, payload, card, f.tee.id, f.admin), /edition/i, 'slug without the right year is not canonical');
  assert.deepEqual(await snapshot(f), pending);
});

const migration = () => readFile(new URL('../supabase/migrations/053_cup_side_match_plans.sql', import.meta.url), 'utf8');
const grants = f => f.rows(`select r.name,p.oid::regprocedure::text as signature from pg_proc p
  cross join (values('anon'),('authenticated'),('service_role')) as r(name) where p.pronamespace='public'::regnamespace
  and has_function_privilege(r.name,p.oid,'execute') order by 1,2`);
const newRpc = 'save_cup_side_match_plan(jsonb,jsonb,uuid)';

test('upgrade and replay leave unbound plans, personal rounds and posted scores intact and add just one client RPC', async t => {
  const f = await field(t, 52), payload = match(f), card = [nine(f, 1, [0, 1])];
  const unplayed = await legacy(f, payload, card), posted = await legacy(f, payload, card);
  const r = await f.openRound(f.white, posted);
  await f.saveScores(f.white, r, [{ hole_number: 1, gross_score: 5 }]);
  await f.as(f.admin, "select public.correct_hole_score($1,1,'Confirmed on the card',4,false)", [r]);
  const practice = await f.openRound(f.blue, null);
  await f.saveScores(f.blue, practice, [{ hole_number: 1, gross_score: 6 }]);
  await f.rows(`insert into public.tournament_events(tournament_id,course_id,title,starts_at,event_type,is_competitive)
    values($1,$2,'Optional practice','2027-03-18T16:00Z','golf',false)`, [f.cup, f.tee.course_id]);
  const before = await snapshot(f, { omitBinding: true }), executable = await grants(f), sql = await migration();
  for (let run = 0; run < 2; ++run) {
    await f.db.exec(sql);
    assert.deepEqual(await snapshot(f, { omitBinding: true }), before);
    const after = await grants(f);
    assert.deepEqual(after.filter(p => p.signature !== newRpc), executable);
    assert.deepEqual(after.filter(p => p.signature === newRpc), [{ name: 'authenticated', signature: newRpc }]);
    assert.deepEqual(await f.rows(`select is_nullable,data_type,column_default from information_schema.columns
      where table_schema='public' and table_name='matches' and column_name='cup_tee_id'`),
    [{ is_nullable: 'YES', data_type: 'uuid', column_default: null }]);
    assert.deepEqual(await f.rows("select has_column_privilege('authenticated','public.matches','cup_tee_id','update') as direct_write"),
      [{ direct_write: false }]);
    assert.deepEqual(await f.rows('select id from public.matches where cup_tee_id is not null'), []);
  }
  for (const id of [unplayed, posted]) {
    const renamed = { ...payload, id, name: 'Legacy name only' };
    await assert.rejects(plan(f, renamed, card), /unbound|original/i);
    assert.equal(await legacy(f, renamed, card), id);
    assert.deepEqual(await f.as(f.white, 'select name,cup_tee_id from public.matches where id=$1', [id]),
      [{ name: renamed.name, cup_tee_id: null }]);
  }
  const renamedState = await snapshot(f);
  for (const table of ['match_segments','match_players','match_segment_players','rounds','scores','score_correction_audit','match_result_audit']) {
    assert.deepEqual(renamedState[table], before[table]);
  }
  // Old clients can still create an ordinary unbound card; their JSON does not select the new planner.
  for (const firstGeneration of [true, false]) {
    const old = await legacy(f, { ...payload, cup_tee_id: f.tee.id }, card, f.admin, firstGeneration);
    assert.deepEqual(await f.rows('select cup_tee_id from public.matches where id=$1', [old]), [{ cup_tee_id: null }]);
  }
  const bound = await plan(f), withBound = await snapshot(f);
  await f.db.exec(sql);
  assert.deepEqual(await snapshot(f), withBound);
  assert.deepEqual(await f.rows('select id,cup_tee_id from public.matches where cup_tee_id is not null'), [{ id: bound, cup_tee_id: f.tee.id }]);
  // Replaying the previous native scoring migration followed by this migration
  // must reinstall the guard without losing a binding or backfilling an old plan.
  await f.db.exec(await readFile(new URL('../supabase/migrations/050_2027_match_scoring.sql', import.meta.url), 'utf8'));
  await f.db.exec(sql);
  assert.deepEqual(await snapshot(f), withBound);
  assert.equal(await plan(f, { ...payload, id: bound }, [nine(f)]), bound);
  assert.deepEqual(await snapshot(f), withBound);
});

test('an organizer can explicitly enable side scoring on a compatible unplayed existing plan without touching its nine or assignments', async t => {
  const f=await field(t), card=[nine(f)], model=match(f), id=await legacy(f,model,card);
  const payload={...model,id}, previous=await snapshot(f), opted={...payload,enable_side_scoring:true};
  for(const flag of [null,false,'true']) await assert.rejects(plan(f,{...payload,enable_side_scoring:flag},card),/unbound|original/i);
  assert.deepEqual(await snapshot(f),previous,'nothing is converted without an explicit boolean choice');
  assert.equal(await plan(f,opted,card),id);
  const after=await snapshot(f);assert.equal(after.matches.find(m=>m.id===id).cup_tee_id,f.tee.id);
  for(const name of planTables.filter(k=>k!=='matches')) assert.deepEqual(after[name],previous[name],name);
  assert.equal(await plan(f,opted,card),id);assert.deepEqual(await snapshot(f),after,'identical repeat does not replace the original rows');
  await assert.rejects(plan(f,opted,card,f.alternate.id),/changed|refresh|already/i);
  assert.deepEqual(await snapshot(f),after,'a stale first-setup form cannot override another organizer’s tee');
  const started=await legacy(f,model,card);await f.openRound(f.blue,started);const locked=await snapshot(f);
  await assert.rejects(plan(f,{...model,id:started,enable_side_scoring:true},card),/round|play/i);
  assert.deepEqual(await snapshot(f),locked,'even an empty opened round keeps its original contract');
});

test('enabling an unplayed pre-cap plan explicitly applies the current nine rules without stamping a played card', async t => {
  const f=await field(t,48), model=match(f), card=[nine(f,1,[0,1]),nine(f,10,[2,1])];
  const older=await legacy(f,model,card);
  const dir=new URL('../supabase/migrations/',import.meta.url);
  for(const file of ['049_2027_cup_scope.sql','050_2027_match_scoring.sql','051_2027_competition_setups.sql','052_2027_skills_and_rules.sql','053_cup_side_match_plans.sql']) await f.db.exec(await readFile(new URL(file,dir),'utf8'));
  const caps=()=>f.rows('select match_stroke_cap from public.match_segments where match_id=$1 order by start_hole',[older]);
  assert.deepEqual((await caps()).map(s=>s.match_stroke_cap),[null,null]);
  assert.equal(await plan(f,{...model,id:older,enable_side_scoring:true},card),older);
  assert.deepEqual((await caps()).map(s=>s.match_stroke_cap),[1,1]);assert.deepEqual(await f.rows('select id from public.rounds where match_id=$1',[older]),[]);
});

test('opening even an empty round locks a bound plan; posting or withdrawing its score never reopens setup', async t => {
  const f = await field(t), card = [nine(f, 1, [0, 1])], id = await plan(f, match(f), card);
  const base = { ...match(f), id }, r = await f.openRound(f.white, id);
  // These are the native rows of the 053 cutover, before the side submitter in 054.
  // Test the planner against score evidence, not a second implementation of that submitter.
  const rejectChanges = async () => {
    const before = await snapshot(f);
    await assert.rejects(plan(f, base, card, f.alternate.id), /round|play/i);
    await assert.rejects(plan(f, base, [nine(f)]), /round|play/i);
    assert.deepEqual(await snapshot(f), before);
  };
  await rejectChanges();
  await f.saveScores(f.white, r, [{ hole_number: 1, gross_score: 5 }]);
  const posted = await snapshot(f);
  assert.equal(await plan(f, { ...base, name: 'Renamed after first hole' }, card), id);
  assert.equal(await legacy(f, { ...base, name: 'Renamed from older planner' }, card), id);
  const renamed = await snapshot(f);
  for (const table of ['match_segments','match_players','match_segment_players','rounds','scores','match_result_audit']) {
    assert.deepEqual(renamed[table], posted[table]);
  }
  await rejectChanges();
  await f.as(f.admin, "select public.correct_hole_score($1,1,'Withdraw the original score',null,true)", [r]);
  assert.deepEqual(await f.rows('select id from public.scores where round_id=$1', [r]), []);
  assert.equal((await f.rows('select id from public.score_correction_audit where round_id=$1', [r])).length, 1);
  await rejectChanges();
});

test('a different migration executor retains the original planner ownership and does not expose a worker', async t => {
  const f = await field(t, 52), sql = await migration();
  // A local NOLOGIN role with no grants models an existing schema object's owner.
  // No application role changes, and no new admin authority is needed for this check.
  await f.db.exec(`create role original_plan_owner nologin;
    alter function public.rebuild_unplayed_match_plan(jsonb,jsonb) owner to original_plan_owner;
    alter function public.save_match_plan_with_entry_modes(jsonb,jsonb) owner to original_plan_owner;`);
  for (let run = 0; run < 2; ++run) {
    await f.db.exec(sql);
    assert.deepEqual(await f.rows(`select count(*)::int as routines,bool_and(proowner='original_plan_owner'::regrole) as original_owner,
      count(*) filter (where has_function_privilege('authenticated',oid,'execute'))::int as public_entrypoints
      from pg_proc where pronamespace='public'::regnamespace and proname in ('rebuild_unplayed_match_plan','check_cup_side_plan_tee',
        'save_guarded_ordinary_match_plan','save_match_plan_with_entry_modes','save_cup_side_match_plan')`),
    [{ routines: 6, original_owner: true, public_entrypoints: 2 }]);
  }
});

test('an already published Cup keeps every source result and published row on upgrade and replay', async t => {
  const f = await field(t, 52), payload = match(f), card = [nine(f, 1, [0, 1])];
  const id = await legacy(f, payload, card);
  for (const [user, gross] of [[f.blue, 4], [f.white, 5]]) {
    await f.saveScores(user, await f.openRound(user, id), Array.from({ length: 9 }, (_, i) => ({ hole_number: i + 1, gross_score: gross })));
  }
  assert.equal((await f.complete(f.white, id)).finalized, true);
  const archive = async () => (await f.as(f.admin, 'select to_jsonb(public.complete_tournament_archive($1)) as edition', [f.cup]))[0].edition;
  const edition = await archive();
  const published = () => f.rows(`select to_jsonb(e) as edition,to_jsonb(r) as result from public.legacy_editions e
    join public.legacy_results r on r.edition_id=e.id where e.source_tournament_id=$1 order by r.id`, [f.cup]);
  const result = await published(), original = await snapshot(f, { omitBinding: true });
  assert.deepEqual(result.map(x => [x.edition.published, x.result.source_match_id, x.result.cardinal_points, x.result.silver_points]),
    [[true, id, 1, 0]]);
  const sql = await migration();
  for (let run = 0; run < 2; ++run) {
    await f.db.exec(sql);
    await assert.rejects(plan(f, payload, card), /current|archived/i);
    await assert.rejects(plan(f, { ...payload, id, name: 'No archive edit' }, card), /current|archived/i);
    assert.deepEqual(await archive(), edition);
    assert.deepEqual(await published(), result);
    assert.deepEqual(await snapshot(f, { omitBinding: true }), original);
    assert.deepEqual(await f.rows('select status,cup_tee_id from public.matches where id=$1', [id]), [{ status: 'final', cup_tee_id: null }]);
  }
});
