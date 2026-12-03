import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import { draftFixture } from './fixtures/captain-draft.mjs';

const origin = 'http://127.0.0.1';
const root = new URL('../', import.meta.url);
const photo = '/assets/icon.svg?private-photo-fixture';
let browser, f, tournament;
before(async () => { browser = await chromium.launch({ channel: 'chrome' }); });
after(async () => { await browser?.close(); });
beforeEach(async () => {
  f = await draftFixture(46);
  [tournament] = await f.rows('update public.tournaments set edition_year=2027 where id=$1 returning *', [f.tournament]);
  await f.db.query("update public.profiles set profile_photo_path=id::text || '/golfer.webp' where id=$1", [f.golfers[2]]);
});
afterEach(async () => { await f?.db.close(); });

// Only the session/transport and unrelated dashboard data are fixtures. Each tab's
// own database role reads the shared roster and executes the real draft RPCs.
const roster = user => f.as(user, `select m.user_id,m.team,m.status,m.role,
  jsonb_build_object('display_name',p.display_name,'handicap_index',p.handicap_index,'profile_photo_path',p.profile_photo_path) as profiles
  from public.tournament_memberships m join public.profiles p on p.id=m.user_id
  where m.tournament_id=$1 and m.status='active' order by m.user_id`, [f.tournament]);
const own = user => f.as(user, `select team,status,role from public.tournament_memberships where tournament_id=$1 and user_id=$2`, [f.tournament,user])
  .then(rows => rows.map(m => ({ ...m, tournaments:tournament })));

async function openMember(t, user, {clock=false, pending=false, beforePick, beforeDraftRead} = {}) {
  const page = await browser.newPage({ serviceWorkers:'block' });
  t.after(() => page.close());
  if (clock) await page.clock.install();
  const errors = [], reads = [], rpcs = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  let loads = 0, accessReads = 0;
  await page.exposeFunction('ownMembership', () => { accessReads++; return own(user); });
  await page.exposeFunction('snapshot', async () => {
    loads++;
    const memberships = await own(user), active = memberships.some(m=>m.status==='active');
    const players = active ? await roster(user) : [], profile = players.find(p => p.user_id === user)?.profiles;
    return { tournament:active ? tournament : null, memberships, players, profile:{ id:user,role:'player',...profile },
      profilePhotoUrls:{ [`${f.golfers[2]}/golfer.webp`]:photo }, assignments:[], matches:[], segments:[], rules:[], statistics:[],
      events:[], commentaries:[], rounds:[], scrambleSquads:[], holeOutcomes:[], courses:[{id:'course',name:'Practice course',
        tees:[{id:'tee',name:'Practice tee',rating:72,slope:113,par:72,holes:[{hole_number:1,par:4,stroke_index:1}]}]}] };
  });
  await page.exposeFunction('readRoster', async (table, columns, filters) => {
    assert.equal(table, 'tournament_memberships');
    assert.deepEqual(filters, {tournament_id:f.tournament, status:'active'});
    const rows = await roster(user);
    reads.push(columns);
    // Respect the projection; in particular a team-only read has no photo data.
    return { data:rows.map(row => Object.fromEntries(Object.entries(row).filter(([key]) => columns.includes(key))
      .map(([key,value]) => [key, key === 'profiles' ? Object.fromEntries(Object.entries(value).filter(([k]) => columns.includes(k))) : value]))), error:null };
  });
  await page.exposeFunction('draftRpc', async (name, args) => {
    rpcs.push(name);
    assert.equal(args.target_tournament_id, f.tournament);
    const queries = { get_captain_draft:'select public.get_captain_draft($1) as value',
      is_tournament_admin:'select public.is_tournament_admin($1) as value',
      get_competition_totals:'select public.get_competition_totals($1) as value', pick_captain_draft:'select public.pick_captain_draft($1,$2,$3) as value' };
    assert.ok(Object.hasOwn(queries, name));
    if (name==='pick_captain_draft') await beforePick?.();
    if (name==='get_captain_draft') await beforeDraftRead?.();
    const [{value}] = await f.as(user, queries[name], name === 'pick_captain_draft'
      ? [f.tournament,args.player_id,args.expected_version] : [f.tournament]);
    return { data:value,error:null };
  });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || route.request().method() !== 'GET' || !/^\/(portal\.html|[\w-]+\.css|src\/[\w-]+\.js|assets\/icon\.svg)$/.test(url.pathname)) return route.abort();
    const js = body => route.fulfill({ contentType:'text/javascript',body });
    if (url.pathname === '/src/config.js') return js("export const hasSupabaseConfig=()=>true, SUPABASE_URL=location.origin, SUPABASE_PUBLISHABLE_KEY='';");
    if (url.pathname === '/src/supabase.js' && url.search !== '?original') return js(`export * from './supabase.js?original';
      export const getCurrentSession=async()=>({user:{id:${JSON.stringify(user)}}}), requestTournamentMembership=async()=>{},
        loadPlayerData=window.snapshot, loadOwnTournamentMemberships=window.ownMembership;
      export const getSupabase=async()=>({rpc:window.draftRpc,from(table){const filters={};let columns;return {
        select(s){columns=s;return this},eq(k,v){filters[k]=v;return this},order(){return this},
        then(ok,no){return window.readRoster(table,columns,filters).then(ok,no)} };}});`);
    const contentType = { html:'text/html',css:'text/css',js:'text/javascript',svg:'image/svg+xml' }[url.pathname.split('.').at(-1)];
    return route.fulfill({ contentType,body:await readFile(new URL(url.pathname.slice(1),root)) });
  });
  await page.goto(`${origin}/portal.html`);
  if (pending) await expect(page.locator('#accessPendingView')).toBeVisible();
  else await expect(page.locator('#syncStatus')).toContainText('Synced');
  return { page, reads, rpcs, loads:() => loads, accessReads:() => accessReads };
}

