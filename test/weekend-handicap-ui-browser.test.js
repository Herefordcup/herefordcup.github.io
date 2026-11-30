import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { chromium, expect } from '@playwright/test';

const origin = 'http://127.0.0.1';
const root = new URL('../', import.meta.url);
const photo = '/assets/icon.svg?signed-roster-fixture';
let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome' }); });
after(async () => { await browser?.close(); });

// Exercise the real pages and Supabase helpers; substitute just the SDK transport.
// Local roster reads honor the requested nested profile columns, not the whole fixture.
const sdk = `export const createClient = () => ({
  auth: { getSession: () => window.fixtureSession(), getUser: async () => ({ data: { user: (await window.fixtureSession()).data.session.user } }) },
  rpc: (...args) => window.fixtureRpc(...args),
  storage: { from: bucket => { if (bucket !== 'profile-photos') throw new Error('Unexpected bucket'); return {
    createSignedUrls: paths => ({ data: paths.map(path => ({ path, signedUrl: ${JSON.stringify(photo)} })) })
  }; } },
  from(table) { const call = { table, columns: '*', filters: {} }; return {
    select(cols = '*') { call.columns = cols; return this; }, eq(k,v) { call.filters[k] = v; return this; },
    update(values) { call.update = values; return this; }, insert(values) { call.insert = values; return this; },
    single() { call.single = true; return this; }, maybeSingle() { return this.single(); }, order() { return this; }, limit() { return this; },
    then(ok, no) { return window.fixtureQuery(call).then(ok, no); }
  }; }
});`;

