import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { draftFixture } from './fixtures/captain-draft.mjs';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';

async function fixture(t, through = 64) {
  const f = await draftFixture(through);
  t.after(() => f.db.close());
  return f;
}

const selection = (f, overrides = {}) => ({
  event: f.tournament, blue: f.golfers[0], white: f.golfers[1], pool: f.golfers.slice(2, 4),
  first: 'cardinal', order: 'alternating', ...overrides,
});
const actor = f => f.organizer ?? f.admin;
const args = p => [p.event, p.blue, p.white, p.pool, p.first, p.order];
const named = `target_tournament_id => $1, blue_captain_id => $2, white_captain_id => $3,
  pool_ids => $4, first_side => $5, pick_order => $6`;
async function start(f, p, teams, who = actor(f)) {
  // undefined binds SQL NULL; null binds JSON null. Neither omits the seventh argument.
  return (await f.as(who, `select public.start_captain_draft(${named}, expected_teams => $7::jsonb) as draft`,
    [...args(p), JSON.stringify(teams) ?? null]))[0].draft;
}
const legacyStart = (f, p) => f.as(actor(f), `select public.start_captain_draft(${named})`, args(p));
const read = async (f, p) => (await f.as(actor(f), 'select public.get_captain_draft($1) as draft', [p.event]))[0].draft;
async function observed(f, p) {
  const ids = new Set([p.blue, p.white, ...p.pool]);
  return Object.fromEntries((await read(f, p)).roster.filter(m => ids.has(m.id)).map(m => [m.id, m.team]));
}
const rows = async (f, sql, params = []) => (await f.db.query(sql, params)).rows;
const memberships = f => rows(f, 'select m.*, m.xmin::text as row_version from public.tournament_memberships m order by tournament_id,user_id');
async function state(f) {
  return {
    memberships: await memberships(f),
    profileRoles: await rows(f, 'select id,role from public.profiles order by id'),
    drafts: await rows(f, 'select * from public.captain_drafts order by tournament_id'),
    entries: await rows(f, 'select * from public.captain_draft_entries order by tournament_id,user_id'),
    jobs: await rows(f, 'select * from public.notification_jobs order by id'),
  };
}

test('explicit Start requires the exact observed object, including both captains and every null team', async t => {
  const f = await fixture(t), p = selection(f);
  const before = await state(f), teams = await observed(f, p);
  assert.deepEqual(teams, { [p.blue]: null, [p.white]: null, [p.pool[0]]: null, [p.pool[1]]: null });
  const omitted = id => Object.fromEntries(Object.entries(teams).filter(([key]) => key !== id));
  for (const invalid of [undefined, null, [], 'cardinal', {}, omitted(p.blue), omitted(p.white), omitted(p.pool[1]),
    { ...teams, [f.spectator]: 'silver' }, { ...omitted(p.pool[0]), [f.spectator]: null },
    ...['silver', 'Blue', 'null', 0, false, {}, []].map(team => ({ ...teams, [p.pool[0]]: team }))]) {
    await assert.rejects(start(f, p, invalid), /snapshot|refresh/i);
  }
  assert.deepEqual(await state(f), before, 'reads and refused confirmations must not touch the roster, draft, or outbox');
  assert.equal((await start(f, p, teams)).status, 'open');
});

test('preflight requires distinct active members of this edition, a valid setup, and its organizer', async t => {
  const f = await fixture(t), p = selection(f), teams = await observed(f, p);
  const before = await state(f);
  for (const who of [p.blue, f.spectator, f.pending, f.outsider]) {
    await assert.rejects(start(f, p, teams, who), /administrator/i);
  }
  for (const override of [{ blue: null }, { white: p.blue }, { pool: null }, { pool: [] }, { pool: [null] },
    { pool: [p.white] }, { pool: [p.pool[0], p.pool[0]] }, { pool: [[p.pool[0], p.pool[1]]] },
    { first: null }, { order: 'unknown' }]) {
    await assert.rejects(start(f, { ...p, ...override }, teams), /active|captains|pool|order|side|distinct/i);
  }
  for (const id of [f.pending, f.outsider]) {
    const other = { ...p, pool: [id] };
    await assert.rejects(start(f, other, { [p.blue]: null, [p.white]: null, [id]: null }), /active|member/i);
  }
  for (const status of ['complete', 'archived']) {
    await f.db.query('update public.tournaments set status=$2 where id=$1', [p.event, status]);
    await assert.rejects(start(f, p, teams), /current|unarchived/i);
  }
  assert.deepEqual(await state(f), before);
});