const nav = (page, name) => page.locator('#memberNav').getByRole('button', {name,exact:true}).click();
const card = (page, name) => page.locator('#playersList article').filter({ has:page.getByText(name, {exact:true}) });
const trackDraftChanges = page => page.evaluate(() => {
  window.draftChanges = [];
  document.addEventListener('captain-draft:changed', e => window.draftChanges.push(e.detail));
});

for (const trigger of ['Refresh','30-second poll','first disclosure open','disclosure reopen']) {
  const captain = trigger === 'first disclosure open' ? 'a captain' : 'a mounted captain';
  test(`${captain} reconciles the other captain’s final pick on ${trigger}`, async t => {
    const [blue,white,last] = f.golfers;
    await f.as(f.organizer, "select public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating')", [f.tournament,blue,white,[last]]);
    const picker = await openMember(t, blue), waiting = await openMember(t, white, {clock:true});
    const b = picker.page, w = waiting.page, tools = w.locator('#cupCaptainTools');
    const blueTeam = w.locator('#cupTeamRosters [data-roster-side="cardinal"]');
    const draftReads = () => waiting.rpcs.filter(name => name === 'get_captain_draft').length;
    await nav(b, 'Cup'); await b.locator('#cupCaptainTools > summary').click();
    await nav(w, 'Cup');
    await trackDraftChanges(w);
    await expect(blueTeam.locator('.cup-roster-name')).toHaveText(['Golfer 1']);
    const summary = tools.locator(':scope > summary');
    if (trigger === 'first disclosure open') {
      await expect(tools.locator('[data-competition-slot]')).toBeEmpty();
      await expect(tools).not.toHaveAttribute('open', '');
    } else {
      const beforeOpen = draftReads();
      await summary.click();
      await expect(tools.locator('.draft-turn')).toHaveText("Pick 1: Blue's turn.");
      assert.equal(draftReads(), beforeOpen + 1, 'a matching initial board does not revisit the roster');
      if (trigger === 'disclosure reopen') {
        await summary.click();
        await expect(tools).not.toHaveAttribute('open', '');
      } else {
        const history = tools.getByText('Pick history (0)', {exact:true});
        await history.focus();
        const beforePoll = draftReads();
        await w.clock.fastForward(30_000);
        await expect.poll(draftReads).toBe(beforePoll + 1);
        await expect(history).toBeFocused();
      }
    }
    assert.deepEqual(await w.evaluate(() => window.draftChanges), [], 'mount and unchanged polls are not changes');

    await b.getByLabel('Choose player', {exact:true}).selectOption(last);
    await b.getByRole('button', {name:'Confirm pick',exact:true}).click();
    await expect(b.locator('#cupTeamRosters [data-roster-side="cardinal"] [data-roster-count]')).toHaveText('2 players');
    assert.equal((await f.read(white)).status, 'complete');
    await expect(blueTeam.locator('[data-roster-count]')).toHaveText('1 player');
    const beforeChange = draftReads(), beforeCalls = waiting.rpcs.length;
    if (trigger === 'Refresh') await tools.getByRole('button', {name:'Refresh',exact:true}).click();
    else if (trigger === '30-second poll') await w.clock.fastForward(30_000);
    else await summary.click();

    // Both surfaces must settle on this Cup view, without navigation, a tab-return event or a reload.
    await expect.poll(async () => ({
      blue:await blueTeam.locator('[data-roster-count]').textContent(),
      captainPanel:await tools.isVisible(), turn:await tools.locator('.draft-turn').allTextContents(),
    })).toEqual({ blue:'2 players', captainPanel:false, turn:[] });
    await expect(blueTeam.locator('.cup-roster-name')).toHaveText(['Golfer 1','Golfer 3']);
    assert.deepEqual(await w.evaluate(() => window.draftChanges),
      trigger === 'first disclosure open' ? [] : [{tournamentId:f.tournament,version:2}], 'only board-local changes are broadcast');
    assert.equal(draftReads(), beforeChange + 2, 'one board read and one independent roster verification');
    assert.ok(waiting.rpcs.slice(beforeCalls).every(name => ['get_captain_draft','is_tournament_admin'].includes(name)));
    await w.clock.fastForward(90_000);
    assert.equal(draftReads(), beforeChange + 2, 'the finished draft does not poll');
    assert.equal(waiting.loads(), 1);
  });
}

