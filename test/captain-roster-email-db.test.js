import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { draftFixture } from './fixtures/captain-draft.mjs';

const migration = new URL('../supabase/migrations/065_captain_draft_roster_emails.sql', import.meta.url);
const install = async f => f.db.exec(await readFile(migration, 'utf8'));
async function field(t, { beforeUpgrade = false } = {}) {
  // Isolate 065: a preset-start migration is not a prerequisite for the completion trigger.
  const f = await draftFixture(63);
  t.after(() => f.db.close());
  if (!beforeUpgrade) await install(f);
  return f;
}

// Set the captain memberships explicitly: these tests exercise completion, not the selection UI.
async function start(f, { event = f.tournament, blue = f.golfers[0], white = f.golfers[1], pool = f.golfers.slice(2, 4) } = {}) {
  await f.member(blue, { event, team: 'cardinal' });
  await f.member(white, { event, team: 'silver' });
  return f.as(f.organizer, "select public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating')", [event, blue, white, pool]);
}
const pick = (f, actor, player, version, event = f.tournament) => f.as(actor,
  'select public.pick_captain_draft($1,$2,$3)', [event, player, version]);
const jobs = (f, event = f.tournament) => f.rows(`select notification_type,source_type,source_id,recipient_user_id,
  idempotency_key,subject,body,payload from public.notification_jobs
  where tournament_id=$1 and notification_type='draft_pick' order by idempotency_key`, [event]);
const targeted = (id, idempotency_key, subject, body, payload) => ({ notification_type: 'draft_pick', source_type: 'captain_draft',
  source_id: id, recipient_user_id: id, idempotency_key, subject, body, payload });
const welcome = (event, id, side) => targeted(id, `draft-pick:${event}:${id}`, `You were drafted to Team ${side}`,
  `You were selected for Team ${side} in the Hereford Cup captain draft.\n\nYour captain has seen your swing and picked you anyway. Welcome aboard.`, { side });
const roster = (event, id, side, captain, ...players) => targeted(id, `draft-captain-roster:${event}:${id}`,
  `Captain, here’s your Team ${side} roster`, [
    `Congrats, Captain ${captain}!`, '', `Your Team ${side} roster:`, `- ${captain} (Captain)`, ...players.map(n => `- ${n}`), '',
    'Good luck out there. If anyone asks, that shot into the trees was strategic.', '', 'No reply needed.',
  ].join('\n'), { kind: 'captain_roster', side });
const byKey = (a, b) => a.idempotency_key.localeCompare(b.idempotency_key);

test('only the final pick queues a private full-team summary for each designated captain, alongside the unchanged picks', async t => {
  const f = await field(t);
  const { tournament: event } = f;
  const [blue, white, first, last] = f.golfers;
  // These members are on the final teams but are not draft participants or designated captains.
  await f.member(f.organizer, { role: 'admin', team: 'cardinal' });
  await f.member(f.spectator, { role: 'captain', team: 'silver' });
  await f.member(f.pending, { status: 'pending', team: 'silver' });
  assert.deepEqual(await jobs(f), [], 'signup and team assignment are not picks');
  await start(f);
  await f.read(f.organizer);
  assert.deepEqual(await jobs(f), [], 'starting and refreshing do not enqueue');
  await pick(f, blue, first, 1);
  await assert.rejects(pick(f, white, last, 1), /refresh|changed/i);
  assert.deepEqual(await jobs(f), [welcome(event, first, 'Blue')], 'a partial draft has no captain summaries');
  await pick(f, white, last, 2);
  const expected = [welcome(event, first, 'Blue'), welcome(event, last, 'White'),
    roster(event, blue, 'Blue', 'Golfer 1', 'Golfer 3', 'Organizer'),
    roster(event, white, 'White', 'Golfer 2', 'Golfer 4', 'Roster guest')].sort(byKey);
  assert.deepEqual(await jobs(f), expected);
  assert.equal((await f.read(white)).status, 'complete');
  await assert.rejects(pick(f, white, last, 2), /not open/i);
  assert.deepEqual(await jobs(f), expected, 'a stale final submission or refresh cannot enqueue again');
});

async function secondEdition(f) {
  const [{ id }] = await f.rows(`insert into public.tournaments(name,slug,edition_year,status,created_by)
    values('Second fixture Cup','second-roster-cup',2098,'open',$1) returning id`, [f.admin]);
  await f.member(f.organizer, { event: id, role: 'admin' });
  return id;
}
const summaries = async (f, event = f.tournament) => (await jobs(f, event)).filter(j => j.payload.kind === 'captain_roster');