// A preserved xmin catches even an UPDATE that assigned the same team and timestamp.
function assertOnlyTeamWrites(before, after, event, teams) {
  assert.deepEqual(after, before.map((m, i) => {
    if (m.tournament_id !== event || !Object.hasOwn(teams, m.user_id) || m.team === teams[m.user_id]) return m;
    assert.notEqual(after[i].row_version, m.row_version);
    return { ...m, team: teams[m.user_id], updated_at: after[i].updated_at, row_version: after[i].row_version };
  }));
}
const pick = async (f, p, who, id, version) => (await f.as(who,
  'select public.pick_captain_draft($1,$2,$3) as draft', [p.event, id, version]))[0].draft;
const pickJobs = f => rows(f, `select recipient_user_id, payload->>'side' as side from public.notification_jobs
  where tournament_id=$1 and notification_type='draft_pick' order by side`, [f.tournament]);
async function otherEdition(f) {
  const id = randomUUID();
  await f.db.query(`insert into public.tournaments(id,name,slug,edition_year,status,created_by)
    values($1,'Other fixture','other-preset-edition',2098,'open',$2)`, [id, f.admin]);
  return id;
}

test('four preset golfers: opposite captains switch once; only actual cross-side picks assign the pool or queue a pick', async t => {
  const f = await fixture(t), p = selection(f), ids = [p.blue, p.white, ...p.pool];
  const other = await otherEdition(f);
  const presets = ['silver', 'cardinal', 'silver', 'cardinal'];
  for (const [i, id] of ids.entries()) {
    await f.member(id, { team: presets[i], role: i === 2 ? 'captain' : 'player' });
    await f.member(id, { team: 'silver', event: other });
  }
  await f.member(f.organizer, { role: 'player', event: other });
  await f.member(f.outsider, { team: 'cardinal', event: other });
  // Observe the actual writer, not just the lock state after it delegates to 043.
  await f.db.exec(`create schema fixture_receipts;
    create table fixture_receipts.team_writes(id uuid, was text, became text, edition_locked boolean);
    create function fixture_receipts.observe_team() returns trigger language plpgsql as $$
    begin
      insert into fixture_receipts.team_writes values (old.user_id, old.team, new.team,
        exists (select from pg_locks where pid=pg_backend_pid() and granted and locktype='advisory' and mode='ExclusiveLock'
          and objsubid=1 and ((classid::bigint << 32) | objid::bigint)=hashtextextended(old.tournament_id::text,0))
        and exists (select from pg_locks where pid=pg_backend_pid() and granted and mode='RowShareLock' and relation='public.tournaments'::regclass));
      return new;
    end; $$;
    create trigger fixture_team_write before update of team on public.tournament_memberships
      for each row execute function fixture_receipts.observe_team()`);
  const before = await state(f), teams = await observed(f, p);
  assert.deepEqual(ids.map(id => teams[id]), presets);
  await assert.rejects(start(f, { ...p, event: other }, Object.fromEntries(ids.map(id => [id, 'silver']))), /administrator/i);
  await assert.rejects(start(f, { ...p, pool: [f.outsider] },
    { [p.blue]: teams[p.blue], [p.white]: teams[p.white], [f.outsider]: 'cardinal' }), /active|member/i);
  assert.deepEqual(await state(f), before);

  const opened = await start(f, p, teams);
  assert.deepEqual([opened.status, opened.version, opened.next_side, opened.roster_conflict], ['open', 1, 'cardinal', false]);
  assert.deepEqual(Object.fromEntries(opened.entries.map(e => [e.id, [e.is_captain, e.side, e.pick_no]])), {
    [p.blue]: [true, 'cardinal', null], [p.white]: [true, 'silver', null],
    [p.pool[0]]: [false, null, null], [p.pool[1]]: [false, null, null],
  });
  const justStarted = await state(f);
  const writes = await rows(f, 'select * from fixture_receipts.team_writes');
  assert.equal(writes.length, 4, 'one direct transition per preset; no intermediate captain reset');
  assert.deepEqual(Object.fromEntries(writes.map(r => [r.id, [r.was, r.became, r.edition_locked]])), {
    [p.blue]: ['silver', 'cardinal', true], [p.white]: ['cardinal', 'silver', true],
    [p.pool[0]]: ['silver', null, true], [p.pool[1]]: ['cardinal', null, true],
  });
  assertOnlyTeamWrites(before.memberships, justStarted.memberships, p.event,
    { [p.blue]: 'cardinal', [p.white]: 'silver', [p.pool[0]]: null, [p.pool[1]]: null });
  assert.deepEqual(justStarted.profileRoles, before.profileRoles);
  assert.deepEqual(justStarted.jobs, before.jobs);
  await assert.rejects(start(f, p, await observed(f, p)), /already exists/i);
  assert.deepEqual(await state(f), justStarted);

  const first = await pick(f, p, p.blue, p.pool[0], opened.version);
  assert.deepEqual([first.status, first.version, first.next_side], ['open', 2, 'silver']);
  const afterPick = await memberships(f);
  assertOnlyTeamWrites(justStarted.memberships, afterPick, p.event, { [p.pool[0]]: 'cardinal' });
  assert.deepEqual(await pickJobs(f), [{ recipient_user_id: p.pool[0], side: 'Blue' }]);
  const last = await pick(f, p, p.white, p.pool[1], first.version);
  assert.deepEqual([last.status, last.version, last.next_side], ['complete', 3, null]);
  const done = await state(f);
  assertOnlyTeamWrites(afterPick, done.memberships, p.event, { [p.pool[1]]: 'silver' });
  assert.deepEqual(done.entries.filter(e => !e.is_captain).sort((a, b) => a.pick_no - b.pick_no)
    .map(e => [e.user_id, e.side, e.pick_no, e.picked_by]),
  [[p.pool[0], 'cardinal', 1, p.blue], [p.pool[1], 'silver', 2, p.white]]);
  assert.deepEqual(await pickJobs(f), [{ recipient_user_id: p.pool[0], side: 'Blue' }, { recipient_user_id: p.pool[1], side: 'White' }]);
  await assert.rejects(start(f, p, await observed(f, p)), /already exists/i);
  assert.deepEqual(await state(f), done);
});