test('a first successful board read after an offline open reconciles same-version roster changes', async t => {
  const [blue,white,last] = f.golfers;
  await f.as(f.organizer, "select public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating')", [f.tournament,blue,white,[last]]);
  let offline = false, holdRead = 0;
  const release = Promise.withResolvers();
  const {page,rpcs} = await openMember(t, blue, {beforeDraftRead() {
    if (offline) throw new Error('Draft read offline');
    if (holdRead && --holdRead === 0) return release.promise;
  }});
  await nav(page, 'Cup');
  const tools = page.locator('#cupCaptainTools'), summary = tools.locator(':scope > summary');
  const names = side => page.locator(`#cupTeamRosters [data-roster-side="${side}"] .cup-roster-name`);
  const draftReads = () => rpcs.filter(name => name === 'get_captain_draft').length;
  await expect(names('silver')).toHaveText(['Golfer 2','Roster guest']);
  offline = true; await summary.click();
  await expect(tools.getByRole('status')).toHaveText('Draft read offline');
  offline = false;

  await f.as(f.spectator, 'update public.profiles set display_name=$2 where id=$1', [f.spectator,'Visiting golfer']);
  let before = draftReads();
  const refresh = tools.getByRole('button', {name:'Refresh',exact:true});
  holdRead = 2; // Let the board see the rename but hold the independent roster verification.
  try {
    await refresh.click();
    await expect.poll(draftReads).toBe(before + 2);
    await expect(names('silver')).toHaveText(['Golfer 2','Roster guest']);
    await refresh.click();
    await expect(tools.getByRole('status')).toBeEmpty();
    assert.equal(draftReads(), before + 3, 'unchanged Refresh does not duplicate the pending verification');
  } finally { release.resolve(); }
  await expect(names('silver')).toHaveText(['Golfer 2','Visiting golfer']);

  const choose = tools.getByLabel('Choose player', {exact:true});
  await choose.selectOption(last);
  await summary.click();
  await f.as(f.organizer, "select public.set_tournament_member_team($1,$2,'cardinal')", [f.tournament,f.spectator]);
  assert.equal((await f.read(blue)).version, 1, 'neither the rename nor the reassignment was a draft pick');
  before = draftReads();
  await summary.click();
  await expect(names('cardinal')).toHaveText(['Golfer 1','Visiting golfer']);
  await expect(names('silver')).toHaveText(['Golfer 2']);
  await expect(choose).toHaveValue(last);
  assert.equal(draftReads(), before + 2, 'reopening checks once without remounting or saving the pending pick');
  assert.ok(!rpcs.includes('pick_captain_draft'));
});

