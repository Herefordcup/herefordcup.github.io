import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fixture from '../scripts/e2e/competition-fixture.mjs';

// Contract for the acceptance reader, not a stand-in for a hosted delivery.
function evidence() {
  const tournamentId = randomUUID();
  const actors = ['Fixture Organizer', 'Captain One', 'Captain Two', 'Player Three', 'Player Four'].map(name => ({ id: randomUUID(), name }));
  const players = actors.slice(1), [blue, white, optedOut, optedIn] = players;
  const rows = [[optedOut, 'Blue'], [optedIn, 'White'], [blue, 'Blue', optedOut], [white, 'White', optedIn]].map(([who, side, teammate]) => {
    const job = { id: randomUUID(), tournament_id: tournamentId, notification_type: 'draft_pick', source_type: 'captain_draft',
      source_id: who.id, recipient_user_id: who.id, status: 'expanded', deliveries: [],
      idempotency_key: `${teammate ? 'draft-captain-roster' : 'draft-pick'}:${tournamentId}:${who.id}`,
      payload: teammate ? { kind: 'captain_roster', side } : { side },
      subject: teammate ? `Captain, here’s your Team ${side} roster` : `You were drafted to Team ${side}`,
      body: teammate ? `Team ${side}:\n${who.name} (Captain)\n${teammate.name}\n\nGood luck out there, Captain!` :
        `You were selected for Team ${side} in the Hereford Cup captain draft.\n\nYour captain has seen your swing and picked you anyway. Welcome aboard.` };
    if (who !== optedOut) job.deliveries.push({ job_id: job.id, recipient_user_id: who.id, channel: 'email', status: 'pending',
      attempt_count: 0, claimed_at: null, sent_at: null });
    return job;
  });
  return { scope: { tournamentId, actors, players }, rows };
}

const queued = rows => rows.map(job => ({ ...job, status: 'queued', deliveries: [] }));
function ownedSignup({ tournamentId, actors: [member] }) {
  return { id: randomUUID(), tournament_id: tournamentId, notification_type: 'new_member', source_type: 'membership',
    source_id: member.id, recipient_user_id: null, idempotency_key: `member-approval:${tournamentId}:${member.id}`,
    payload: { member_user_id: member.id, member_name: member.name }, status: 'expanded', deliveries: [] };
}

function rejectsBothReads(rows, scope, reason) {
  for (const [status, snapshot] of [['queued', queued(rows)], ['expanded', rows]]) {
    assert.throws(() => fixture.checkDraftEmailQueue(snapshot, scope, status), /^Error: Competition fixture:/, `${status}: ${reason}`);
  }
}

test('four targeted jobs leave one unclaimed email for each captain and the opted-in pick, none for the opted-out pick', () => {
  const { scope, rows } = evidence();
  assert.equal(typeof fixture.checkDraftEmailQueue, 'function', 'the hosted queue needs an independent evidence check');
  fixture.checkDraftEmailQueue(rows.reverse(), scope, 'expanded');
});

for (const [label, change] of [
  ['two email rows for one pick', (_off, on) => on.deliveries.push({ ...on.deliveries[0] })],
  ['an email on the opted-out job', (off, on) => off.deliveries.push({ ...on.deliveries[0], job_id: off.id, recipient_user_id: off.source_id })],
  ['the wrong recipient on the right job', (off, on) => { on.deliveries[0].recipient_user_id = off.source_id; }],
  ['the right recipient on the wrong job', (off, on) => { on.deliveries[0].job_id = off.id; }],
  ['an SMS row instead of an email', (_off, on) => { on.deliveries[0].channel = 'sms'; }],
  ['an extra SMS row alongside the expected email', (_off, on) => on.deliveries.push({ ...on.deliveries[0], channel: 'sms' })],
  ['no email for the opted-in player', (_off, on) => { on.deliveries = []; }],
  ['no deliveries at all', (...jobs) => { for (const job of jobs) job.deliveries = []; }],
  ['a claimed delivery', (_off, on) => { on.deliveries[0].status = 'processing'; on.deliveries[0].attempt_count++; }],
  ['duplicate job IDs', (off, on) => { off.id = on.id; }],
  ['two logical jobs for the same pick', (off, on) => { off.source_id = off.recipient_user_id = on.source_id; }],
  ['a job in another tournament', off => { off.tournament_id = randomUUID(); }],
]) {
  test(`draft email evidence rejects ${label}`, () => {
    const { scope, rows } = evidence();
    change(...rows);
    assert.throws(() => fixture.checkDraftEmailQueue(rows, scope, 'expanded'), /^Error: Competition fixture:/);
  });
}