test('stale and six-argument Starts refuse new presets; a late failure rolls back and the exact reviewed request can retry', async t => {
  const f = await fixture(t), p = selection(f);
  const setTeam = (id, team) => f.as(f.organizer, 'select public.set_tournament_member_team($1,$2,$3)', [p.event, id, team]);
  await setTeam(p.blue, 'cardinal'); await setTeam(p.white, 'silver');
  const original = await observed(f, p);
  // Each change on its own must be refused by both the stale reviewer and the old strict client.
  for (const [id, team] of [[p.pool[0], 'silver'], [p.white, 'cardinal']]) {
    await setTeam(id, team);
    const changed = await state(f);
    await assert.rejects(start(f, p, original), /snapshot|refresh/i);
    await assert.rejects(legacyStart(f, p), /unassigned|compatible/i);
    assert.deepEqual(await state(f), changed);
    await setTeam(id, original[id]);
  }
  await setTeam(p.white, 'cardinal'); await setTeam(p.pool[1], 'silver');
  const reviewed = await observed(f, p);
  await f.member(p.pool[1], { team: 'silver', status: 'pending' });
  const pending = await state(f);
  await assert.rejects(start(f, p, reviewed), /active|member/i);
  assert.deepEqual(await state(f), pending);
  await f.member(p.pool[1], { team: 'silver' });

  // A local storage constraint fails on 043's entries insert, after the team
  // normalization and draft insert. No repair or second request is automatic.
  const before = await state(f);
  await f.db.exec('alter table public.captain_draft_entries add constraint fixture_declined_entry check (is_captain)');
  await assert.rejects(start(f, p, reviewed), /fixture_declined_entry/);
  assert.deepEqual(await state(f), before);
  await f.db.exec('alter table public.captain_draft_entries drop constraint fixture_declined_entry');
  assert.equal((await start(f, p, reviewed)).status, 'open');
  const after = await state(f);
  assertOnlyTeamWrites(before.memberships, after.memberships, p.event,
    { [p.blue]: 'cardinal', [p.white]: 'silver', [p.pool[0]]: null, [p.pool[1]]: null });
  assert.deepEqual(after.jobs, before.jobs);
});

