import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { chromium, expect } from '@playwright/test';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';
import { playExistingFormats } from '../scripts/e2e/competition-ledger-fixture.mjs';

const origin = 'http://127.0.0.1';
let chrome;
before(async () => { chrome = await chromium.launch({ channel:'chrome' }); });
after(() => chrome?.close());

async function field(t) {
  const f = await createMixedEntryFixture({ throughMigration:70 });
  t.after(() => f.db.close());
  await f.db.query(`update public.tournaments set name='Winter Invitational', edition_year=2027,
    starts_on='2027-03-18', ends_on='2027-03-21', status='setup' where id=$1`, [f.tournament]);
  const organizer = f.bluePartner;
  await f.as(f.admin,"select public.set_tournament_member_role($1,$2,'admin')",[f.tournament, organizer]);
  const saved = async (id = f.tournament) => (await f.db.query('select to_jsonb(t) trip from public.tournaments t where t.id=$1',[id])).rows[0].trip;
  return { ...f, organizer, saved };
}

// Real Admin modules and access gate. Only the SDK transport is replaced; every
// role, target, mutation and readback comes from this in-memory database.
const sdk = `export const createClient = () => ({auth:{getSession:window.sessionForTest},rpc:window.localRpc,
  from(table){ const filters={}; return { select(){return this}, eq(k,v){filters[k]=v;return this}, order(){return this},
    range(){return this},limit(){return this},single(){return window.localRows(table,filters,true)},
    maybeSingle(){return this.single()},then(ok,no){return window.localRows(table,filters,false).then(ok,no)} }; }});`;