test('each eligible recipient requires exactly one matching, never-claimed and never-sent email row', () => {
  const { scope, rows } = evidence();
  for (const job of rows.slice(1)) {
    const [delivery] = job.deliveries;
    for (const [reason, deliveries] of [
      ['absent', []], ['extra', [delivery, delivery]], ['SMS', [{ ...delivery, channel: 'sms' }]],
      ['wrong job', [{ ...delivery, job_id: rows[0].id }]], ['wrong recipient', [{ ...delivery, recipient_user_id: rows[0].source_id }]],
      ['processing', [{ ...delivery, status: 'processing' }]], ['attempted', [{ ...delivery, attempt_count: 1 }]],
      ['claimed', [{ ...delivery, claimed_at: '2027-01-01T00:00:00Z' }]], ['sent', [{ ...delivery, sent_at: '2027-01-01T00:00:00Z' }]],
    ]) assert.throws(() => fixture.checkDraftEmailQueue(rows.map(j => j === job ? { ...j, deliveries } : j), scope, 'expanded'),
      /^Error: Competition fixture:/, reason);
  }
});

test('empty or missing job evidence cannot pass as a successful opt-out', () => {
  const { scope } = evidence();
  for (const empty of [[], null]) assert.throws(() => fixture.checkDraftEmailQueue(empty, scope, 'expanded'), /^Error: Competition fixture:/);
});

test('both reads distinguish player picks and captain rosters by owned recipient, kind, public side, key and subject', () => {
  const { scope, rows } = evidence();
  for (const [index, otherIndex] of [[0, 1], [1, 0], [2, 3], [3, 2]]) {
    const job = rows[index], other = rows[otherIndex];
    for (const [reason, wrong] of [
      ['different recipient', { recipient_user_id: other.source_id }], ['different source', { source_id: other.source_id }],
      ['wrong category', { notification_type: 'captain_roster' }], ['wrong source type', { source_type: 'membership' }],
      ['other side', { payload: { ...job.payload, side: other.payload.side } }],
      ['wrong kind', { payload: index < 2 ? { ...job.payload, kind: null } : { side: job.payload.side } }],
      ['other subject', { subject: other.subject }], ['other key', { idempotency_key: other.idempotency_key }],
      ['other edition key', { idempotency_key: job.idempotency_key.replace(scope.tournamentId, randomUUID()) }],
    ]) rejectsBothReads(rows.map(row => row === job ? { ...row, ...wrong } : row), scope, reason);
  }
  rejectsBothReads(rows.slice(0, 2), scope, 'only player picks');
  rejectsBothReads([...rows, { ...rows[2], id: randomUUID() }], scope, 'extra captain job');
  for (const [pick, roster] of [[rows[0], rows[2]], [rows[1], rows[3]]]) {
    rejectsBothReads(rows.map(j => j === pick ? { ...j, body: roster.body } : j), scope, 'roster substituted for the player welcome');
  }
});

test('each captain body must contain their own final roster, no opposing golfer or organizer, and a closing', () => {
  const { scope, rows } = evidence();
  const [blue, white, off, on] = scope.players;
  for (const [roster, captain, pick, otherCaptain, otherPick] of [[rows[2], blue, off, white, on], [rows[3], white, on, blue, off]]) {
    for (const [reason, body] of [
      ['missing captain', roster.body.replace(captain.name, '')], ['missing teammate', roster.body.replace(pick.name, '')],
      ['captain only in closing', `${roster.body.replace(captain.name, '')} ${captain.name}!`],
      ['opposing captain', roster.body.replace(pick.name, `${pick.name}\n${otherCaptain.name}`)],
      ['opposing player in closing', `${roster.body} ${otherPick.name.toLowerCase()}`], ['organizer listed', `${roster.body}\n${scope.actors[0].name}`],
      ['missing closing', roster.body.split('\n\n')[0]], ['missing body', null],
    ]) rejectsBothReads(rows.map(j => j === roster ? { ...j, body } : j), scope, reason);
  }
});