// Snapshot the native lineup and score rows, including identities and full timestamp precision.
async function contents(f, tables) {
  const saved = {};
  for (const table of tables) {
    saved[table] = (await rows(f, `select to_jsonb(r) as data from public.${table} r order by to_jsonb(r)`)).map(r => r.data);
  }
  return saved;
}
const matchTables = ['matches', 'match_players', 'match_segments', 'match_segment_players'];
async function scoredCard(f, kind) {
  if (kind === 'individual match') {
    const { id } = await f.plan();
    await f.saveScores(f.blue, await f.openRound(f.blue, id), [{ hole_number: 1, gross_score: 4 }]);
    return [...matchTables, 'rounds', 'scores'];
  }
  if (kind === 'Texas squad') {
    const [{ id }] = await f.as(f.admin, 'select public.save_texas_scramble_plan($1,$2) as id', [
      JSON.stringify({ tournament_id: f.tournament, name: 'Existing squad', session_label: 'Morning', starts_at: '2099-03-20T13:00:00Z',
        course_id: f.tee.course_id, tee_id: f.tee.id, start_hole: 1, end_hole: 18, required_tee_shots: 2 }),
      JSON.stringify([{ label: 'Blue pair', side: 'cardinal', squad_number: 1, player_ids: [f.blue, f.bluePartner] }]),
    ]);
    const [squad] = await rows(f, 'select id from public.texas_scramble_squads where session_id=$1', [id]);
    await f.as(f.blue, 'select public.submit_texas_scramble_hole($1,1,4,$2)', [squad.id, f.bluePartner]);
    return [...matchTables, 'texas_scramble_sessions', 'texas_scramble_squads', 'texas_scramble_squad_players', 'texas_scramble_hole_scores'];
  }
  const id = randomUUID();
  await f.as(f.admin, `select public.save_pair_scramble_match($1,$2,0,'Existing pairs',$3,$4,$5,$6,'split',true)`,
    [f.tournament, id, f.tee.course_id, f.tee.id, [f.blue, f.bluePartner], [f.white, f.whitePartner]]);
  await f.as(f.blue, "select public.submit_pair_scramble_gross($1,$2,1,'cardinal',1,4)", [f.tournament, id]);
  return ['pair_scramble_matches', 'pair_scramble_nines', 'pair_scramble_scores'];
}

for (const kind of ['individual match', 'Texas squad', 'paired scramble']) {
  test(`a saved ${kind} keeps its lineup and score; only incompatible draft participants block Start`, async t => {
    const f = await createMixedEntryFixture({ throughMigration: 64 }); t.after(() => f.db.close());
    const tables = await scoredCard(f, kind);
    await f.as(f.admin, "select public.set_tournament_member_team($1,$2,'silver')", [f.tournament, f.admin]);
    const saved = await contents(f, tables), before = await state(f);
    assert.equal(saved[tables.at(-1)].length, 1, 'a real posted hole, not just an empty card');
    const p = { event: f.tournament, blue: f.blue, white: f.white, pool: [f.admin], first: 'silver', order: 'snake' };
    for (const conflict of [{ ...p, pool: [f.bluePartner] }, { ...p, blue: f.white, white: f.blue }]) {
      await assert.rejects(start(f, conflict, await observed(f, conflict)), /lineup|scorecard/i);
    }
    assert.deepEqual(await state(f), before);
    assert.deepEqual(await contents(f, tables), saved);
    assert.equal((await start(f, p, await observed(f, p))).status, 'open'); // Compatible captain(s), unrelated pool member.
    assert.deepEqual(await contents(f, tables), saved);
    if (kind === 'individual match') {
      const event = await otherEdition(f);
      const other = { ...p, event, blue: f.white, white: f.blue, pool: [f.bluePartner] };
      for (const id of [other.blue, other.white, ...other.pool]) {
        await f.db.query(`update public.tournament_memberships set status='active',team='silver' where tournament_id=$1 and user_id=$2`, [event, id]);
      }
      assert.equal((await start(f, other, await observed(f, other))).status, 'open', 'same people, different edition');
      assert.deepEqual(await contents(f, tables), saved);
    }
  });
}

