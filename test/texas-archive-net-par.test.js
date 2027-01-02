import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { applyLedger } from '../scripts/e2e/competition-ledger-fixture.mjs';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';
import { legacyResultText } from '../src/legacy.js';

const correction = new URL('../supabase/migrations/066_texas_correction_revision.sql', import.meta.url);
const migration = new URL('../supabase/migrations/067_texas_archive_net_par.sql', import.meta.url);
const install = async db => db.exec(await readFile(migration, 'utf8'));
const drift = { code: 'P0001', message: 'Tournament archive has drifted from authoritative result rows' };

async function field(t, options) {
  const f = await createMixedEntryFixture(options);
  t.after(() => f.db.close());
  // Par 68, two strokes of team allowance: even gross is not even net.
  await f.db.query('update public.tees set par=68, rating_par=68, rating=68 where id=$1', [f.tee.id]);
  await f.db.query('update public.holes set par=3 where tee_id=$1 and hole_number in (3,7,12,16)', [f.tee.id]);
  for (const { user_id } of f.players) {
    await f.as(f.admin, 'select public.set_tournament_member_handicap($1,$2,4)', [f.tournament, user_id]);
  }
  await f.db.query(`insert into public.legacy_editions(edition_year,venue,destination,status,published)
    values (2099,'Test venue','Test destination','planned',false)`);
  return f;
}

// Two independent sides play threes on the first N holes, fours everywhere else.
async function play(f, tournament, startsAt, threes) {
  const session = { tournament_id: tournament, course_id: f.tee.course_id, tee_id: f.tee.id, name: 'Texas Cup',
    session_label: 'Texas', starts_at: startsAt, start_hole: 1, end_hole: 18, required_tee_shots: 4 };
  const squads = [
    { label: 'Blue', side: 'cardinal', squad_number: 1, player_ids: [f.blue, f.bluePartner] },
    { label: 'White', side: 'silver', squad_number: 1, player_ids: [f.white, f.whitePartner] },
  ];
  const [{ id }] = await f.as(f.admin, 'select public.save_texas_scramble_plan($1,$2) as id',
    [JSON.stringify(session), JSON.stringify(squads)]);
  const cards = () => f.as(f.admin, `select id, match_id, segment_id, status, playing_handicap, gross_total,
    par_total, net_score, points::int from public.texas_scramble_squads where session_id=$1 order by side`, [id]);
  for (const [index, card] of (await cards()).entries()) {
    for (let hole = 1; hole <= 18; hole++) {
      const player = squads[index].player_ids[(hole - 1) % 2];
      await f.as(player, 'select public.submit_texas_scramble_hole($1,$2,$3,$4)',
        [card.id, hole, hole <= threes[index] ? 3 : 4, player]);
    }
  }
  return cards();
}

const archive = async (f, tournament = f.tournament) => (await f.as(f.admin,
  'select to_jsonb(public.complete_tournament_archive($1)) as edition', [tournament]))[0].edition;
const results = async (f, edition) => (await f.as(f.admin,
  'select to_jsonb(r) as line from public.legacy_results r where edition_id=$1 order by sort_order', [edition.id])).map(r => r.line);

async function checkReplay(f, edition, rows) {
  assert.deepEqual(await archive(f, edition.source_tournament_id), edition);
  assert.deepEqual(await results(f, edition), rows, 'including source IDs, attribution and timestamps');
}

async function archiveContract(db) {
  const { rows: [contract] } = await db.query(`select v.oid, v.reltype, v.relowner, v.relacl::text, v.reloptions,
    p.oid as rpc, p.proowner, p.proacl::text, pg_get_functiondef(p.oid) as definition
    from pg_catalog.pg_class v, pg_catalog.pg_proc p
    where v.oid='public.competition_archive_lines'::regclass
      and p.oid='public.complete_tournament_archive(uuid)'::regprocedure`);
  return contract;
}