test('before expansion only the two untouched picks, two captain rosters and owned signup jobs are eligible', () => {
  const { scope, rows } = evidence();
  const before = queued(rows), signup = { ...ownedSignup(scope), status: 'queued' };
  fixture.checkDraftEmailQueue([...before, signup], scope, 'queued');
  for (const unexpected of [{ ...signup, notification_type: 'reminder' }, { ...signup, source_id: randomUUID() },
    { ...signup, payload: { member_user_id: randomUUID() } }, { ...signup, idempotency_key: rows[0].idempotency_key },
    { ...signup, deliveries: [{}] }, { ...signup, recipient_user_id: scope.players[3].id }]) {
    assert.throws(() => fixture.checkDraftEmailQueue([...before, unexpected], scope, 'queued'), /^Error: Competition fixture:/);
  }
});

test('competition browsers cannot invoke an Edge worker even on the loopback API', () => {
  const api = 'http://127.0.0.1:54321', web = 'http://127.0.0.1:4173';
  const request = { url: () => `${api}/functions/v1/process-notifications`, method: () => 'POST', resourceType: () => 'fetch', headers: () => ({}) };
  assert.equal(fixture.allowCompetitionBrowserRequest(request, web, api), false);
});

test('only the standalone original lane can expand; unverified local or foreign queued jobs block the write', async () => {
  const { scope, rows } = evidence();
  const { actors, players } = scope;
  const owned = { tournamentId: scope.tournamentId, archiveLane: true, actors };
  rows.push(ownedSignup(scope));
  const before = queued(rows);
  let badLocal = true, foreign = true, writes = 0, scopedReads = 0, globalReads = 0;
  async function rest(table, query, options) {
    if (options) {
      assert.equal(table, 'rpc/expand_notification_jobs');
      assert.deepEqual(options, { method: 'POST', body: { target_limit: 5 } }, 'bound the only write to four verified draft jobs plus the owned signup');
      ++writes; return null;
    }
    assert.equal(table, 'notification_jobs');
    if (query.id) {
      assert.deepEqual(query, { status: 'eq.queued', id: `not.in.(${before.map(r => r.id).join(',')})`, select: 'id', limit: '1' });
      ++globalReads;
      return foreign ? [{ id: randomUUID() }] : [];
    }
    assert.deepEqual(Object.keys(query).sort(), ['select', 'tournament_id'], 'read all jobs for the edition, not just known recipients or types');
    assert.equal(query.tournament_id, `eq.${scope.tournamentId}`);
    for (const field of ['idempotency_key', 'subject', 'body', 'payload']) assert.ok(query.select.split(',').includes(field), `read ${field}`);
    assert.ok(query.select.includes('deliveries:notification_deliveries(job_id,recipient_user_id,channel,status,attempt_count,claimed_at,sent_at)'));
    ++scopedReads;
    if (badLocal) return before.map(j => j === before[2] ? { ...j, source_id: actors[0].id } : j);
    return writes ? rows : before;
  }
  assert.equal(typeof fixture.draftEmailProbe, 'function', 'the fixture must isolate its one queue expansion');
  for (const settings of [{ archiveLane: false }, { weekendLane: true }, { rulesLane: true }, { matchupsLane: true }]) {
    assert.equal(fixture.draftEmailProbe(rest, { ...owned, ...settings }, players), undefined);
  }
  const verify = fixture.draftEmailProbe(rest, owned, players);
  await assert.rejects(verify(), /^Error: Competition fixture:/);
  assert.equal(writes, 0); assert.equal(globalReads, 0, 'verify the scoped jobs before admitting any to the global allowlist');
  badLocal = false;
  await assert.rejects(verify(), /unrelated queued/);
  assert.equal(writes, 0);
  foreign = false;
  await verify();
  assert.equal(writes, 1);
  assert.equal(globalReads, 2);
  assert.equal(scopedReads, 4, 'a successful expansion must read the persisted rows again');
});