test('a mounted captain recovering from a failed read distinguishes an unchanged draft from a remote early close', async t => {
  const [blue,white,last] = f.golfers;
  await f.as(f.organizer, "select public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating')", [f.tournament,blue,white,[last]]);
  let fail = false;
  const {page,reads} = await openMember(t, blue, {beforeDraftRead() { if (fail) throw new Error('Draft read offline'); }});
  await nav(page, 'Cup'); await trackDraftChanges(page);
  const tools = page.locator('#cupCaptainTools'), refresh = tools.getByRole('button', {name:'Refresh',exact:true});
  await tools.locator(':scope > summary').click();
  const choose = tools.getByLabel('Choose player', {exact:true});
  await choose.selectOption(last); await choose.focus();
  const before = reads.length;
  await refresh.evaluate(button => button.click()); // Read without moving the focus from the dirty form.
  await expect.poll(() => reads.length).toBe(before + 1);
  await expect(tools.getByRole('status')).toBeEmpty();
  await expect(choose).toBeFocused(); await expect(choose).toHaveValue(last);

  async function loseRead() {
    fail = true; await refresh.click();
    await expect(tools.getByRole('status')).toHaveText('Draft read offline');
    await expect(choose).toHaveCount(0); // No stale pick controls while unavailable.
    fail = false;
  }
  await loseRead(); await refresh.click(); await expect(choose).toHaveValue(last);
  await loseRead();
  assert.deepEqual(await page.evaluate(() => window.draftChanges), [], 'failures and unchanged recovery are not changes');
  const [{value}] = await f.as(f.organizer, 'select public.close_captain_draft($1,1) as value', [f.tournament]);
  assert.equal(value.status, 'closed');
  await refresh.click();
  await expect(tools).toBeHidden();
  await expect(page.locator('#cupTeamRosters [data-roster-side="cardinal"] .cup-roster-name')).toHaveText(['Golfer 1']);
  assert.deepEqual(await page.evaluate(() => window.draftChanges), [{tournamentId:f.tournament,version:value.version}]);
});

test('captain and already signed-in teammate see the persisted pick on returning to Players or Home without losing edits', async t => {
  const [blue,white,third,fourth] = f.golfers;
  await f.as(f.organizer, "select public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating')", [f.tournament,blue,white,[third,fourth]]);
  const captain = await openMember(t, blue), member = await openMember(t, third);
  const c = captain.page, m = member.page;
  await nav(c, 'More');
  await expect(card(c, 'Golfer 3')).toContainText('Unassigned · Player');
  await expect(card(c, 'Golfer 3').locator('img')).toHaveAttribute('src', photo);
  const reminders = c.locator('[name="remindersEnabled"]');
  await reminders.uncheck();
  await expect(m.locator('#homeTeam')).toHaveText('Unassigned');
  await nav(m, 'Play');
  await m.locator('#courseSelect').selectOption('course');
  await m.locator('#teeSelect').selectOption('tee');
  await m.getByLabel('Hole 1 gross score', {exact:true}).fill('6');

  await nav(m, 'Cup');
  const teams = m.getByRole('region', {name:'Team Rosters',exact:true});
  const names = (container, side) => container.locator(`[data-roster-side="${side}"] .cup-roster-name`);
  await expect(names(teams, 'cardinal')).toHaveText(['Golfer 1']);
  await expect(names(teams, 'silver')).toHaveText(['Golfer 2', 'Roster guest']);
  await expect(teams.locator('.cup-roster-captain')).toHaveCount(2);
  await expect(m.locator('[data-competition-member="draft"]')).toBeHidden();
  await expect(teams.getByText('Golfer 3', {exact:true})).toHaveCount(0);

  const started=Promise.withResolvers(), release=Promise.withResolvers();
  const opposing=await openMember(t, white, {beforePick:()=>{ started.resolve(); return release.promise; }});
  const w=opposing.page, whiteTools=w.locator('#cupCaptainTools');
  await nav(w,'Cup'); await whiteTools.locator(':scope > summary').click();
  await expect(whiteTools.locator('.draft-turn')).toHaveText("Pick 1: Blue's turn.");
  await nav(c, 'Cup');
  await c.locator('[data-competition-member="draft"] summary').first().click();
  await c.getByLabel('Choose player', {exact:true}).selectOption(third);
  await c.getByRole('button', {name:'Confirm pick',exact:true}).click();
  await expect(c.getByText(/Pick 2: White/)).toBeVisible();
  assert.deepEqual(await f.as(blue, 'select team from public.tournament_memberships where tournament_id=$1 and user_id=$2', [f.tournament,third]), [{team:'cardinal'}]);

  await expect(names(c.locator('#cupTeamRosters'), 'cardinal')).toHaveText(['Golfer 1','Golfer 3']);
  await whiteTools.getByRole('button', {name:'Refresh',exact:true}).click();
  await expect(whiteTools.getByLabel('Choose player', {exact:true})).toBeVisible();
  await expect(names(w.locator('#cupTeamRosters'), 'cardinal')).toHaveText(['Golfer 1','Golfer 3']);
  await m.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(names(teams, 'cardinal')).toHaveText(['Golfer 1','Golfer 3']);
  await expect(teams.locator('[data-roster-side="cardinal"] [data-roster-count]')).toHaveText('2 players');
  await expect(m.locator('[data-competition-member="draft"]')).toBeHidden();

  await nav(c, 'More');
  await expect(card(c, 'Golfer 3')).toContainText('Blue · Player', {timeout:1800});
  await expect(card(c, 'Golfer 4')).toContainText('Unassigned · Player');
  await expect(card(c, 'Golfer 3').locator('img')).toHaveAttribute('src', photo);
  await expect(reminders).not.toBeChecked();
  await nav(m, 'Home'); // This member never opened the draft or received its change event.
  await expect(m.locator('#homeTeam')).toHaveText('Blue', {timeout:1800});
  await nav(m, 'More');
  await expect(m.locator('#playersList .is-you')).toContainText('Blue · Player');
  await expect(m.locator('#playersList .is-you img')).toHaveAttribute('src', photo);
  await nav(m, 'Play');
  await expect(m.getByLabel('Hole 1 gross score', {exact:true})).toHaveValue('6');
  assert.deepEqual([captain.loads(),member.loads()], [1,1], 'no page reload or whole-dashboard refetch');

  // The other captain can leave the draft before their own pick commits. A
  // completed, pre-pick roster read must not leave the now-visible directory stale.
  await w.getByLabel('Choose player',{exact:true}).selectOption(fourth);
  await w.getByRole('button',{name:'Confirm pick',exact:true}).click(); await started.promise;
  const before=opposing.reads.length;
  await nav(w,'More'); await expect.poll(()=>opposing.reads.length).toBeGreaterThan(before);
  await expect(card(w,'Golfer 4')).toContainText('Unassigned · Player');
  release.resolve();
  await expect(card(w,'Golfer 4')).toContainText('White · Player');
  assert.deepEqual(await own(fourth).then(rows=>rows.map(m=>m.team)), ['silver']);
  assert.equal(opposing.loads(),1);
});