const signatures = {
  get_notification_preferences:['target_tournament_id'], is_tournament_admin:['target_tournament_id'],
  get_competition_totals:['target_tournament_id'], get_organizer_attention:['target_tournament_id','page_number'],
  advance_tournament_status:['target_tournament_id','expected_status','confirmed_status','expected_updated_at','expected_actor_id','expected_edition'],
};
async function visit(t, f, { user = f.organizer, query = '', width = 320 } = {}) {
  const page = await chrome.newPage({ serviceWorkers:'block', viewport:{ width, height:568 } });
  await page.context().setOffline(true);
  const errors = [], writes = [], desk = { page, writes, user };
  page.setDefaultTimeout(4000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await page.exposeFunction('sessionForTest', () => ({ data:{ session:{ user:{ id:desk.user } } } }));
  await page.exposeFunction('localRows', async (table, filters, single) => {
    const read = (sql, args) => f.as(desk.user, sql, args);
    let rows = [];
    if (table === 'profiles') rows = await read('select * from public.profiles where id=$1',[filters.id]);
    if (table === 'tournament_memberships') rows = await read(`select m.*,to_jsonb(p) profiles,to_jsonb(t) tournaments
      from public.tournament_memberships m join public.profiles p on p.id=m.user_id join public.tournaments t on t.id=m.tournament_id
      where ($1::uuid is null or m.user_id=$1) and ($2::uuid is null or m.tournament_id=$2) and ($3::text is null or m.status=$3)`,
    [filters.user_id??null, filters.tournament_id??null, filters.status??null]);
    if (table === 'tournaments') {
      if (single) assert.deepEqual(Object.keys(filters), ['id']);
      rows = (await read('select to_jsonb(t) trip from public.tournaments t where ($1::uuid is null or t.id=$1) order by edition_year desc',
        [filters.id??null])).map(r => r.trip);
    }
    if (table === 'legacy_editions') {
      if (single) assert.deepEqual(Object.keys(filters), ['source_tournament_id']);
      rows = await read('select * from public.legacy_editions where ($1::uuid is null or source_tournament_id=$1)',[filters.source_tournament_id??null]);
    }
    const reply = { data:single ? rows[0]??null : rows };
    if (single && table === 'tournaments' && desk.statusReply) return desk.statusReply(reply);
    return reply;
  });
  await page.exposeFunction('localRpc', async (name, args) => {
    if (!Object.hasOwn(signatures,name)) { errors.push(name); throw Error('Unexpected RPC'); }
    const keys = signatures[name];
    assert.deepEqual(Object.keys(args).sort(), [...keys].sort());
    const change = name === 'advance_tournament_status';
    if (change) {
      writes.push(args);
      const refusal = await desk.beforeWrite?.();
      if (refusal) return refusal;
    }
    try {
      const values = keys.map(k => k === 'expected_edition' ? JSON.stringify(args[k]) : args[k]);
      const [result] = await f.as(desk.user, `select public.${name}(${keys.map((key,i)=>`${key}=>$${i+1}`).join(',')}) data`, values);
      return change && desk.afterWrite ? desk.afterWrite(result) : result;
    } catch (e) { return { error:{ code:e.code, message:e.message } }; }
  });
  await page.route('**/*', async route => {
    const u = new URL(route.request().url());
    if (u.origin !== origin || route.request().method() !== 'GET') { errors.push('External request'); return route.abort(); }
    const js = body => route.fulfill({ contentType:'text/javascript', body });
    if (u.pathname === '/sdk.js') return js(sdk);
    if (u.pathname === '/src/config.js') return js("export const hasSupabaseConfig=()=>true,SUPABASE_URL=location.origin,SUPABASE_PUBLISHABLE_KEY='local';");
    if (!/^\/(?:admin\.html|[\w-]+\.css|src\/[\w-]+\.js|assets\/icon\.svg)$/.test(u.pathname)) return route.abort();
    let body = await readFile(new URL('..'+u.pathname, import.meta.url),'utf8');
    // Keep the offline system-font fallback without requesting Google's stylesheet.
    if (u.pathname === '/styles.css') body = body.replace(/^@import url\('https:\/\/fonts\.googleapis\.com\/css2\?[^']+'\);/, '');
    if (u.pathname === '/admin.html') body = body.replace('</head>', '<script type="importmap">{"imports":{"https://esm.sh/@supabase/supabase-js@2":"/sdk.js"}}</script></head>');
    return route.fulfill({contentType:{js:'text/javascript',html:'text/html',svg:'image/svg+xml',css:'text/css'}[u.pathname.split('.').at(-1)],body});
  });
  await page.goto(`${origin}/admin.html${query}`);
  return desk;
}

const link = (page, name) => page.getByRole('link', { name, exact:true });
const button = (page, name) => page.getByRole('button', { name, exact:true });
const publish = 'Publish pairings and standings', start = 'Mark tournament live';
const edition = ({name,slug,edition_year,starts_on,ends_on}) => ({name,slug,edition_year,starts_on,ends_on});
const publishElsewhere = async f => {
  const setup = await f.saved();
  await f.as(f.admin, "select public.advance_tournament_status($1,'setup','open',$2,$3,$4)",
    [f.tournament,setup.updated_at,f.admin,JSON.stringify(edition(setup))]);
};
async function confirm(page, label, accept) {
  const dialog = page.waitForEvent('dialog').then(async d => {
    const message = d.message();
    if (accept) await d.accept(); else await d.dismiss();
    assert.equal(d.type(), 'confirm');
    return message;
  });
  return (await Promise.all([dialog, button(page, label).click()]))[0];
}

test('Tournament tools and Needs attention share the same confirmed steps without replacing an unfinished form or Finish', async t => {
  const f = await field(t), { page, writes } = await visit(t, f);
  const setup = await f.saved();
  const tools = link(page,'Tournament tools');
  await expect(tools).toHaveAccessibleDescription(/publish pairings.*live/i);
  await tools.click();
  await link(page,'Playing rules').click();
  const title = page.locator('#ruleForm [name=title]');
  await title.fill('Unfinished local rule');
  const original = await title.elementHandle();
  await page.locator('#adminBack').click();
  const card = page.locator('#tournamentActivation');
  await expect(button(page,publish)).toBeVisible({timeout:1800});
  await expect(card).toContainText(/Preseason/i);
  await expect(card).toContainText('Winter Invitational');
  await expect(card).toContainText(/public/i);
  await expect(button(page,publish)).toBeInViewport({ratio:1});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  assert.ok((await button(page,publish).boundingBox()).height >= 44);
  await expect(button(page,start)).toHaveCount(0);
  const warning = await confirm(page,publish,false);
  for (const term of [/2027/,/Winter Invitational/,/Preseason.*Open/,/public/i,/player names/i,/pairings/i,/standings/i,/undo|reverse/i,/no email/i]) assert.match(warning, term);
  await expect(button(page,publish)).toBeEnabled();
  assert.deepEqual(writes, []);
  assert.deepEqual(await f.saved(), setup);
  assert.equal(await confirm(page,publish,true), warning);
  await expect(button(page,start)).toBeEnabled();
  await expect(card).toContainText(/Open/);
  const open = await f.saved();
  assert.deepEqual(open, { ...setup, status:'open', updated_at:open.updated_at });
  assert.deepEqual(writes, [{ target_tournament_id:f.tournament, expected_status:'setup', confirmed_status:'open',
    expected_actor_id:f.organizer, expected_updated_at:setup.updated_at, expected_edition:edition(setup) }]);
  await link(page,'Needs attention').click();
  await expect(page.locator('[data-attention-list]')).toBeVisible();
  await expect(button(page,start)).toBeEnabled();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  const liveWarning = await confirm(page,start,false);
  for (const term of [/2027/,/Winter Invitational/,/Open.*Live/,/play/i,/public/i,/undo|reverse/i,/no email/i]) assert.match(liveWarning,term);
  await expect(button(page,start)).toBeEnabled();
  assert.equal(writes.length, 1);
  assert.deepEqual(await f.saved(), open);
  assert.equal(await confirm(page,start,true), liveWarning);
  await expect(card).toContainText(/Live/);
  assert.equal((await f.saved()).status, 'live');
  assert.deepEqual(writes[1], { target_tournament_id:f.tournament, expected_status:'open', confirmed_status:'live',
    expected_actor_id:f.organizer, expected_updated_at:open.updated_at, expected_edition:edition(open) });
  await expect(button(page,start)).toHaveCount(0);
  await expect(button(page,publish)).toHaveCount(0);
  await page.locator('#adminBack').click();
  await link(page,'Finish tournament').click();
  await expect(page.locator('#completionTournament')).toHaveValue(f.tournament);
  await expect(page.locator('#completionTournament option:checked')).toContainText(/live/);
  await expect(page.locator('#tournamentCompletionForm button[type=submit]')).toBeDisabled();
  await page.locator('#adminBack').click();
  await link(page,'Playing rules').click();
  await expect(title).toHaveValue('Unfinished local rule');
  assert.ok(await title.evaluate((el, old) => el === old, original));
  assert.equal(writes.length, 2);
});

test('an organizer sees a private, actionable refusal when going live would block player access', async t => {
  const f = await field(t), other = randomUUID();
  await publishElsewhere(f);
  const open = await f.saved();
  const desk = await visit(t, f, { query:`?tool=tournament&edition=${f.tournament}` });
  const { page, writes } = desk, card = page.locator('#tournamentActivation');
  desk.beforeWrite = async () => {
    // A different tournament goes live after this page's preflight.
    await f.db.query(`insert into public.tournaments(id,name,slug,edition_year,status,created_by)
      values ($1,'Private sibling','private-sibling',2027,'live',$2)`, [other,f.admin]);
    await f.db.query("update public.tournament_memberships set status='active' where tournament_id=$1 and user_id=$2",[other,f.blue]);
  };
  await confirm(page,start,true);
  await expect(card.getByRole('status')).toContainText(/player access.*administrator.*Refresh status/i, {timeout:1800});
  assert.doesNotMatch(await card.innerText(), /private.sibling|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}/i);
  await expect(button(page,start)).toHaveCount(0);
  assert.deepEqual(await f.saved(), open);
  assert.equal((await f.saved(other)).status, 'live');
  await button(page,'Refresh status').click();
  await expect(card.locator('h2')).toContainText('Open');
  assert.equal(writes.length,1);
});

test('a lost reply is reconciled by reading the exact edition, not by sending a second transition', async t => {
  const f = await field(t);
  const desk = await visit(t, f, { user:f.admin, width:1280, query:`?tool=tournament&edition=${f.tournament}` });
  const { page, writes } = desk;
  const card = page.locator('#tournamentActivation'), message = card.getByRole('status');
  desk.afterWrite = () => { throw Error('Connection lost after commit'); };
  await confirm(page,publish,true);
  await expect(message).toContainText(/verified.*open/i, {timeout:1800});
  await expect(button(page,start)).toBeEnabled();
  await expect(button(page,start)).toBeInViewport({ratio:1});
  assert.equal((await f.saved()).status, 'open');
  assert.equal(writes.length, 1);

  // Both the apparent receipt and the subsequent read name a different edition.
  const other = randomUUID();
  let checked = false;
  desk.afterWrite = ({data}) => {
    desk.statusReply = ({data}) => { checked = true; return { data:{...data, id:other} }; };
    return { data:{ ...data, tournament_id:other } };
  };
  await confirm(page,start,true);
  await expect(message).toContainText(/not confirmed.*Refresh status/i);
  assert.equal(checked, true);
  await expect(button(page,start)).toHaveCount(0);
  assert.equal((await f.saved()).status, 'live');
  delete desk.statusReply;
  await button(page,'Refresh status').click();
  await expect(card.locator('h2')).toContainText('Live');
  assert.equal(writes.length, 2);
});

test('a pending decision stays locked across navigation, both before storage and after a commit', async t => {
  const f = await field(t), desk = await visit(t, f, { query:'?tool=tournament', width:390 });
  const { page, writes } = desk, card = page.locator('#tournamentActivation');
  for (const [at, label, status] of [['beforeWrite',publish,'setup'], ['afterWrite',start,'live']]) {
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    desk[at] = async reply => { started.resolve(); await release.promise; return reply; };
    try {
      await confirm(page,label,true);
      await started.promise;
      assert.equal((await f.saved()).status, status);
      await expect(button(page,label)).toBeDisabled();
      if (at === 'beforeWrite') await link(page,'Needs attention').click();
      else await page.locator('#adminBack').click();
      await expect(card.getByRole('status')).toContainText(/saving|pending/i, {timeout:1300});
      await expect(button(page,'Refresh status')).toBeDisabled();
      await expect(card.locator('button:enabled')).toHaveCount(0);
    } finally { release.resolve(); delete desk[at]; }
    await expect(button(page,'Refresh status')).toBeEnabled();
    await expect(card.locator('h2')).toContainText(at === 'beforeWrite' ? 'Open' : 'Live');
  }
  assert.deepEqual(writes.map(w => w.confirmed_status), ['open','live']);
});

test('ordinary or wrong-edition accounts cannot open the control; a stale button cannot confirm a different step or account', async t => {
  const f = await field(t), other = randomUUID();
  await f.db.query(`insert into public.tournaments(id,name,slug,edition_year,status,created_by)
    values ($1,'Winter Invitational','sibling-cup',2027,'setup',$2)`, [other,f.admin]);
  await f.db.query("update public.tournament_memberships set status='active',role='player' where tournament_id=$1 and user_id=$2",[other,f.organizer]);
  for (const [user, query] of [[f.white,'?tool=tournament'], [f.organizer,`?tool=tournament&edition=${other}`]]) {
    const denied = await visit(t, f, { user, query });
    await expect(denied.page.locator('#adminStatus')).toContainText(/limited|not available/i);
    await expect(denied.page.locator('#adminContent')).toBeHidden();
    await expect(denied.page.locator('#advanceTournament')).toBeDisabled();
    assert.deepEqual(denied.writes, []);
  }
  const desk = await visit(t, f, { query:`?tool=tournament&edition=${f.tournament}` });
  const { page, writes } = desk, prompts = [], card = page.locator('#tournamentActivation');
  page.on('dialog', async d => { prompts.push(d.message()); await d.dismiss(); });
  await expect(button(page,publish)).toBeEnabled();
  await publishElsewhere(f);
  await button(page,publish).click();
  await expect(card).toContainText(/changed.*review/i);
  await expect(button(page,start)).toBeEnabled();
  desk.user = f.admin; // Both accounts are organizers. This document belongs to the original one.
  await button(page,start).click();
  await expect(card).toContainText(/access.*not be verified/i);
  await expect(button(page,start)).toHaveCount(0);
  desk.user = f.organizer;
  await button(page,'Refresh status').click();
  await expect(button(page,start)).toBeEnabled();
  await f.as(f.admin,"select public.set_tournament_member_role($1,$2,'player')",[f.tournament,f.organizer]);
  await button(page,start).click();
  await expect(card).toContainText(/access.*not be verified/i);
  await expect(button(page,start)).toHaveCount(0);
  assert.deepEqual(prompts, []);
  assert.deepEqual(writes, []);
  assert.equal((await f.saved()).status, 'open');
  assert.equal((await f.saved(other)).status, 'setup');
});

test('a timeout after commit or during preflight can recover by reading; a stale read never opens a prompt', async t => {
  const f = await field(t), desk = await visit(t, f, { query:'?tool=tournament' });
  const { page, writes } = desk, card = page.locator('#tournamentActivation');
  await expect(button(page,publish)).toBeEnabled();
  await page.clock.install();
  const committed = Promise.withResolvers(), lost = Promise.withResolvers();
  desk.afterWrite = data => { committed.resolve(); return lost.promise; };
  try {
    await confirm(page,publish,true);
    await committed.promise;
    assert.equal((await f.saved()).status, 'open');
    await page.clock.fastForward(20000);
    await expect(button(page,start)).toBeEnabled({timeout:1500});
    await expect(card).toContainText(/verified.*open/i);
  } finally { lost.resolve(null); }
  const reading = Promise.withResolvers(), late = Promise.withResolvers();
  desk.statusReply = async data => { reading.resolve(); await late.promise; return data; };
  const prompts = [];
  page.on('dialog', async d => { prompts.push(d.message()); await d.dismiss(); });
  try {
    await button(page,start).click(); await reading.promise;
    await page.clock.fastForward(20000);
    await expect(card).toContainText(/not be verified/i, {timeout:1500});
    await expect(button(page,start)).toHaveCount(0);
    delete desk.statusReply;
    await button(page,'Refresh status').click();
    await expect(button(page,start)).toBeEnabled();
  } finally { late.resolve(); }
  await button(page,'Refresh status').click();
  await expect(button(page,start)).toBeEnabled();
  assert.deepEqual(prompts, []);
  assert.equal(writes.length, 1);
  assert.equal((await f.saved()).status, 'open');
});

test('an uncommitted lost request requires a new confirmation; stale approvals and revocations during confirmation are refused by SQL', async t => {
  const f = await field(t), desk = await visit(t, f, { query:'?tool=attention' });
  const { page, writes } = desk, card = page.locator('#tournamentActivation'), setup = await f.saved();
  desk.beforeWrite = () => ({error:{message:'Connection lost'}});
  await confirm(page,publish,true);
  await expect(card).toContainText(/not confirmed.*Refresh status/i);
  await expect(button(page,publish)).toHaveCount(0);
  assert.deepEqual(await f.saved(), setup);
  await button(page,'Refresh status').click();
  await expect(button(page,publish)).toBeEnabled();
  assert.equal(writes.length, 1);
  desk.beforeWrite = async () => { await f.db.query("update public.tournaments set updated_at=updated_at+interval '1 second' where id=$1",[f.tournament]); };
  await confirm(page,publish,true);
  await expect(card).toContainText(/changed.*Refresh status/i,{timeout:1500});
  const newer = await f.saved();
  assert.deepEqual(newer, {...setup, updated_at:newer.updated_at});
  await button(page,'Refresh status').click();
  await expect(button(page,publish)).toBeEnabled();
  desk.beforeWrite = async () => { await f.as(f.admin,"select public.set_tournament_member_role($1,$2,'player')",[f.tournament,f.organizer]); };
  await confirm(page,publish,true);
  await expect(card).toContainText(/organizer access/i, {timeout:1500});
  await expect(button(page,publish)).toHaveCount(0);
  assert.equal(writes.length, 3);
  assert.deepEqual(await f.saved(), newer);
});

test('a newer status discovered on focus also refreshes Finish when the roster read arrives first', async t => {
  const f = await field(t), desk = await visit(t, f, { query:'?tool=tournament' });
  const { page, writes } = desk, release = Promise.withResolvers();
  await expect(button(page,publish)).toBeEnabled();
  await publishElsewhere(f);
  desk.statusReply = async data => { await release.promise; return data; };
  try {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.locator('#membershipMessage')).toContainText('Membership requests refreshed.');
  } finally { release.resolve(); }
  await expect(button(page,start)).toBeEnabled();
  await link(page,'Finish tournament').click();
  await expect(page.locator('#completionTournament')).toHaveValue(f.tournament,{timeout:1500});
  assert.deepEqual(writes, []);
});