test('current single-line profile names, not draft snapshots or another edition, determine the roster text', async t => {
  const f = await field(t);
  const [blue, white, first, last, reserve, twin] = f.golfers;
  const other = await secondEdition(f);
  await f.member(first, { event: other });
  await f.member(f.outsider, { event: other, team: 'cardinal' });
  await start(f, { event: other, blue: reserve, white: twin, pool: [first] });
  await f.member(reserve, { team: 'cardinal' });
  await f.member(twin, { team: 'cardinal' });
  await start(f);
  await pick(f, blue, first, 1);
  for (const [id, name] of [[blue, '  Pat\r\nGreen\u2028Jr. '], [white, ' Kit\tJones '], [first, 'Zulu\u0085Guest'],
    [last, '\r\n\t \u2029'], [reserve, 'Alex\vFerry <fixture@example.invalid>'], [twin, `Alex\u2029Ferry ${twin}`]]) {
    await f.db.query('update public.profiles set display_name=$2 where id=$1', [id, name]);
  }
  await pick(f, white, last, 2);
  assert.deepEqual(await summaries(f), [roster(f.tournament, blue, 'Blue', 'Pat Green Jr.', 'Alex Ferry', 'Alex Ferry', 'Zulu Guest'),
    roster(f.tournament, white, 'White', 'Kit Jones', 'Player', 'Roster guest')].sort(byKey));
  assert.deepEqual(await jobs(f, other), []);
});

async function service(f, sql, args = []) {
  return f.db.transaction(async tx => {
    await tx.exec('set local role service_role');
    await tx.query("select set_config('request.jwt.claim.role','service_role',true)");
    return (await tx.query(sql, args)).rows;
  });
}
const expand = f => service(f, 'select public.expand_notification_jobs(1000)');
const snapshot = async f => ({
  jobs: await f.rows('select to_jsonb(j) as row from public.notification_jobs j order by id'),
  deliveries: await f.rows('select to_jsonb(d) as row from public.notification_deliveries d order by id'),
});

test('065 installs directly on populated 063 under a temporary role without exposing an RPC or replaying existing mail', async t => {
  const f = await field(t, { beforeUpgrade: true });
  const [blue, white, first, last] = f.golfers;
  const past = await secondEdition(f);
  await f.member(first, { event: past });
  await f.member(last, { event: past });
  await start(f, { event: past });
  await pick(f, blue, first, 1, past);
  await pick(f, white, last, 2, past);
  await start(f);
  await pick(f, blue, first, 1);
  await expand(f);
  const before = await snapshot(f);
  assert.ok(before.deliveries.some(d => d.row.recipient_user_id === last));
  const oldRoutines = () => f.rows(`select oid,proowner,proacl::text,pg_get_functiondef(oid) from pg_proc
    where pronamespace='public'::regnamespace and proname in ('enqueue_captain_draft_pick_notification','pick_captain_draft',
    'expand_notification_jobs','claim_notification_deliveries','complete_notification_deliveries','save_email_notification_preferences') order by oid`);
  const oldCode = await oldRoutines();
  await f.db.exec(`create role fixture_roster_installer nologin; grant postgres to fixture_roster_installer;
    set role fixture_roster_installer; alter default privileges in schema public grant execute on functions to anon,authenticated,service_role`);
  try { await install(f); } finally {
    await f.db.exec('alter default privileges in schema public revoke execute on functions from anon,authenticated,service_role; reset role');
  }
  assert.deepEqual(await snapshot(f), before, 'no backfill for a complete draft; no update to queued jobs or deliveries');
  const rights = await f.rows(`select p.proowner=old.proowner as native, p.prosecdef as definer, p.proconfig as settings,
    has_function_privilege('anon',p.oid,'execute') as anon, has_function_privilege('authenticated',p.oid,'execute') as member,
    has_function_privilege('service_role',p.oid,'execute') as service from pg_proc p, pg_proc old
    where old.oid='public.enqueue_captain_draft_pick_notification()'::regprocedure
    and p.oid='public.enqueue_captain_draft_roster_notifications()'::regprocedure`);
  assert.deepEqual(rights, [{ native: true, definer: true, settings: ['search_path=pg_catalog, public'], anon: false, member: false, service: false }]);
  await f.db.exec('drop role fixture_roster_installer');
  await assert.rejects(f.as(f.organizer, 'select * from public.notification_jobs'), { code: '42501' });
  await pick(f, white, last, 2);
  assert.equal((await summaries(f)).length, 2, 'the draft open across installation still finishes normally');
  assert.deepEqual(await summaries(f, past), []);
  await expand(f);
  const after = await snapshot(f);
  await install(f);
  assert.deepEqual(await snapshot(f), after, 'reapply retains every existing job and delivery, including the new summaries');
  assert.deepEqual(await oldRoutines(), oldCode, 'the existing pick, consent and processing functions retain bodies, owners and grants');
});