test('returning to the already-open Home tab updates teams without polling the roster or touching an open profile', async t => {
  const {page,reads,loads,accessReads} = await openMember(t, f.spectator, {clock:true});
  await expect(page.locator('#homeTeam')).toHaveText('White');
  await page.getByRole('button', {name:'Edit profile'}).click();
  const name = page.locator('#profileDisplayName'), handicap = page.locator('#profileHandicap');
  await name.fill('Not submitted');
  await handicap.fill('14.2');
  await f.as(f.organizer, "select public.set_tournament_member_team($1,$2,'cardinal')", [f.tournament,f.spectator]);
  const before = reads.length, beforeAccess=accessReads();
  await page.clock.fastForward(90_000);
  await expect.poll(accessReads).toBeGreaterThan(beforeAccess);
  assert.equal(reads.length, before, 'the periodic access check must not poll the roster');
  // Headless Chrome keeps all pages foregrounded. Deliver the tab-return signal
  // while the actual profile dialog and its unsaved fields remain on screen.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.locator('#homeTeam')).toHaveText('Blue', {timeout:1800});
  await expect(page.locator('#profileSetupDialog')).toBeVisible();
  await expect(name).toHaveValue('Not submitted');
  await expect(handicap).toHaveValue('14.2');
  await expect(handicap).toBeFocused();
  assert.equal(loads(), 1);
});

test('a tab return behind the approval gate does not fetch or expose an active roster', async t => {
  const {page,reads,accessReads} = await openMember(t, f.pending, {pending:true});
  const before=accessReads();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(accessReads).toBeGreaterThan(before);
  assert.deepEqual(reads, []);
  await expect(page.locator('#dashboardView')).toBeHidden();
  await expect(page.locator('#playersList article')).toHaveCount(0);
  await expect(page.locator('#cupTeamRosters .cup-roster-name')).toHaveCount(0);
});