async function open(t, actor = 'new', screen = 'portal', { clock = false, net = false } = {}) {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  if (clock) await page.clock.install();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  const tournament = { id: 'cup', edition_year: 2027, status: 'open', name: 'Test Cup' };
  const profiles = {
    new: { display_name: 'New golfer', handicap_index: 0, handicap_needs_entry: true, profile_photo_path: 'new/photo.webp' },
    legacy: { display_name: 'Legacy scratch', handicap_index: 0 },
    plus: { display_name: 'Plus golfer', handicap_index: -2.4, handicap_needs_entry: false },
    waiting: { display_name: 'Waiting golfer', handicap_index: 0, handicap_needs_entry: true },
    organizer: { display_name: 'Organizer', handicap_index: 11.6 },
  };
  const members = Object.entries(profiles).map(([id, profile]) => {
    Object.assign(profile, { id, role: id === 'organizer' ? 'admin' : 'player' });
    return { tournament_id: tournament.id, user_id: id, status: 'active', team: 'silver', role: profile.role, tournaments: tournament };
  });
  const state = { profiles, calls: [], rpcCalls: [], rounds: [], scores: [] };
  const course = { id: 'course', name: 'Club', tees: [{ id: 'tee', name: 'Club tee', rating: 72, slope: 113, par: 72,
    holes: [1, 2].map(n => ({ hole_number: n, par: 4, stroke_index: n })) }] };
  const match = { id: 'net-match', name: 'Net singles', course_id: course.id, tournament_id: tournament.id,
    status: 'live', format: 'singles', scoring_mode: 'net' };
  const pick = (row, fields) => Object.fromEntries(Object.entries(row).filter(([key]) => fields.includes(key)));
  await page.exposeFunction('fixtureSession', () => ({ data: { session: { user: { id: actor } } } }));
  await page.exposeFunction('fixtureRpc', (name, args) => {
    state.rpcCalls.push({ name, args });
    if (name === 'request_tournament_membership') return { data: null };
    if (name === 'get_competition_totals') return { data: { blue: 0, white: 0, event_count: 0, pending_count: 0 } };
    if (name === 'is_tournament_admin') return { data: actor === 'organizer' && args.target_tournament_id === 'cup' };
    if (name === 'set_tournament_member_handicap' || name === 'set_tournament_member_role') {
      assert.equal(actor, 'organizer');
      assert.equal(args.target_tournament_id, tournament.id);
      const member = members.find(m => m.user_id === args.target_user_id);
      if (name === 'set_tournament_member_role') {
        member.role = args.target_role;
        return { data: [member] };
      }
      const index = state.returnedIndex ?? args.target_handicap_index;
      Object.assign(profiles[member.user_id], { handicap_index: index, handicap_needs_entry: false });
      return { data: [{ user_id: state.returnedUser ?? member.user_id, handicap_index: index }] };
    }
    throw new Error(`Unexpected RPC: ${name}`);
  });
  await page.exposeFunction('fixtureQuery', call => {
    state.calls.push(call);
    const { table, columns, filters } = call;
    if (table === 'profiles' && call.update) {
      assert.deepEqual(filters, { id: actor });
      if (state.rejectProfile) return { error: { message: 'Profile update refused' } };
      Object.assign(profiles[actor], call.update);
      if (Object.hasOwn(call.update, 'handicap_index')) profiles[actor].handicap_needs_entry = false;
      return { data: call.single && !state.hideProfileReceipt ? pick(profiles[actor],columns.split(',').map(s=>s.trim())) : null };
    }
    if (table === 'rounds' && call.insert) {
      assert.equal(call.insert.user_id, actor);
      const round = { ...call.insert, id: `round-${state.rounds.length + 1}` };
      state.rounds.push(round);
      return { data: round };
    }
    if (table === 'scores' && call.insert) {
      state.scores.push(...call.insert);
      return { data: null };
    }
    if (call.update || call.insert) throw new Error(`Unexpected write: ${table}`);
    let rows = [];
    if (table === 'profiles') rows = [profiles[filters.id]];
    if (table === 'courses') rows = [course];
    if (net && table === 'match_players') rows = [{ team: 'silver', matches: match }];
    if (net && table === 'matches') rows = [match];
    if (table === 'tournaments') rows = [tournament];
    if (table === 'rounds') rows = state.rounds.filter(r => Object.entries(filters).every(([k, v]) => r[k] === v))
      .map(r => ({ ...r, scores: state.scores.filter(s => s.round_id === r.id) }));
    if (table === 'tournament_memberships') {
      const fields = columns.match(/profiles!tournament_memberships_user_id_fkey\(([^)]+)\)/)?.[1].split(',').map(s => s.trim());
      rows = members.filter(m => Object.entries(filters).every(([k, v]) => m[k] === v))
        .map(m => fields ? { ...m, profiles: pick(profiles[m.user_id], fields) } : m);
    }
    return { data: call.single ? rows[0] ?? null : rows };
  });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || route.request().method() !== 'GET') return route.abort();
    if (url.pathname === '/local-sdk.js') return route.fulfill({ contentType: 'text/javascript', body: sdk });
    if (url.pathname === '/src/config.js') return route.fulfill({ contentType: 'text/javascript', body:
      "export const SUPABASE_URL = location.origin, SUPABASE_PUBLISHABLE_KEY = '', hasSupabaseConfig = () => true;" });
    if (!/^\/(portal\.html|admin\.html|[\w-]+\.css|src\/[\w-]+\.js|assets\/icon\.svg)$/.test(url.pathname)) return route.abort();
    const type = url.pathname.split('.').at(-1);
    let body = await readFile(new URL(`.${url.pathname}`, root));
    if (type === 'html') body = body.toString().replace('</head>',
      '<script type="importmap">{"imports":{"https://esm.sh/@supabase/supabase-js@2":"/local-sdk.js"}}</script></head>');
    return route.fulfill({ contentType: { html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml' }[type], body });
  });
  await page.goto(`${origin}/${screen}.html${screen === 'admin' ? '?tool=members' : ''}`);
  if (screen === 'portal') await expect(page.locator('#syncStatus')).toContainText('Synced');
  else await expect(page.locator('#activeMembers article').first()).toBeVisible();
  return { page, state };
}

