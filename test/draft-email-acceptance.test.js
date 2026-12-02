import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fixture from '../scripts/e2e/competition-fixture.mjs';

// Contract for the acceptance reader, not a stand-in for a hosted delivery.
function evidence() {
  const tournamentId = randomUUID(), actorIds = Array.from({ length: 5 }, () => randomUUID());
  const [optedOut, optedIn] = actorIds.slice(-2);
  const rows = [optedOut, optedIn].map(id => ({ id: randomUUID(), tournament_id: tournamentId,
    notification_type: 'draft_pick', source_type: 'captain_draft', source_id: id, recipient_user_id: id,
    status: 'expanded', deliveries: [] }));
  rows[1].deliveries.push({ job_id: rows[1].id, recipient_user_id: optedIn, channel: 'email', status: 'pending', attempt_count: 0 });
  return { scope: { tournamentId, actorIds, optedOut, optedIn }, rows };
}

test('two distinct selected golfers produce one unclaimed email row on the opted-in pick only', () => {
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
  ['no deliveries at all', (_off, on) => { on.deliveries = []; }],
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

test('empty or missing job evidence cannot pass as a successful opt-out', () => {
  const { scope } = evidence();
  for (const empty of [[], null]) assert.throws(() => fixture.checkDraftEmailQueue(empty, scope, 'expanded'), /^Error: Competition fixture:/);
});

test('before expansion only the two untouched picks and owned signup jobs are eligible', () => {
  const { scope, rows } = evidence();
  for (const job of rows) { job.status = 'queued'; job.deliveries = []; }
  const signup = { ...rows[0], id: randomUUID(), notification_type: 'new_member', source_type: 'membership',
    source_id: scope.actorIds[0], recipient_user_id: null };
  fixture.checkDraftEmailQueue([...rows, signup], scope, 'queued');
  for (const unexpected of [{ ...signup, notification_type: 'reminder' }, { ...signup, source_id: randomUUID() },
    { ...signup, deliveries: [{}] }, { ...signup, recipient_user_id: scope.optedIn }]) {
    assert.throws(() => fixture.checkDraftEmailQueue([...rows, unexpected], scope, 'queued'), /^Error: Competition fixture:/);
  }
});

test('competition browsers cannot invoke an Edge worker even on the loopback API', () => {
  const api = 'http://127.0.0.1:54321', web = 'http://127.0.0.1:4173';
  const request = { url: () => `${api}/functions/v1/process-notifications`, method: () => 'POST', resourceType: () => 'fetch', headers: () => ({}) };
  assert.equal(fixture.allowCompetitionBrowserRequest(request, web, api), false);
});

test('only the standalone original lane can expand; a foreign queued job blocks the write', async () => {
  const { scope, rows } = evidence();
  const actors = scope.actorIds.map(id => ({ id })), players = actors.slice(1);
  const owned = { tournamentId: scope.tournamentId, archiveLane: true, actors };
  const before = rows.map(j => ({ ...j, status: 'queued', deliveries: [] }));
  let foreign = true, writes = 0, scopedReads = 0;
  async function rest(table, query, options) {
    if (options) {
      assert.equal(table, 'rpc/expand_notification_jobs');
      assert.deepEqual(options, { method: 'POST', body: { target_limit: 2 } });
      ++writes; return null;
    }
    assert.equal(table, 'notification_jobs');
    if (query.id) {
      assert.ok(query.id === `not.in.(${before.map(r => r.id).join(',')})` && query.status === 'eq.queued' && query.select === 'id');
      return foreign ? [{ id: randomUUID() }] : [];
    }
    assert.ok(query.tournament_id === `eq.${scope.tournamentId}` && !query.recipient_user_id && !query.notification_type);
    assert.ok(query.select.includes('deliveries:notification_deliveries(job_id,recipient_user_id,channel,status,attempt_count)'));
    ++scopedReads; return writes ? rows : before;
  }
  assert.equal(typeof fixture.draftEmailProbe, 'function', 'the fixture must isolate its one queue expansion');
  for (const settings of [{ archiveLane: false }, { weekendLane: true }, { rulesLane: true }]) {
    assert.equal(fixture.draftEmailProbe(rest, { ...owned, ...settings }, players), undefined);
  }
  const verify = fixture.draftEmailProbe(rest, owned, players);
  await assert.rejects(verify(), /unrelated queued/);
  assert.equal(writes, 0);
  foreign = false;
  await verify();
  assert.equal(writes, 1);
  assert.equal(scopedReads, 3, 'a successful expansion must read the persisted rows again');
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