test('a retained Admin page offers no activation for closed editions or an archived source with a reset status', async t => {
  const f = await field(t), { page, writes } = await visit(t, f, { query:'?tool=tournament' });
  const prompts = [], card = page.locator('#tournamentActivation');
  page.on('dialog', async d => { prompts.push(d.message()); await d.dismiss(); });
  await expect(button(page,publish)).toBeEnabled();
  const seedStatus = status => f.db.query('update public.tournaments set status=$2 where id=$1', [f.tournament,status]);
  await seedStatus('archived');
  await button(page,publish).click();
  await expect(card).toContainText(/complete or archived/i);
  await expect(card.locator('#advanceTournament')).toBeHidden();
  await seedStatus('setup');
  await button(page,'Refresh status').click();
  await expect(button(page,publish)).toBeEnabled();
  await playExistingFormats(f);
  await f.as(f.admin,'select public.complete_tournament_archive($1)',[f.tournament]);
  assert.equal((await f.saved()).status,'complete');
  await seedStatus('open'); // Only the synthetic fixture owner can model this drift.
  await button(page,publish).click();
  await expect(card).toContainText(/complete or archived/i);
  await expect(card.locator('#advanceTournament')).toBeHidden();
  assert.equal((await f.saved()).status,'open');
  assert.deepEqual(prompts, []);
  assert.deepEqual(writes, []);
});