test('the compact Admin course catalog carries Friday eligibility but does not eagerly load hole rows',async t=>{
  const {state}=await open(t,'organizer','admin');
  const read=state.calls.find(c=>c.table==='courses' && c.columns.startsWith('id, name,'));
  assert.ok(read,'the real Admin data loader requested its compact catalog');
  const header=read.columns.split('tees(')[0].split(',').map(col=>col.trim());
  for(const field of ['active','available_from','unavailable_until']) assert.ok(header.includes(field),`Friday eligibility needs ${field}`);
  assert.ok(!read.columns.includes('holes('),'tee geometry remains a lazy read');
});

const directoryCard = (page, name) => page.locator('#playersList article').filter({ has: page.getByText(name, { exact: true }) });
const directoryIndex = (page, name) => directoryCard(page, name).locator('.player-directory-metrics span').first().locator('strong');
const nav = (page, name) => page.locator('#memberNav').getByRole('button', { name, exact: true }).click();

test('initial profile, Play and Players directory distinguish a missing index from scratch or a plus index', async t => {
  const { page } = await open(t);
  await expect(page.locator('#homeHandicap')).toHaveText('Not entered');
  await expect(page.locator('#handicapIndex')).toHaveValue('');
  assert.doesNotMatch(await page.locator('#handicapIndex').getAttribute('placeholder') ?? '', /^0(?:\.0+)?$/);
  // Inspect the initial directory before visiting More can trigger a fresh roster read.
  await expect(directoryIndex(page, 'New golfer')).toHaveText('Not entered');
  await expect(directoryIndex(page, 'Legacy scratch')).toHaveText('0');
  await expect(directoryIndex(page, 'Plus golfer')).toHaveText('-2.4');
  await expect(directoryCard(page, 'New golfer').locator('img')).toHaveAttribute('src', photo);
  await page.getByRole('button', { name: 'Edit profile' }).click();
  await expect(page.locator('#profileHandicap')).toHaveValue('');
});

test('existing roster refresh sees flag-only and numeric changes without polling or replacing open edits', async t => {
  const { page, state } = await open(t, 'new', 'portal', { clock: true });
  const reads = () => state.calls.filter(c => c.table === 'tournament_memberships' && c.columns.includes('profiles!')).length;
  const accessReads = () => state.calls.filter(c => c.table === 'tournament_memberships' && c.filters.user_id).length;
  const before = reads(), access = accessReads();
  await page.clock.fastForward(65_000);
  await expect.poll(accessReads).toBeGreaterThan(access);
  assert.equal(reads(), before, 'a routine access check must not poll player profiles');

  await page.getByRole('button', { name: 'Edit profile' }).click();
  await page.locator('#profileHandicap').fill('-1.1');
  state.profiles.new.handicap_needs_entry = false; // An organizer confirmed the same numeric zero.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(directoryIndex(page, 'New golfer')).toHaveText('0');
  await expect(page.locator('#homeHandicap')).toHaveText('0');
  await expect(page.locator('#handicapIndex')).toHaveValue('0');
  await expect(page.locator('#profileHandicap')).toHaveValue('-1.1');
  await expect(directoryIndex(page, 'Waiting golfer')).toHaveText('Not entered');
  await expect(directoryCard(page, 'New golfer').locator('img')).toHaveAttribute('src', photo);

  await page.locator('#profileSetupCancel').click();
  await nav(page, 'Play');
  await page.locator('#handicapIndex').fill('6.1');
  state.profiles.new.handicap_index = -1.9;
  await nav(page, 'More');
  await expect(directoryIndex(page, 'New golfer')).toHaveText('-1.9');
  await expect(page.locator('#handicapIndex')).toHaveValue('6.1');
});

