import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { before, after, test } from 'node:test';
import { chromium } from '@playwright/test';
import { draftFixture } from './fixtures/captain-draft.mjs';

let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome' }); });
after(async () => { await browser?.close(); });
const edition = '00000000-0000-4000-8000-000000000001';
const viewer = '00000000-0000-4000-8000-000000000002';
const side = key => `section[data-roster-side="${key}"]`;
const markup = `<main><section id="cupView"><article id="cupTeamRosters" hidden><p data-roster-status></p>
  <button type="button" data-roster-retry hidden>Try again</button>
  ${[['cardinal','Blue'],['silver','White']].map(([key,title]) => `<section data-roster-side="${key}"><h3>Team ${title}</h3><span data-roster-count></span><ul></ul></section>`).join('')}
  </article><details id="cupCaptainTools" data-competition-member="draft" hidden><summary>Captain draft</summary><div data-competition-slot="draft"></div></details></section></main>`;
const state = (overrides = {}) => ({ tournament_id:edition, status:'not_started', writable:true,
  roster:[{ id:viewer, name:'Fixture member', team:null }], entries:[], ...overrides });

// Real DOM, no server or network. Only identity and the RPC transport are injected.
async function open(t, { data = state(), user = viewer, event = edition, read } = {}) {
  const page = await browser.newPage({ serviceWorkers:'block' });
  t.after(() => page.close());
  await page.route('**/*', route => route.abort());
  await page.setContent(markup);
  if (read) await page.exposeFunction('databaseRead', read);
  const source = await readFile(new URL('../src/cup-team-rosters.js', import.meta.url), 'utf8')
    .catch(error => { if (error.code !== 'ENOENT') throw error; return ''; });
  const installed = await page.evaluate(async ({ source, data, user, event }) => {
    const url = URL.createObjectURL(new Blob([source], { type:'text/javascript' }));
    const { installCupTeamRosters } = await import(url);
    URL.revokeObjectURL(url);
    if (typeof installCupTeamRosters !== 'function') return false;
    const f = window.f = { scope:{ edition:event, userId:user, isOrganizer:false }, session:{ user:{ id:user } },
      reply:{ data, error:null }, calls:[] };
    f.sessionRead = () => Promise.resolve(f.session);
    f.read = window.databaseRead ?? (() => Promise.resolve(f.reply));
    f.clientRead = async () => ({ rpc(name, args) { f.calls.push([name,args]); return f.read(name,args); } });
    f.controller = installCupTeamRosters(document.querySelector('#cupView'), {
      scope:() => f.scope, getSession:() => f.sessionRead(), getClient:() => f.clientRead(),
    });
    return true;
  }, { source, data, user, event });
  assert.ok(installed, 'the standalone member roster controller must be exported');
  return page;
}
const visit = page => page.evaluate(() => f.controller.visit());
const names = (page, key) => page.locator(`${side(key)} ul > li > span.cup-roster-name`).allTextContents();
const count = (page, key) => page.locator(`${side(key)} [data-roster-count]`).textContent();

test('an ordinary member reads current teams on visit, without starting a draft or polling', async t => {
  const db = await draftFixture();
  t.after(() => db.db.close());
  const page = await open(t, { event:db.tournament, user:db.golfers[0], read:async (name, args) => {
    assert.equal(name, 'get_captain_draft');
    assert.deepEqual(args, { target_tournament_id:db.tournament });
    return { data:await db.read(db.golfers[0], args.target_tournament_id), error:null };
  } });
  assert.equal(await page.locator('#cupTeamRosters').isVisible(), false);
  assert.deepEqual(await page.evaluate(() => f.calls), []);
  await page.clock.install();
  await visit(page);
  assert.equal(await page.locator('#cupTeamRosters').isVisible(), true);
  assert.deepEqual(await names(page,'silver'), ['Roster guest']);
  assert.equal(await count(page,'silver'), '1 player');
  assert.deepEqual(await names(page,'cardinal'), []);
  assert.equal(await count(page,'cardinal'), '0 players');
  assert.match(await page.locator(`${side('cardinal')} ul > li.cup-roster-empty`).textContent(), /no .*assigned|no .*players/i);
  assert.equal(await page.locator('#cupCaptainTools').isVisible(), false);
  assert.equal(await page.locator('[data-roster-status]').textContent(), '');
  assert.equal(await page.locator('[data-roster-retry]').isVisible(), false);
  await page.clock.fastForward(180_000);
  assert.equal(await page.evaluate(() => f.calls.length), 1);
});