// Exercise the hosted click/readback helper itself. Every browser request is fulfilled
// in memory or aborted; this small form is not the product or a GoTrue/PostgREST test.
test('the preference step clicks More and Save and rejects an echoed success that did not persist', async t => {
  const { saveDraftPickEmails } = await import('../e2e/helpers/competition-journey.mjs');
  assert.equal(typeof saveDraftPickEmails, 'function', 'the real journey needs a member preference step');
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch({ channel: 'chrome', args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  await page.context().setOffline(true);
  const web = 'http://127.0.0.1:4173', api = 'http://127.0.0.1:54321', id = randomUUID();
  const save = `${api}/rest/v1/rpc/save_email_notification_preferences`;
  let persisted = true, persist = true, posts = 0, reads = 0;
  await page.exposeFunction('memberRead', (rpc, args) => {
    assert.ok(rpc === 'get_notification_preferences' && args.target_tournament_id === id);
    ++reads; return { data: { draft_pick_email_enabled: persisted } };
  });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.href === `${web}/portal.html`) return route.fulfill({ contentType: 'text/html', body: `
      <nav id="memberNav"><button onclick="moreView.hidden=false">More</button><button onclick="moreView.hidden=true">Home</button></nav>
      <section id="moreView" hidden><h2>Notifications</h2><form id="notificationPreferencesForm">
      <label><input type="checkbox" name="draftPickEmailEnabled" checked> Draft pick emails when selected</label>
      <button type="submit">Save notification settings</button></form></section>
      <script>notificationPreferencesForm.onsubmit = e => { e.preventDefault(); fetch('${save}', {method:'POST',
        body: JSON.stringify({target_tournament_id:'${id}', target_draft_pick_email_enabled:e.target.elements.draftPickEmailEnabled.checked})}); };</script>` });
    if (url.origin === web && url.pathname === '/src/supabase.js') return route.fulfill({ contentType: 'text/javascript',
      body: 'export const getSupabase = () => ({rpc: window.memberRead});' });
    if (url.href !== save || route.request().method() !== 'POST') return route.abort();
    const enabled = route.request().postDataJSON().target_draft_pick_email_enabled;
    if (persist) persisted = enabled;
    ++posts; return route.fulfill({ headers: { 'Access-Control-Allow-Origin': web }, json: { draft_pick_email_enabled: enabled } });
  });
  for (const enabled of [false, true]) {
    persisted = true; await page.goto(`${web}/portal.html`);
    await saveDraftPickEmails(page, id, enabled, api);
    assert.equal(persisted, enabled);
  }
  persist = false; await page.goto(`${web}/portal.html`);
  await assert.rejects(saveDraftPickEmails(page, id, false, api), /member preference readback/);
  await page.goto(`${web}/portal.html`);
  await page.locator('form').evaluate(form => form.append(document.createElement('select')));
  await assert.rejects(saveDraftPickEmails(page, id, false, api), /no phone, verification, consent or channel picker/);
  assert.equal(posts, 3, 'an unexpected channel picker must fail before Save');
  assert.ok(reads >= posts);
});

test('the existing archive path checks both preferences before the real picks and expands before scoring', async () => {
  const { readFile } = await import('node:fs/promises');
  const src = file => readFile(new URL(`../${file}`, import.meta.url), 'utf8');
  const weekend = (await src('e2e/helpers/competition-journey.mjs')).split('export async function playCompetitionWeekend')[1];
  const positions = ['saveDraftPickEmails(p.member,f.tournament.id,false)', 'saveDraftPickEmails(p.partner,f.tournament.id,true)',
    'await draft(f,p)', 'await f.expandAndVerifyDraftEmails()', 'await score(f,p)', 'await f.read.archive()'].map(step => weekend.indexOf(step));
  assert.ok(positions.every((at,i) => at >= 0 && (!i || at > positions[i-1])), 'opt-out / opt-in / picks / private queue / score / archive');
  assert.ok((await src('scripts/e2e/competition-fixture.mjs')).includes('expandAndVerifyDraftEmails: draftEmailProbe(rest, owned, players)'));
});