async function upgradeAsTemporaryInstaller(db) {
  await db.exec(`create role fixture_archive_installer nologin; grant postgres to fixture_archive_installer;
    set role fixture_archive_installer;
    alter default privileges in schema private grant all on tables to anon, authenticated, service_role`);
  await db.exec(await readFile(correction, 'utf8'));
  await install(db);
  await db.exec(`alter default privileges in schema private revoke all on tables from anon, authenticated, service_role;
    reset role; drop role fixture_archive_installer`);
  const access = await db.query(`select c.relowner=p.proowner as durable,
    exists (select 1 from unnest(array['anon','authenticated','service_role']) caller
      where has_table_privilege(caller, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')) as exposed
    from pg_catalog.pg_class c, pg_catalog.pg_proc p
    where c.oid='private.texas_archive_legacy_zero_margins'::regclass
      and p.oid='public.complete_tournament_archive(uuid)'::regprocedure`);
  assert.deepEqual(access.rows, [{ durable: true, exposed: false }]);
}

// Change only the source margin in a rollback-only probe. Both scores still
// earn zero, so neither the allocation nor the edition total can catch this.
async function rejectChangedMargin(f, card) {
  await assert.rejects(f.db.transaction(async tx => {
    const changed = await tx.query(`update public.texas_scramble_squads set net_score=net_score+1
      where id=$1 and points=0 returning id`, [card.id]);
    assert.equal(changed.rows.length, 1);
    await tx.exec('set local role authenticated');
    await tx.query("select set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claim.role','authenticated',true)", [f.admin]);
    await tx.query('select public.complete_tournament_archive($1)', [f.tournament]);
    assert.fail('Replay accepted a changed Texas margin');
  }), drift);
}

test('Texas archive describes the net margin independently of the zero-point floor', async t => {
  const f = await field(t);
  const cards = [
    ...await play(f, f.tournament, '2099-03-20T13:00:00Z', [0, 2]),
    ...await play(f, f.tournament, '2099-03-21T13:00:00Z', [3, 5]),
  ];
  assert.deepEqual(cards.map(c => [c.status, c.gross_total, c.playing_handicap, c.par_total, c.net_score, c.points]), [
    ['final', 72, 2, 68, 70, 0], ['final', 70, 2, 68, 68, 0],
    ['final', 69, 2, 68, 67, 1], ['final', 67, 2, 68, 65, 3],
  ]);
  const edition = await archive(f);
  assert.deepEqual([edition.source_tournament_id, edition.expected_points, edition.cardinal_total, edition.silver_total],
    [f.tournament, 4, 1, 3]);
  const rows = await results(f, edition);
  assert.deepEqual(rows.map(r => [r.source_match_id, r.source_segment_id]), cards.map(c => [c.match_id, c.segment_id]));
  assert.deepEqual(rows.map(r => [r.result, r.points_available, r.cardinal_points, r.silver_points]), [
    ['Blue earns 0 points at 2 over net par', 0, 0, 0],
    ['White earns 0 points at net par', 0, 0, 0],
    ['Blue earns 1 point at 1 under net par', 1, 1, 0],
    ['White earns 3 points at 3 under net par', 3, 0, 3],
  ]);
  const published = await f.db.transaction(async tx => {
    await tx.exec('set local role anon');
    return (await tx.query(`select to_jsonb(r) as line from public.legacy_results r
      where edition_id=$1 and points_available=0 order by sort_order`, [edition.id])).rows;
  });
  assert.deepEqual(published.map(r => legacyResultText(r.line)), ['No points awarded', 'No points awarded']);
  await checkReplay(f, edition, rows);
  await install(f.db); // The first installation had an empty archive.
  await rejectChangedMargin(f, cards[0]);
  await rejectChangedMargin(f, cards[1]);
  await checkReplay(f, edition, rows);
});