test('closing a partial draft, refreshing it or rewriting an already closed status does not queue a summary', async t => {
  const f = await field(t);
  const [blue, , first] = f.golfers;
  await start(f);
  await pick(f, blue, first, 1);
  const before = await snapshot(f);
  await f.as(f.organizer, 'select public.close_captain_draft($1,2)', [f.tournament]);
  assert.equal((await f.read(blue)).status, 'closed');
  assert.deepEqual(await snapshot(f), before);
  // Even a privileged closed -> complete or complete -> complete update is not a last pick.
  await f.db.query("update public.captain_drafts set status='complete',closed_by=null,closed_at=null where tournament_id=$1", [f.tournament]);
  await f.db.query('update public.captain_drafts set status=status where tournament_id=$1', [f.tournament]);
  assert.deepEqual(await snapshot(f), before);
});

test('a rejected summary rolls back the final membership, draft status and last-pick welcome together', async t => {
  const f = await field(t);
  const [blue, white, first, last] = f.golfers;
  await start(f);
  await pick(f, blue, first, 1);
  const partial = await f.read(white), before = await snapshot(f);
  await f.db.exec(`alter table public.notification_jobs add constraint fixture_hold_white_roster
    check (not payload @> '{"kind":"captain_roster","side":"White"}'::jsonb)`);
  await assert.rejects(pick(f, white, last, 2), { code: '23514', constraint: 'fixture_hold_white_roster' });
  assert.deepEqual(await f.read(white), partial);
  assert.deepEqual(await snapshot(f), before);
  await f.db.exec('alter table public.notification_jobs drop constraint fixture_hold_white_roster');
  await pick(f, white, last, 2);
  assert.equal((await f.read(white)).status, 'complete');
  assert.equal((await jobs(f)).length, 4);
});

test('only designated captains still active on their recorded side qualify; repeating the edge cannot replace an existing job', async t => {
  // The pick RPC guards open drafts. Use completed draft data to exercise the trigger on stale designations.
  const f = await field(t, { beforeUpgrade: true });
  const [blue, white, first] = f.golfers;
  await start(f, { pool: [first] });
  await pick(f, blue, first, 1);
  await f.member(blue, { status: 'pending', team: 'cardinal' });
  await f.member(white, { team: 'cardinal' });
  await install(f);
  const edge = async () => {
    for (const status of ['open', 'complete']) await f.db.query('update public.captain_drafts set status=$2 where tournament_id=$1', [f.tournament, status]);
  };
  await edge();
  assert.deepEqual(await summaries(f), []);
  await f.member(white, { team: 'silver' });
  await edge();
  assert.deepEqual(await summaries(f), [roster(f.tournament, white, 'White', 'Golfer 2', 'Roster guest')]);
  const before = await snapshot(f);
  await f.db.query("update public.profiles set display_name='Changed after completion' where id=$1", [white]);
  await edge();
  assert.deepEqual(await snapshot(f), before, 'a repeated transition does not rewrite, duplicate or replay a summary');
});

test('existing email expansion and claim isolate each edition and honor opt-outs before and after expansion', async t => {
  const f = await field(t);
  const [blue, white, first] = f.golfers;
  const other = await secondEdition(f);
  await f.member(first, { event: other });
  const save = (user, event, enabled) => f.as(user, 'select public.save_email_notification_preferences($1,true,true,true,$2)', [event, enabled]);
  await start(f, { pool: [first] });
  await start(f, { event: other, pool: [first] });
  await save(blue, f.tournament, false);
  // Remove unrelated synthetic signup notices so a bounded claim can inspect the whole fixture batch.
  await f.db.exec("delete from public.notification_jobs where notification_type <> 'draft_pick'");
  await pick(f, blue, first, 1);
  await pick(f, blue, first, 1, other);
  assert.equal((await summaries(f)).length, 2);
  assert.equal((await summaries(f, other)).length, 2);
  await expand(f); await expand(f);
  const deliveries = await f.rows(`select j.tournament_id as event,j.recipient_user_id as target,d.recipient_user_id as recipient,
    d.id,d.channel,d.status from public.notification_deliveries d join public.notification_jobs j on j.id=d.job_id
    where j.payload->>'kind'='captain_roster'`);
  assert.deepEqual(deliveries.map(d => [d.event,d.target,d.recipient,d.channel,d.status]).sort(), [
    [f.tournament,white,white,'email','pending'], [other,blue,blue,'email','pending'], [other,white,white,'email','pending'],
  ].sort());
  await save(white, other, false);  // Cancel the already expanded delivery before handoff.
  await save(white, other, true);   // Neither late nor early opt-outs replay on re-enabling.
  await save(blue, f.tournament, true);
  const claim = () => service(f, 'select * from public.claim_notification_deliveries(20)');
  const claimed = await claim();
  const expectedMail = (event, job) => ({
    delivery_id: deliveries.find(d => d.event === event && d.target === job.recipient_user_id).id,
    recipient_user_id: job.recipient_user_id, subject: job.subject, body: job.body,
  });
  assert.deepEqual(claimed.filter(m => m.subject.startsWith('Captain,')).sort((a,b) => a.subject.localeCompare(b.subject)), [
    expectedMail(other, roster(other, blue, 'Blue', 'Golfer 1', 'Golfer 3')),
    expectedMail(f.tournament, roster(f.tournament, white, 'White', 'Golfer 2', 'Roster guest')),
  ]);
  const suppressed = deliveries.find(d => d.event === other && d.target === white);
  assert.deepEqual(await f.rows('select status,attempt_count from public.notification_deliveries where id=$1', [suppressed.id]),
    [{ status: 'suppressed', attempt_count: 0 }]);
  // DB-only acknowledgement of the local test claims; no sender or mailbox is invoked.
  await service(f, 'select public.complete_notification_deliveries($1)', [JSON.stringify(claimed.map(({ delivery_id }) => ({ delivery_id, status: 'sent' })))]);
  assert.deepEqual(await claim(), []);
});