test('profile save rejects a blank index and only confirms scratch after an explicit successful save', async t => {
  const { page, state } = await open(t);
  await page.getByRole('button', { name: 'Edit profile' }).click();
  const form = page.locator('#profileSetupForm'), submit = form.locator('[type=submit]');
  const profileWrites = () => state.calls.filter(c => c.table === 'profiles' && c.update);
  await page.locator('#profileDisplayName').fill('Updated golfer');
  await submit.click(); // Real HTML constraint validation.
  assert.equal(await page.locator('#profileHandicap').evaluate(input => input.validity.valueMissing), true);
  await form.dispatchEvent('submit'); // The handler must also resist Number('') === 0 on its own.
  await expect(page.locator('#profileSetupMessage')).toContainText(/enter.*handicap/i);
  assert.equal(profileWrites().length, 0);

  state.rejectProfile = true;
  await page.locator('#profileHandicap').fill('0');
  await submit.click();
  await expect(page.locator('#profileSetupMessage')).toHaveText('Profile update refused');
  await expect(page.locator('#homeHandicap')).toHaveText('Not entered');
  state.rejectProfile = false;
  await submit.click();
  await expect(page.locator('#homeHandicap')).toHaveText('0');
  await expect(page.locator('#handicapIndex')).toHaveValue('0');
  await expect(directoryIndex(page, 'Updated golfer')).toHaveText('0');
  await expect(directoryCard(page, 'Updated golfer').locator('img')).toHaveAttribute('src', photo);
  assert.deepEqual(profileWrites().at(-1).update, { display_name: 'Updated golfer', handicap_index: 0 });
  await expect(page.locator('#profileSetupDialog')).toBeHidden();
  await page.getByRole('button', { name: 'Edit profile' }).click();
  await expect(page.locator('#profileHandicap')).toHaveValue('0');
});

test('a missing profile readback or a different roster member cannot confirm this golfer’s index',async t=>{
  const member=await open(t);member.state.hideProfileReceipt=true;
  await member.page.getByRole('button',{name:'Edit profile'}).click();await member.page.locator('#profileHandicap').fill('0');
  await member.page.locator('#profileSetupForm [type=submit]').click();
  await expect(member.page.locator('#profileSetupMessage')).toContainText(/verify|verified/i,{timeout:1600});
  await expect(member.page.locator('#homeHandicap')).toHaveText('Not entered');
  const admin=await open(t,'organizer','admin');admin.state.returnedUser='legacy';
  const row=admin.page.locator('#activeMembers [data-member-id="new"]');
  await row.getByLabel('Handicap index').fill('0');await row.getByRole('button',{name:'Save handicap'}).click();
  await expect(admin.page.locator('#membershipMessage')).toContainText(/verify|verified/i,{timeout:1600});
  await expect(admin.page.locator('#membershipMessage')).not.toContainText('handicap is now');
});

async function openGrossCard(page) {
  await nav(page, 'Play');
  await page.locator('#courseSelect').selectOption('course');
  await page.locator('#teeSelect').selectOption('tee');
}
async function saveHole(page, number) {
  const score = page.getByLabel(`Hole ${number} gross score`, { exact: true });
  await score.fill('4');
  await page.locator('#saveRound').click();
  await expect(score).toHaveAttribute('readonly', '');
}

test('gross holes save without confirming the default index; a later explicit scorecard zero confirms scratch', async t => {
  const { page, state } = await open(t);
  await openGrossCard(page);
  await saveHole(page, 1);
  assert.deepEqual(state.calls.filter(c => c.table === 'profiles' && c.update), []);
  assert.equal(state.profiles.new.handicap_needs_entry, true);
  assert.equal(state.rounds[0].course_handicap, 0, 'keep the gross round snapshot separate from the profile');
  assert.deepEqual(state.scores.map(s => [s.hole_number, s.gross_score]), [[1, 4]]);

  await page.locator('#handicapIndex').fill('0');
  await saveHole(page, 2);
  assert.deepEqual(state.calls.filter(c => c.table === 'profiles' && c.update).map(c => c.update), [{ display_name: 'New golfer', handicap_index: 0 }]);
  await expect(page.locator('#homeHandicap')).toHaveText('0');
  await expect(directoryIndex(page, 'New golfer')).toHaveText('0');
  assert.deepEqual(state.scores.map(s => [s.hole_number, s.gross_score]), [[1, 4], [2, 4]]);
});