test('captain badges and ordering follow active identities on their current side, never historical names', async t => {
  const roster = [
    { id:viewer, name:'Unassigned member', team:null }, { id:'b', name:'Beta', team:'cardinal' },
    { id:'moved', name:'Moved', team:'silver' }, { id:'a1', name:'alfa', team:'cardinal' },
    { id:'z', name:'Zulu', team:'cardinal' }, { id:'a2', name:'Alfa', team:'cardinal' },
    { id:'bad', name:'Invalid team', team:'constructor' }, { id:'other', name:'Not a side', team:'' },
  ];
  const entries = [
    { id:'z', name:'Captain before rename', side:'cardinal', is_captain:true },
    { id:'moved', name:'Old name', side:'cardinal', is_captain:true },
    { id:'gone', name:'No longer active', side:'silver', is_captain:true },
    { id:'b', name:'Pick history only', side:'cardinal', is_captain:false },
  ];
  const page = await open(t, { data:state({ status:'closed', roster, entries }) });
  await visit(page);
  assert.deepEqual(await names(page,'cardinal'), ['Zulu','alfa','Alfa','Beta']);
  assert.deepEqual(await names(page,'silver'), ['Moved']);
  assert.equal(await count(page,'cardinal'), '4 players');
  const badge = page.locator('li > small.cup-roster-captain');
  assert.deepEqual(await badge.allTextContents(), ['Captain']);
  assert.equal(await badge.locator('..').locator('span.cup-roster-name').textContent(), 'Zulu');
  assert.doesNotMatch(await page.locator('#cupTeamRosters').textContent(), /Unassigned member|Invalid team|Not a side|Old name|No longer active|before rename|Pick history/);
});

test('names are plain text; missing names, UUIDs and emails never become identifying labels', async t => {
  const literal = '<b>Fixture golfer</b>';
  const roster = [{ id:viewer, name:viewer, team:'cardinal' },
    { id:'email', name:'Name <private@local.test>', team:'cardinal' },
    { id:'blank', name:' ', email:'private2@local.test', team:'cardinal' },
    { id:'tag', name:`  ${literal}  `, team:'silver' },
  ];
  const page = await open(t, { data:state({ roster }) });
  await visit(page);
  assert.deepEqual(await names(page,'cardinal'), ['Player','Player','Player']);
  assert.deepEqual(await names(page,'silver'), [literal]);
  assert.equal(await page.locator('li b').count(), 0);
  const html = await page.locator('#cupTeamRosters').innerHTML();
  assert.ok(!html.includes(viewer) && !html.includes('@local.test'));
});

const draft = (overrides = {}) => state({ status:'open', can_pick:false, roster_conflict:false, next_side:'silver',
  roster:[{ id:viewer, name:'Fixture captain', team:'cardinal' }],
  entries:[{ id:viewer, name:'Old draft identity', side:'cardinal', is_captain:true }], ...overrides });
const setReply = (page, reply) => page.evaluate(reply => { f.reply = reply; }, reply);