test('066 and 067 keep an edition generated through 065 exactly replayable without rewriting its results', async t => {
  const f = await field(t, { throughMigration: 65 });
  const cards = await play(f, f.tournament, '2099-03-20T13:00:00Z', [0, 2]);
  const edition = await archive(f);
  const rows = await results(f, edition);
  assert.deepEqual(rows.map(r => r.result), ['Blue earns 0 points at 0 under net par', 'White earns 0 points at 0 under net par']);

  // A finalized card is not a generated archive. This edition is still open at cutover.
  const { rows: [{ id: next }] } = await f.db.query(`insert into public.tournaments(name,slug,edition_year,status,created_by)
    values ('Second trip','second-trip',2100,'open',$1) returning id`, [f.admin]);
  await f.db.query(`insert into public.tournament_memberships(tournament_id,user_id,status,role,team)
    select $2,user_id,status,role,team from public.tournament_memberships where tournament_id=$1 and team is not null
    on conflict (tournament_id,user_id) do update set status=excluded.status,role=excluded.role,team=excluded.team`, [f.tournament, next]);
  await f.db.query(`insert into public.legacy_editions(edition_year,venue,destination,status,published)
    values (2100,'Next venue','Test destination','planned',false)`);
  await play(f, next, '2100-03-20T13:00:00Z', [2, 1]);
  const scores = async () => (await f.db.query(`select
    (select jsonb_agg(q order by q.id) from public.texas_scramble_squads q) as cards,
    (select jsonb_agg(h order by h.id) from public.texas_scramble_hole_scores h) as holes,
    (select jsonb_agg(s order by s.id) from public.match_segments s) as segments,
    (select jsonb_agg(a order by a.event_sequence) from public.match_result_audit a) as audit`)).rows[0];
  const original = await scores();
  assert.ok(original.audit.some(a => a.action === 'finalized'));
  const contract = await archiveContract(f.db);
  assert.deepEqual(contract.reloptions, ['security_invoker=true']);
  await upgradeAsTemporaryInstaller(f.db);
  assert.deepEqual(await archiveContract(f.db), contract);
  await assert.rejects(f.as(f.admin, 'select * from public.competition_archive_lines'), { code: '42501' });
  await assert.rejects(f.as(f.blue, 'select public.complete_tournament_archive($1)', [f.tournament]), /Administrator access required/);
  assert.deepEqual(await results(f, edition), rows);
  await checkReplay(f, edition, rows);
  const current = await archive(f, next);
  const saved = await results(f, current);
  assert.deepEqual(saved.map(r => r.result), ['Blue earns 0 points at net par', 'White earns 0 points at 1 over net par']);
  await install(f.db);
  assert.deepEqual(await archiveContract(f.db), contract);
  await rejectChangedMargin(f, cards[0]);
  await rejectChangedMargin(f, cards[1]);
  await checkReplay(f, edition, rows);
  await checkReplay(f, current, saved);
  assert.deepEqual(await scores(), { ...original, holes: original.holes.map(hole => ({ ...hole, revision: 1 })) });
});

test('reapplying 067 cannot legitimize the old phrase on a post-cutover source', async t => {
  const f = await field(t, { throughMigration: 67 });
  await play(f, f.tournament, '2099-03-20T13:00:00Z', [0, 2]);
  // Model an obsolete publisher in this isolated DB, without disabling an archive
  // guard or editing any generated row. Both sides and all allocations are correct.
  await applyLedger(f.db);
  const erroneous = await archive(f);
  const rows = await results(f, erroneous);
  assert.equal(rows[0].result, 'Blue earns 0 points at 0 under net par');
  await install(f.db);
  await assert.rejects(archive(f), drift);
  assert.deepEqual(await results(f, erroneous), rows);
});

test('a view conflict rolls back the cutover snapshot; a retry preserves dependents', async t => {
  const { db } = await createMixedEntryFixture({ throughMigration: 65 });
  t.after(() => db.close());
  await db.exec(`create temporary view archive_consumer as select result from public.competition_archive_lines;
    alter view public.competition_archive_lines rename column result to incompatible_result`);
  await assert.rejects(install(db), { code: '42P16' }); // Cannot silently rename a view column.
  await db.exec('rollback');
  const guard = await db.query("select to_regclass('private.texas_archive_legacy_zero_margins') as snapshot");
  assert.deepEqual(guard.rows, [{ snapshot: null }]);
  await db.exec('alter view public.competition_archive_lines rename column incompatible_result to result');
  await install(db);
  assert.deepEqual((await db.query('select result from archive_consumer')).rows, []);
});