test('neither an untouched prefill nor a cleared gross index overwrites a newer on-file handicap', async t => {
  const { page, state } = await open(t, 'plus');
  await openGrossCard(page);
  await expect(page.locator('#handicapIndex')).toHaveValue('-2.4');
  state.profiles.plus.handicap_index = -3.1; // Another tab saved after this card was opened.
  await saveHole(page, 1);
  await page.locator('#handicapIndex').fill('');
  await saveHole(page, 2);
  assert.deepEqual(state.calls.filter(c => c.table === 'profiles' && c.update), []);
  assert.equal(state.profiles.plus.handicap_index, -3.1);
});

test('an invalid explicit index does not get rounded into a confirmed profile or submitted score', async t => {
  const { page, state } = await open(t);
  await openGrossCard(page);
  await page.locator('#handicapIndex').fill('2.34');
  await page.getByLabel('Hole 1 gross score', { exact: true }).fill('4');
  await page.locator('#saveRound').click();
  await expect(page.locator('#saveMessage')).toContainText(/handicap index/i);
  assert.equal(state.calls.filter(c => c.update || c.insert).length, 0);
});

test('a rated net card requires an actual index, including after clearing a draft scratch value', async t => {
  const { page, state } = await open(t, 'new', 'portal', { net: true });
  await nav(page, 'Play');
  await page.locator('#teeSelect').selectOption('tee');
  await page.getByLabel('Hole 1 gross score', { exact: true }).fill('4');
  const save = page.locator('#saveRound'), index = page.locator('#handicapIndex');
  await expect(save).toBeDisabled();
  await index.fill('0');
  await expect(save).toBeEnabled();
  await index.fill('');
  await expect(save).toBeDisabled();
  await save.dispatchEvent('click');
  await expect(page.locator('#saveMessage')).toContainText(/enter.*handicap index/i);
  assert.equal(state.calls.filter(c => c.update || c.insert).length, 0);
});

test('Admin roster shows blank only when missing, and uses the returned handicap through rerender and refresh', async t => {
  const { page, state } = await open(t, 'organizer', 'admin');
  const row = id => page.locator(`#activeMembers [data-member-id="${id}"]`);
  const index = id => row(id).getByLabel('Handicap index');
  const save = id => row(id).getByRole('button', { name: 'Save handicap' });
  const writes = () => state.rpcCalls.filter(c => c.name === 'set_tournament_member_handicap');
  await expect(index('new')).toHaveValue('');
  await expect(index('legacy')).toHaveValue('0');
  await expect(index('plus')).toHaveValue('-2.4');
  await expect(row('organizer').getByRole('button', { name: 'Delete' })).toBeDisabled();
  await save('new').click();
  assert.equal(writes().length, 0);
  await index('new').fill('0');
  await save('new').click();
  await expect(page.locator('#membershipMessage')).toContainText('handicap is now 0.0');
  assert.deepEqual(writes()[0].args, { target_tournament_id: 'cup', target_user_id: 'new', target_handicap_index: 0 });

  // A role save rebuilds the cards from the client snapshot, not another database read.
  await row('new').getByLabel('Tournament role').selectOption('admin');
  await expect(page.locator('#membershipMessage')).toContainText('tournament role is now Admin');
  await expect(index('new')).toHaveValue('0');
  await page.getByRole('button', { name: 'Refresh requests' }).click();
  await expect(page.locator('#membershipMessage')).toContainText(/refreshed/i);
  await expect(index('waiting')).toHaveValue('');
  state.returnedIndex = -1.6;
  await index('waiting').fill('7.3');
  await save('waiting').click();
  await expect(index('waiting')).toHaveValue('-1.6');
});