test('captain tools stay lazy and open only to actual captains or a writable finished organizer handoff', async t => {
  const page = await open(t);
  const tools = page.locator('#cupCaptainTools');
  const cases = [
    ['waiting captain', {}, false, true],
    ['on the clock', { can_pick:true, next_side:'cardinal' }, false, true],
    ['paused captain', { roster_conflict:true, next_side:null }, false, true],
    ['stale captain side', { roster:[{ id:viewer,name:'Moved',team:'silver' }], can_pick:true }, false, false],
    ['different captain', { entries:[{id:'other',side:'cardinal',is_captain:true}], can_pick:true }, false, false],
    ['global role is not captaincy', { entries:[], can_pick:true, can_close:true }, true, false],
    ['before draft', { status:'not_started', entries:[], can_start:true }, true, false],
    ['read-only open', { writable:false }, true, false],
    ['former captain', { status:'complete' }, false, false],
    ['closed non-organizer', { status:'closed' }, false, false],
    ['closed organizer', { status:'closed', entries:[] }, true, true],
    ['complete organizer', { status:'complete', entries:[] }, true, true],
    ['archived organizer', { status:'complete', writable:false }, true, false],
  ];
  for (const [label, overrides, isOrganizer, allowed] of cases) {
    await page.evaluate(value => { f.scope.isOrganizer = value; }, isOrganizer);
    await setReply(page, { data:draft(overrides), error:null });
    await visit(page);
    assert.equal(await tools.isVisible(), allowed, label);
    assert.equal(await tools.evaluate(d => d.open), false, `${label}: never auto-open`);
    assert.equal(await tools.locator('[data-competition-slot] > *').count(), 0, `${label}: never auto-mount`);
  }
});

test('bad, failed or wrong-edition receipts remove the previous roster and retry via the same read', async t => {
  const page = await open(t, { data:draft() });
  const retry = page.locator('[data-roster-retry]'), status = page.locator('[data-roster-status]');
  await visit(page);
  const cases = [
    { data:draft({ tournament_id:'another edition' }) }, { data:null }, { data:draft({ status:'unknown' }) },
    { data:draft({ writable:'true' }) }, { data:draft({ roster:{} }) }, { data:draft({ entries:null }) },
    { data:draft({ roster:[null] }) }, { data:draft({ entries:[{ side:'cardinal', is_captain:true }] }) },
    { data:draft({ roster:[{id:viewer,name:'Fixture captain'}] }) },
    { data:draft({ roster:[{id:viewer,name:{},team:'cardinal'}] }) },
    { data:draft({ entries:[{id:viewer,side:'cardinal',is_captain:'true'}] }) },
    { data:draft({ roster:[...draft().roster, ...draft().roster] }) },
    { data:draft({ entries:[...draft().entries, ...draft().entries] }) },
    { data:draft(), error:{ message:'private@local.test was denied' } },
  ];
  for (const reply of cases) {
    await setReply(page, reply);
    await visit(page);
    assert.deepEqual(await names(page,'cardinal'), [], 'invalid data must not display a prior or partially rendered roster');
    assert.equal(await count(page,'cardinal'), '', 'failure is not zero verified players');
    assert.equal(await page.locator('li.cup-roster-empty').count(), 0);
    assert.equal(await page.locator('#cupCaptainTools').isVisible(), false);
    assert.equal(await retry.isVisible(), true);
    assert.equal(await status.isVisible(), true);
    assert.match(await status.textContent(), /unavailable|could not/i);
    assert.doesNotMatch(await status.textContent(), /@|Fixture captain/);
    await setReply(page, { data:draft(), error:null });
    await retry.click();
    await retry.waitFor({ state:'hidden' });
    assert.deepEqual(await names(page,'cardinal'), ['Fixture captain']);
    assert.equal(await status.textContent(), '');
  }
  assert.equal(await page.evaluate(() => f.calls.length), 1 + 2 * cases.length);
});