test('populated 063 upgrade and replay keep all public data and the strict RPC; only authenticated gets the explicit overload', async t => {
  const f = await fixture(t, 63), p = selection(f);
  await legacyStart(f, p);
  await pick(f, p, p.blue, p.pool[0], 1);
  await f.as(f.organizer, 'select public.close_captain_draft($1,2)', [p.event]);
  const oldDraft = await read(f, p);
  assert.equal(oldDraft.status, 'closed');
  const other = { ...p, event: await otherEdition(f) };
  await f.member(f.organizer, { role: 'admin', event: other.event });
  for (const id of [p.blue, p.white, ...p.pool]) await f.member(id, { team: 'silver', event: other.event });
  const future = await read(f, other), teams = await observed(f, other);
  assert.equal(future.status, 'not_started');
  const catalog = () => rows(f, `select p.oid,p.proargnames,p.pronargdefaults,pg_get_userbyid(p.proowner) as owner,
    p.proacl::text,pg_get_functiondef(p.oid) as definition,p.prosecdef,
    has_function_privilege('anon',p.oid,'execute') as anon,has_function_privilege('authenticated',p.oid,'execute') as member,
    has_function_privilege('service_role',p.oid,'execute') as service
    from pg_proc p where p.pronamespace='public'::regnamespace and p.proname='start_captain_draft' order by p.pronargs`);
  const original = await catalog(); assert.equal(original.length, 1);
  const tables = (await rows(f, "select quote_ident(tablename) as name from pg_tables where schemaname='public' order by tablename")).map(r => r.name);
  const before = await contents(f, tables);
  assert.ok(before.legacy_editions.length > 0);
  // A later sanctioned installer can publish objects for the original owner, but
  // has its own identity and broad platform defaults for newly created functions.
  await f.db.exec(`create role fixture_draft_release;
    do $$ begin execute format('grant %I to fixture_draft_release', current_user); end $$;
    grant create on schema public to fixture_draft_release;
    alter default privileges for role fixture_draft_release in schema public grant execute on functions to anon,authenticated,service_role`);
  const sql = await readFile(new URL('../supabase/migrations/064_captain_draft_preset_teams.sql', import.meta.url), 'utf8');
  const apply = () => f.db.exec(`set role fixture_draft_release;\n${sql}\nreset role;`);
  await apply();
  const installed = await catalog();
  assert.equal(installed.length, 2);
  const [strict, explicit] = installed;
  assert.deepEqual(strict, original[0], 'do not change the body, OID, owner or grants of 043');
  assert.deepEqual(explicit.proargnames, [...strict.proargnames, 'expected_teams']);
  assert.deepEqual([explicit.owner, explicit.pronargdefaults, explicit.prosecdef, explicit.anon, explicit.member, explicit.service],
    [strict.owner, 0, true, false, true, false]);
  assert.deepEqual(await read(f, p), oldDraft);
  assert.deepEqual(await read(f, other), future);
  await assert.rejects(start(f, p, await observed(f, p)), /already exists/i);
  assert.deepEqual(await contents(f, tables), before, 'migration and read-only views leave every saved row alone');
  await assert.rejects(legacyStart(f, other), /unassigned|compatible/i);
  assert.equal((await start(f, other, teams)).status, 'open');
  await pick(f, other, p.blue, p.pool[0], 1);
  const afterPick = await contents(f, tables), nextTurn = await read(f, other);
  await apply();
  assert.deepEqual(await catalog(), installed);
  assert.deepEqual(await read(f, other), nextTurn);
  assert.deepEqual(await contents(f, tables), afterPick, 'replay cannot alter old picks, presets, or queued notices');
});

test('published scores still fence off a preset Start even if the tournament status is later reopened', async t => {
  const f = await createMixedEntryFixture({ throughMigration: 64 }); t.after(() => f.db.close());
  await f.as(f.admin, "update public.tournaments set status='live',starts_on='2099-03-20',ends_on='2099-03-21' where id=$1", [f.tournament]);
  await f.as(f.admin, "insert into public.legacy_editions(edition_year,venue,destination,status,published) values(2099,'Fixture links','Fixture town','planned',false)");
  const { id } = await f.plan({ backMode: 'individual_scores', outcomeFormat: 'singles' });
  const holes = Array.from({ length: 18 }, (_, i) => ({ hole_number: i + 1, gross_score: 4 }));
  for (const golfer of [f.blue, f.white]) await f.saveScores(golfer, await f.openRound(golfer, id), holes);
  assert.equal((await f.complete(f.white, id)).finalized, true);
  const [{ edition }] = await f.as(f.admin, 'select to_jsonb(public.complete_tournament_archive($1)) as edition', [f.tournament]);
  assert.equal(edition.published, true);
  await f.as(f.admin, "update public.tournaments set status='open' where id=$1", [f.tournament]);
  const p = { event: f.tournament, blue: f.white, white: f.blue, pool: [f.bluePartner], first: 'cardinal', order: 'alternating' };
  const tables = [...matchTables, 'rounds', 'scores', 'legacy_editions', 'legacy_results'];
  const history = await contents(f, tables), before = await state(f);
  assert.equal((await read(f, p)).writable, false);
  await assert.rejects(start(f, p, await observed(f, p)), /unarchived/i);
  assert.deepEqual(await state(f), before);
  assert.deepEqual(await contents(f, tables), history);
});