const overflowBody = (side, name) => `Congrats, Captain ${name}!\n\nYour Team ${side} roster is too long to fit in one email. ` +
  'Sign in and open Cup → Team Rosters for the full list:\nhttps://herefordcup.github.io/portal.html\n\n' +
  'Good luck out there. If anyone asks, that shot into the trees was strategic.\n\nNo reply needed.';

test('a 4000-unit roster stays complete; one extra UTF-16 unit gets a labeled portal link instead of a clipped ending', async t => {
  const f = await field(t);
  const [blue, white, first, last] = f.golfers;
  await f.member(f.spectator, { team: null });
  await start(f);
  // Astral characters are one character to PostgreSQL, two units to Apps Script's String.slice.
  const padded = units => '🏌'.repeat(Math.floor(units / 2)) + 'x'.repeat(units % 2);
  const fit = padded(4000 - roster(f.tournament, blue, 'Blue', 'Golfer 1', '').body.length);
  const over = padded(4001 - roster(f.tournament, white, 'White', 'Golfer 2', '').body.length);
  await f.db.query('update public.profiles set display_name=$2 where id=$1', [first, fit]);
  await f.db.query('update public.profiles set display_name=$2 where id=$1', [last, over]);
  await pick(f, blue, first, 1);
  await pick(f, white, last, 2);
  const mail = await summaries(f);
  const fitBody = mail.find(j => j.recipient_user_id === blue).body, overBody = mail.find(j => j.recipient_user_id === white).body;
  assert.equal(fitBody.length, 4000);
  assert.equal(fitBody, roster(f.tournament, blue, 'Blue', 'Golfer 1', fit).body);
  assert.ok(overBody.length <= 4000, `the worker would truncate a ${overBody.length}-unit body`);
  assert.equal(overBody, overflowBody('White', 'Golfer 2'));
});

test('a large team and an oversized captain name cannot block the last pick or overflow the fallback itself', async t => {
  const f = await field(t);
  const [blue, white, first, last, ...reserves] = f.golfers;
  await start(f);
  for (const [i, id] of reserves.entries()) {
    await f.member(id, { team: 'cardinal' });
    await f.db.query('update public.profiles set display_name=$2 where id=$1', [id, `Reserve ${i} `.padEnd(400, 'x')]);
  }
  const longCaptain = 'Lee ' + '🏌'.repeat(5000);
  await f.db.query('update public.profiles set display_name=$2 where id=$1', [white, longCaptain]);
  await pick(f, blue, first, 1);
  await pick(f, white, last, 2);
  assert.equal((await f.read(white)).status, 'complete');
  const mail = await jobs(f);
  assert.deepEqual(mail.filter(j => !j.payload.kind), [welcome(f.tournament, first, 'Blue'), welcome(f.tournament, last, 'White')].sort(byKey));
  assert.equal(mail.find(j => j.recipient_user_id === blue).body, overflowBody('Blue', 'Golfer 1'));
  const shortName = Array.from(longCaptain).slice(0, 80).join('') + '…';
  const whiteBody = mail.find(j => j.recipient_user_id === white).body;
  assert.equal(whiteBody.slice(0, 4000), overflowBody('White', shortName));
  assert.equal(whiteBody.length, whiteBody.slice(0, 4000).length);
});