test('no read or retained names without a visible, scoped member and matching session, regardless of event data', async t => {
  const page = await open(t, { data:draft() });
  const member = { edition, userId:viewer, isOrganizer:false };
  const auth = { user:{ id:viewer } };
  const cases = [
    [null,auth], [{...member,edition:' '},auth], [{...member,userId:''},auth],
    [member,null], [member,{user:{id:'another account'}}], [member,auth,'ancestor'], [member,auth,'document'],
  ];
  for (const [scope, session, hidden] of cases) {
    await page.evaluate(({member,auth}) => { f.scope = member; f.session = auth;
      document.querySelector('main').hidden = false; delete document.hidden;
    }, {member,auth});
    await visit(page);
    assert.deepEqual(await names(page,'cardinal'), ['Fixture captain']);
    const before = await page.evaluate(() => f.calls.length);
    await page.evaluate(({scope,session,hidden,member}) => {
      f.scope = scope; f.session = session;
      if (hidden === 'ancestor') document.querySelector('main').hidden = true;
      if (hidden === 'document') Object.defineProperty(document,'hidden',{ configurable:true,value:true });
      return f.controller.visit(new CustomEvent('captain-draft:changed', { detail:member }));
    }, {scope,session,hidden,member});
    assert.equal(await page.evaluate(() => f.calls.length), before, 'must stop before the RPC');
    assert.equal(await page.locator('#cupTeamRosters').evaluate(el => el.hidden), true);
    assert.equal(await page.locator('#cupCaptainTools').evaluate(el => el.hidden), true);
    assert.deepEqual(await names(page,'cardinal'), []);
  }
});

test('a board comparison belongs to the verified actor and edition and cannot substitute for a session check', async t => {
  const page = await open(t, {data:draft()});
  await visit(page); await openPick(page);
  const reads = await page.evaluate(async ({viewer,edition}) => {
    const changed = JSON.stringify({...f.reply.data, status:'complete'});
    await f.controller.reconcileDraft('other account', edition, changed);
    await f.controller.reconcileDraft(viewer, 'other edition', changed);
    f.scope.isOrganizer = true;
    await f.controller.reconcileDraft(viewer, edition, changed);
    f.scope.isOrganizer = false;
    await f.controller.reconcileDraft(viewer, edition, JSON.stringify(f.reply.data));
    const before = f.calls.length;
    f.session = null;
    await f.controller.reconcileDraft(viewer, edition, changed);
    return [before, f.calls.length];
  }, {viewer,edition});
  assert.deepEqual(reads, [1,1], 'foreign or matching hints are silent; a mismatching hint cannot bypass sign-out');
  assert.deepEqual(await names(page,'cardinal'), []);
  assert.equal(await page.locator('#cupCaptainTools').evaluate(el => el.hidden && !el.open), true);
});

test('SQL access alone cannot expose member rosters after a global organizer loses their playing membership', async t => {
  const db = await draftFixture();
  t.after(() => db.db.close());
  const page = await open(t, { event:db.tournament, user:db.admin, read:async (name, args) => {
    assert.equal(name, 'get_captain_draft');
    return { data:await db.read(db.admin, args.target_tournament_id), error:null };
  } });
  await page.evaluate(() => { f.scope.isOrganizer = true; });
  await visit(page);
  assert.deepEqual(await names(page,'silver'), ['Roster guest']);
  await db.db.query('delete from public.tournament_memberships where tournament_id=$1 and user_id=$2', [db.tournament,db.admin]);
  const receipt = await db.read(db.admin);
  assert.ok(receipt.roster.length && !receipt.roster.some(p => p.id === db.admin), 'RPC still permits this global administrator');
  await visit(page);
  assert.deepEqual(await names(page,'silver'), []);
  assert.equal(await page.locator('#cupTeamRosters').isVisible(), false);
  assert.equal(await page.locator('#cupCaptainTools').isVisible(), false);
});

// A deterministic single held RPC. Later visits use their normal transport.
async function holdRead(page) {
  await page.evaluate(async () => {
    const started = Promise.withResolvers(), held = Promise.withResolvers(), read = f.read;
    f.release = held.resolve;
    f.read = () => { f.read = read; started.resolve(); return held.promise; };
    f.pending = f.controller.visit();
    await started.promise;
  });
}
const finishRead = (page, reply) => page.evaluate(async reply => { f.release(reply); await f.pending; }, reply);

test('late success and late failure cannot replace a newer read for the same scope', async t => {
  const page = await open(t);
  await setReply(page, { data:state({ roster:[{ id:viewer,name:'New roster',team:'silver' }] }),error:null });
  for (const old of [{ data:draft() }, { error:{message:'Offline'} }]) {
    await holdRead(page);
    await visit(page);
    await finishRead(page, old);
    assert.deepEqual(await names(page,'silver'), ['New roster']);
    assert.deepEqual(await names(page,'cardinal'), []);
    assert.equal(await page.locator('#cupCaptainTools').isVisible(), false);
    assert.equal(await page.locator('[data-roster-retry]').isVisible(), false);
  }
});

test('account, edition, organizer, membership or visibility changes during the read invalidate its receipt', async t => {
  const page = await open(t, { data:draft() });
  for (const change of ['session','edition','user','organizer','membership','view','tab']) {
    await page.evaluate(({edition,viewer}) => {
      f.scope = { edition,userId:viewer,isOrganizer:false }; f.session = {user:{id:viewer}};
      document.querySelector('#cupView').hidden = false; delete document.hidden;
    }, {edition,viewer});
    await visit(page);
    await holdRead(page);
    await page.evaluate(change => {
      if (change === 'session') f.session = {user:{id:'another account'}};
      if (change === 'edition') f.scope.edition = 'another edition';
      if (change === 'user') f.scope.userId = 'another account';
      if (change === 'organizer') f.scope.isOrganizer = true;
      if (change === 'membership') f.scope = null;
      if (change === 'view') document.querySelector('#cupView').hidden = true;
      if (change === 'tab') Object.defineProperty(document,'hidden',{ configurable:true,value:true });
    }, change);
    await finishRead(page, { data:draft(), error:null });
    assert.deepEqual(await names(page,'cardinal'), [], change);
    assert.equal(await page.locator('#cupTeamRosters').evaluate(el => el.hidden), true, change);
    assert.equal(await page.locator('#cupCaptainTools').evaluate(el => el.hidden), true, change);
  }
});

// Stand-in for the hub's already mounted form: the roster controller must not mount it itself.
async function openPick(page) {
  await page.evaluate(() => {
    const details = document.querySelector('#cupCaptainTools');
    details.open = true;
    const form = document.createElement('form'), select = document.createElement('select');
    select.add(new Option('Choose','')); select.add(new Option('Private draft choice','chosen'));
    form.append(select); details.querySelector('[data-competition-slot]').append(form);
    select.value = 'chosen'; select.focus(); f.pick = select;
  });
}

test('same-scope reconciliation and suspend/return preserve the existing dirty pick without opening another form', async t => {
  const page = await open(t, { data:draft() });
  await visit(page); await openPick(page);
  await holdRead(page);
  assert.equal(await page.evaluate(() => document.activeElement === f.pick), true);
  await finishRead(page, { data:draft({ roster_conflict:true }), error:null });
  assert.equal(await page.evaluate(() => document.activeElement === f.pick && f.pick.isConnected), true);
  await holdRead(page);
  assert.equal(await page.evaluate(() => typeof f.controller.suspend), 'function', 'the parent must be able to invalidate a visit');
  await page.evaluate(() => {
    document.querySelector('#cupView').hidden = true; f.controller.suspend();
    document.querySelector('#cupView').hidden = false;
  });
  await finishRead(page, { data:draft(), error:null });
  assert.equal(await page.locator('#cupCaptainTools').isVisible(), false, 'a stale read cannot restore tools after suspend');
  assert.deepEqual(await names(page,'cardinal'), []);
  await visit(page);
  assert.equal(await page.locator('details[open] select').isVisible(), true);
  assert.equal(await page.evaluate(() => f.pick === document.querySelector('select') && f.pick.value === 'chosen'), true);
});

test('losing captain access quarantines the old draft slot, including late lazy-mount callbacks', async t => {
  const page = await open(t, { data:draft() });
  const tools = page.locator('#cupCaptainTools');
  for (const reason of ['side','no membership','session','failure','scope on suspend']) {
    await page.evaluate(({edition,viewer}) => { f.scope = {edition,userId:viewer,isOrganizer:false}; f.session = {user:{id:viewer}}; }, {edition,viewer});
    await setReply(page, { data:draft(), error:null });
    await visit(page); await openPick(page);
    await page.evaluate(() => { f.oldSlot = document.querySelector('[data-competition-slot]'); });
    if (reason === 'side') await setReply(page, { data:draft({ roster:[{id:viewer,name:'Moved',team:'silver'}] }) });
    if (reason === 'no membership') await setReply(page, { data:draft({ roster:[{id:'other',name:'Forbidden',team:'silver'}] }) });
    if (reason === 'session') await page.evaluate(() => { f.session = null; });
    if (reason === 'failure') await setReply(page, { error:{code:'42501',message:'Access denied'} });
    if (reason === 'scope on suspend') await page.evaluate(() => { f.scope = null; f.controller.suspend(); });
    else await visit(page);
    // Simulate the hub completing a read targeted at its original slot after privilege loss.
    await page.evaluate(() => { f.oldSlot.textContent = 'Late private draft'; });
    assert.equal(await tools.evaluate(d => d.hidden && !d.open), true, reason);
    assert.equal(await tools.locator('[data-competition-slot]').textContent(), '', reason);
    assert.doesNotMatch(await page.locator('#cupView').textContent(), /Late private draft|Private draft choice|Forbidden/, reason);
    assert.equal(await page.evaluate(() => f.pick.isConnected), false, reason);
  }
});

test('a newly selected account or edition cannot inherit an old roster or mounted pick while its read is pending', async t => {
  const page = await open(t, { data:draft() });
  await visit(page); await openPick(page);
  const next = { edition:'next-cup',userId:'next-captain',isOrganizer:false };
  await page.evaluate(next => { f.scope = next; f.session = {user:{id:next.userId}}; }, next);
  await holdRead(page);
  assert.deepEqual(await names(page,'cardinal'), []);
  assert.equal(await page.locator('#cupCaptainTools').isVisible(), false);
  assert.doesNotMatch(await page.locator('#cupView').textContent(), /Private draft choice/);
  await finishRead(page, { data:draft({ tournament_id:next.edition,
    roster:[{id:next.userId,name:'New captain',team:'silver'}], entries:[{id:next.userId,side:'silver',is_captain:true}] }) });
  assert.deepEqual(await names(page,'silver'), ['New captain']);
  assert.equal(await page.locator('#cupCaptainTools').isVisible(), true);
  assert.equal(await page.locator('details[open], select').count(), 0);
});

test('a session changed during client initialization is rejected before the roster RPC', async t => {
  const page = await open(t, { data:draft() });
  await visit(page);
  await page.evaluate(async () => {
    const saved = f.clientRead, started = Promise.withResolvers(), held = Promise.withResolvers();
    f.clientRead = async () => { started.resolve(); await held.promise; return saved(); };
    const visit = f.controller.visit();
    await started.promise;
    f.session = null; held.resolve(); await visit;
  });
  assert.equal(await page.evaluate(() => f.calls.length), 1, 'no second read using the expired identity');
  assert.deepEqual(await names(page,'cardinal'), []);
});

test('an unreadable local scope fails closed even when a prior read and draft form succeeded', async t => {
  const page = await open(t, { data:draft() });
  await visit(page); await openPick(page);
  await page.evaluate(() => { Object.defineProperty(f,'scope',{ configurable:true,get() { throw new Error('Membership unavailable'); } }); });
  await visit(page);
  assert.equal(await page.locator('#cupTeamRosters').isVisible(), false);
  assert.equal(await page.locator('#cupCaptainTools').isVisible(), false);
  assert.doesNotMatch(await page.locator('#cupView').textContent(), /Fixture captain|Private draft choice/);
  assert.equal(await page.evaluate(() => f.calls.length), 1);
});

test('suspending a mounted pick after sign-out discards draft names despite a cached membership scope', async t => {
  const page = await open(t, { data:draft() });
  await visit(page); await openPick(page);
  await page.evaluate(async () => { f.session = null; await f.controller.suspend(); });
  assert.doesNotMatch(await page.locator('#cupView').textContent(), /Private draft choice|Fixture captain/);
  assert.equal(await page.locator('#cupCaptainTools').evaluate(d => d.hidden && !d.open), true);
  assert.equal(await page.evaluate(() => f.calls.length), 1);
});
