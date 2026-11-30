import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { applyLedger, edition, event, ledgerFixture, result } from '../scripts/e2e/competition-ledger-fixture.mjs';

const root = new URL('../', import.meta.url);
const origin = 'http://127.0.0.1';
const anchors = {
  members: '#membershipManagement', matches: '#matchPlanForm', scramble: '#texasScrambleForm',
  scorecards: '#resultFinalizationForm, #resultMatch', completion: '#tournamentCompletionForm',
  rules: '#ruleForm', commentary: '#commentarySettingsForm', legacy: '.legacy-workspace', courses: '#courseForm',
  draft: '[data-competition-admin="draft"]', pairs: '[data-competition-admin="pairs"]', skills: '[data-competition-admin="skills"]',
  friday: '[data-competition-admin="friday"]', attention: '[data-competition-admin="attention"]',
};
const apiSource = await readFile(new URL('src/supabase.js', root), 'utf8');
const apiStub = [...apiSource.matchAll(/^export (?:async )?function (\w+)\(/gm)]
  .map(([, name]) => `export const ${name} = (...args) => window.testApi('${name}', ...args);`).join('\n');
const emptyData = { memberships: [], matches: [], courses: [], scrambleSessions: [], settings: [], commentaries: [],
  rounds: [], resultAudits: [], legacyEditions: [], rules: [] };

let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome' }); });
after(async () => { await browser?.close(); });

// Use the real page, styles, Admin access gate and form handlers. All data is local and disposable.
async function visit(t, { width = 390, query = '', api = {}, skipChooser = false } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: width < 600, serviceWorkers: 'block' });
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const data = { ...emptyData, tournaments: [{ id: 'cup', name: 'Cup', edition_year: 2027, status: 'open' }] };
  const boundary = {
    getCurrentSession: () => ({ user: { id: 'organizer' } }),
    loadPlayerData: () => ({ profile: { role: 'admin' }, memberships: [] }),
    loadAdminData: () => data,
    loadMembershipRosterData: () => ({ tournaments: data.tournaments, memberships: [] }),
    editionAuthority: args => { assert.deepEqual(args, { target_tournament_id: 'cup' }); return { data: true }; },
    ...api,
  };
  await page.exposeFunction('testApi', (name, ...args) => boundary[name](...args));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    // Use the real completion client; replace only its SDK transport with a local fixture.
    if (api.competitionSummary && url.pathname === '/admin.html') return readFile(new URL('admin.html', root), 'utf8').then(html =>
      route.fulfill({ contentType: 'text/html', body: html.replace('</head>', '<script type="importmap">{"imports":{"https://esm.sh/@supabase/supabase-js@2":"/test-sdk.js"}}</script></head>') }));
    if (api.competitionSummary && url.pathname === '/src/config.js') return route.fulfill({ contentType: 'text/javascript', body:
      `export const SUPABASE_URL='http://127.0.0.1', SUPABASE_PUBLISHABLE_KEY='local-fixture', hasSupabaseConfig=()=>true;` });
    if (url.pathname === '/test-sdk.js') return route.fulfill({ contentType: 'text/javascript', body: `export const createClient = () => ({
        rpc: (name,args) => name==='is_tournament_admin' ? window.testApi('editionAuthority',args) : window.testApi('competitionSummary',name,args),
        from(table){const q={table,filters:{}};return {select(cols){q.cols=cols;return this;},eq(col,val){q.filters[col]=val;return this;},
          maybeSingle(){return window.testApi('competitionRows',q);}, order(key){q.order=key;return window.testApi('competitionRows',q);}, limit(n){q.limit=n;return window.testApi('competitionRows',q);}};}
      });` });
    if (url.pathname === '/src/supabase.js' && !url.searchParams.has('real')) return route.fulfill({ contentType: 'text/javascript', body: api.competitionSummary
      ? apiStub.replace(/^export const (getSupabase|completeTournamentArchive) = .*?;$/gm, '') + `\nexport { getSupabase, completeTournamentArchive } from './supabase.js?real';` : apiStub });
    if (skipChooser && url.pathname === '/src/admin-workspaces.js') return route.abort();
    if (!/^\/(admin\.html|[\w-]+\.css|src\/[\w-]+\.js|assets\/icon\.svg)$/.test(url.pathname)) return route.abort();
    return route.fulfill({ path: fileURLToPath(new URL(`.${url.pathname}`, root)) });
  });
  await page.goto(`${origin}/admin.html${query}`);
  return page;
}

const layout = page => page.evaluate(anchors => {
  const root = document.querySelector('#adminContent');
  const panels = Object.entries(anchors).filter(([, selector]) => root.querySelector(selector).closest('.admin-panel').checkVisibility());
  return { tools: panels.map(([key]) => key), grid: root.querySelector('#ruleForm').closest('.admin-grid').checkVisibility(),
    width: Math.max(document.body.scrollWidth, document.documentElement.scrollWidth), height: document.documentElement.scrollHeight };
}, anchors);

const homeTitles = ['Scorecards', 'Players & teams', 'Rounds & pairings', 'Tournament tools'];

// Only fixture/transport faults are synthetic. Authority, totals, publication, replay and RLS use the migrated SQL under the caller's role.
async function finishFixture(t) {
  const f = await ledgerFixture(); t.after(() => f.db.close());
  await applyLedger(f.db);
  const own = await edition(f, 2095), other = await edition(f, 2096);
  for (const [id, year] of [[own, 2095], [other, 2096]]) {
    await f.db.query("insert into public.legacy_editions(edition_year,venue,destination,status,published) values ($1,'Test venue','Test destination','planned',false)", [year]);
    await event(f.db, 'skills', id, true); await result(f.db, 'skills', id, 1, 'Putting', 'First: Sam', 1, 0);
  }
  const role = (id, value) => f.db.query('update public.tournament_memberships set role=$3 where tournament_id=$1 and user_id=$2', [id, f.white, value]);
  await role(other, 'player');
  const archives = [], checks = [];
  const tournamentsFor = actor => f.as(actor,'select id,name,status,edition_year from public.tournaments where id in ($1,$2) order by edition_year',[own,other]);
  const archive = async (actor, id) => (await f.as(actor, 'select to_jsonb(public.complete_tournament_archive(target_tournament_id => $1)) as row', [id]))[0].row;
  const apiFor = (actor, faults = {}) => ({
    getCurrentSession: () => ({ user: { id: actor } }),
    loadPlayerData: async () => ({ profile: (await f.as(actor, 'select role from public.profiles where id=$1', [actor]))[0],
      memberships: await f.as(actor, 'select tournament_id,role,status from public.tournament_memberships where user_id=$1', [actor]) }),
    loadMembershipRosterData: async () => ({ tournaments: await tournamentsFor(actor), memberships: [] }),
    loadAdminData: async () => ({ ...emptyData, tournaments: await tournamentsFor(actor),
      legacyEditions: await f.as(actor,'select * from public.legacy_editions where edition_year in (2095,2096)') }),
    editionAuthority: async args => {
      assert.deepEqual(Object.keys(args), ['target_tournament_id']); checks.push(args.target_tournament_id);
      return faults.authority?.() ?? { data: (await f.as(actor, 'select public.is_tournament_admin(target_tournament_id => $1) as allowed', [args.target_tournament_id]))[0].allowed };
    },
    competitionRows: async q => {
      const fault = faults.readback?.(q); if (fault) return fault;
      if (q.table === 'tournaments') {
        assert.deepEqual(Object.keys(q.filters), ['id']);
        return { data: (await f.as(actor, 'select id,status,edition_year from public.tournaments where id=$1', [q.filters.id]))[0] ?? null };
      }
      assert.equal(q.table, 'legacy_editions'); assert.deepEqual(Object.keys(q.filters), ['source_tournament_id']);
      return { data: (await f.as(actor, `select e.*,(select jsonb_agg(r) from public.legacy_results r where r.edition_id=e.id) as legacy_results
        from public.legacy_editions e where source_tournament_id=$1`, [q.filters.source_tournament_id]))[0] ?? null };
    },
    competitionSummary: async (method, args) => {
      assert.deepEqual(Object.keys(args), ['target_tournament_id']); const id = args.target_tournament_id;
      if (method === 'get_competition_totals') return { data: (await f.as(actor, 'select public.get_competition_totals(target_tournament_id => $1) as v', [id]))[0].v };
      assert.equal(method, 'complete_tournament_archive'); archives.push(id);
      try { const row = await archive(actor, id); return faults.reply?.(row) ?? { data: row }; }
      catch (e) { return { error: { code: e.code, message: e.message } }; }
    },
  });
  return { f, own, other, role, archive, apiFor, archives, checks };
}

test('Finish binds Publish and completed replay to current authority for the selected edition, including at the click', async t => {
  const { f, own, other, role, archive, apiFor, archives, checks } = await finishFixture(t);
  const faults = {}, api = apiFor(f.white, faults);
  assert.deepEqual((await api.loadAdminData()).legacyEditions, [], 'an edition organizer cannot read either unpublished archive');
  const page = await visit(t, { query: '?tool=completion', api });
  const select = page.locator('#completionTournament'), phrase = page.locator('#completionConfirmation');
  const button = page.locator('#tournamentCompletionForm [type=submit]');
  await select.selectOption(own); await phrase.fill('COMPLETE 2095 HEREFORD CUP'); await expect(button).toBeEnabled();
  await select.selectOption(other); await phrase.fill('COMPLETE 2096 HEREFORD CUP');
  await expect(page.locator('#completionReadiness')).not.toContainText('Checking');
  assert.equal(await button.isDisabled(), true, 'organizing the first edition must not enable Publish in the second');
  await archive(f.admin, other); await page.reload();
  await select.selectOption(other); await phrase.fill('COMPLETE 2096 HEREFORD CUP');
  await expect(button).toHaveText('Verify completed archive'); await expect(page.locator('#completionReadiness')).not.toContainText('Checking');
  assert.equal(await button.isDisabled(), true, 'a visible published archive must not enable organizer replay');
  await select.selectOption(own); await phrase.fill('COMPLETE 2095 HEREFORD CUP'); await expect(button).toBeEnabled();
  for (const reply of [{ data: null }, { data: true, error: { message: 'Unavailable' } }]) {
    faults.authority = () => reply; await page.locator('#refreshCompetitionReadiness').click();
    await expect(page.locator('#completionReadiness')).toContainText('Organizer access could not be verified'); await expect(button).toBeDisabled();
  }
  delete faults.authority; await page.locator('#refreshCompetitionReadiness').click(); await expect(button).toBeEnabled();
  await role(own, 'player'); await button.click();
  await expect(button).toBeDisabled(); await expect(page.locator('#completionMessage')).toContainText(/administrator|organizer/i);
  assert.deepEqual(archives, []); assert.ok(checks.includes(own) && checks.includes(other));
});

test('a publication receipt survives a failed readback and still permits a deliberate completed replay', async t => {
  const { f, own, apiFor, archives, role } = await finishFixture(t);
  let offline = false;
  const api = apiFor(f.white, { reply: row => { offline = true; return { data: row }; },
    readback: () => offline && { error: { message: 'Read unavailable' } } });
  const initial = api.loadAdminData;
  api.loadAdminData = () => { if (offline) throw new Error('Read unavailable'); return initial(); };
  const page = await visit(t, { query: '?tool=completion', api });
  const phrase = page.locator('#completionConfirmation'), button = page.locator('#tournamentCompletionForm [type=submit]');
  const message = page.locator('#completionMessage');
  await phrase.fill('COMPLETE 2095 HEREFORD CUP'); await button.click();
  await expect(message).toContainText(/published.*refresh/i, { timeout: 1500 });
  await expect(button).toHaveText('Verify completed archive'); await expect(button).toBeDisabled(); await expect(phrase).toHaveValue('');
  const published = await f.as(f.white, 'select id,published,status from public.legacy_editions where source_tournament_id=$1', [own]);
  assert.equal(published.length, 1); assert.equal(published[0].published, true); assert.equal(published[0].status, 'completed');
  offline = false; await page.locator('#refreshCompetitionReadiness').click();
  await expect(message).toHaveText('Tournament completed and Past Trips published.');
  await phrase.fill('COMPLETE 2095 HEREFORD CUP'); await button.click();
  await expect(message).toContainText('Completed tournament archive verified without changes.');
  assert.deepEqual(archives, [own, own]);
  await phrase.fill('COMPLETE 2095 HEREFORD CUP'); await expect(button).toBeEnabled(); await role(own, 'player');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(button).toBeDisabled({ timeout: 1500 });
  await expect(page.locator('#completionReadiness')).toContainText(/administrator/);
});

test('a late wrong-edition receipt never changes another selection; lost and mismatched replies require exact publication readback', async t => {
  const { f, own, other, apiFor, archives } = await finishFixture(t);
  const waiting = Promise.withResolvers(), release = Promise.withResolvers();
  let badRead = true;
  const api = apiFor(f.admin, {
    reply: async row => {
      if (row.source_tournament_id === other) return { error: { message: 'Connection closed' } };
      waiting.resolve(); await release.promise; return { data: { ...row, source_tournament_id: other } };
    },
    readback: q => badRead && q.table === 'legacy_editions' && { data: { id: 'mismatch', source_tournament_id: other,
      edition_year: 2096, status: 'completed', published: true } },
  });
  const page = await visit(t, { query: '?tool=completion', api });
  const select = page.locator('#completionTournament'), phrase = page.locator('#completionConfirmation');
  const button = page.locator('#tournamentCompletionForm [type=submit]'), message = page.locator('#completionMessage');
  await phrase.fill('COMPLETE 2095 HEREFORD CUP'); await button.click(); await waiting.promise;
  await select.selectOption(other); await phrase.fill('COMPLETE 2096 HEREFORD CUP'); release.resolve();
  await expect(button).toBeEnabled(); await expect(phrase).toHaveValue('COMPLETE 2096 HEREFORD CUP'); await expect(message).toBeEmpty();
  await button.click(); await expect(message).toContainText(/may have|not confirmed/i, { timeout: 1500 });
  await phrase.fill('COMPLETE 2096 HEREFORD CUP'); await expect(button).toBeDisabled(); await phrase.press('Enter');
  await select.selectOption(own); await phrase.fill('COMPLETE 2095 HEREFORD CUP');
  await expect(page.locator('#completionReadiness')).not.toContainText('Checking'); await expect(button).toBeDisabled();
  await expect(message).toContainText(/refresh/i); await phrase.press('Enter');
  assert.deepEqual(archives, [own, other], 'no blind retries');
  badRead = false; await page.locator('#refreshCompetitionReadiness').click();
  await expect(button).toHaveText('Verify completed archive'); await expect(message).toContainText(/published|publication confirmed/i);
  await expect(phrase).toHaveValue('');
  await select.selectOption(other); await expect(button).toHaveText('Verify completed archive');
  assert.deepEqual(archives, [own, other], 'readback alone recovers both publications');
});

test('a receipt with another visible archive ID cannot overwrite that edition when the target plan was hidden', async t => {
  const { f, other, archive, apiFor } = await finishFixture(t);
  const existing = await archive(f.admin, other);
  const page = await visit(t, { query: '?tool=completion', api: apiFor(f.white, { reply: row => ({ data: { ...row, id: existing.id } }) }) });
  await page.locator('#completionConfirmation').fill('COMPLETE 2095 HEREFORD CUP'); await page.locator('#tournamentCompletionForm [type=submit]').click();
  await expect(page.locator('#completionMessage')).toContainText(/may have|not confirmed/i, { timeout: 1500 });
  await page.selectOption('#adminTool', 'legacy'); await page.selectOption('#legacyEditionSelect', existing.id);
  await expect(page.locator('#legacyEditionForm [name=year]')).toHaveValue('2096');
});

test('a definite database refusal is retryable; an interrupted submission must first read back the unchanged edition', async t => {
  const { f, own, apiFor, archives } = await finishFixture(t);
  await f.db.query('delete from public.legacy_editions where edition_year=2095 and not published');
  const api = apiFor(f.white); let interrupt = false;
  const rpc = api.competitionSummary;
  api.competitionSummary = (name, args) => interrupt && name === 'complete_tournament_archive' ? { data: null } : rpc(name, args);
  const page = await visit(t, { query: '?tool=completion', api });
  const phrase = page.locator('#completionConfirmation'), button = page.locator('#tournamentCompletionForm [type=submit]'), message = page.locator('#completionMessage');
  await phrase.fill('COMPLETE 2095 HEREFORD CUP'); await button.click();
  await expect(message).toContainText(/planned Past Trips edition/i); await expect(button).toBeEnabled();
  await f.db.query("insert into public.legacy_editions(edition_year,venue,destination,status,published) values (2095,'Fixture','Fixture','planned',false)");
  interrupt = true; await button.click(); await expect(message).toContainText(/may have|not confirmed/i, { timeout: 1500 });
  await phrase.fill('COMPLETE 2095 HEREFORD CUP'); await expect(button).toBeDisabled();
  interrupt = false; await page.locator('#refreshCompetitionReadiness').click(); await expect(message).toContainText(/not published|no published archive/i);
  await expect(phrase).toHaveValue(''); await expect(button).toBeDisabled(); await phrase.fill('COMPLETE 2095 HEREFORD CUP'); await button.click();
  await expect(message).toHaveText('Tournament completed and Past Trips published.'); assert.deepEqual(archives, [own, own]);
});

test('Finish tournament reads the selected edition’s outstanding pair and skills events before allowing publication', async t => {
  let pending = 1;
  let fail = false;
  const page = await visit(t, { query: '?tool=completion', api: {
    competitionSummary: (method, args) => {
      assert.equal(method, 'get_competition_totals'); assert.deepEqual(args, { target_tournament_id: 'cup' });
      return fail ? { error: { message: 'Unavailable' } } : { data: { event_count: 2, pending_count: pending, blue: 1.5, white: .5 } };
    },
  } });
  const submit = page.locator('#tournamentCompletionForm button[type=submit]');
  await expect(page.locator('#completionReadiness')).toContainText('1 competition', { timeout: 1250 });
  await page.locator('#completionConfirmation').fill('COMPLETE 2027 HEREFORD CUP');
  await expect(submit).toBeDisabled();
  pending = 0;
  await page.locator('#refreshCompetitionReadiness').click();
  await expect(page.locator('#completionReadiness')).toContainText('2 competition events are final');
  await expect(submit).toBeEnabled();
  fail = true;
  await page.locator('#refreshCompetitionReadiness').click();
  await expect(page.locator('#completionReadiness')).toContainText('could not be verified');
  await expect(submit).toBeDisabled();
});

test('a reopened pair planner refreshes drafted partners and removes a demoted organizer’s open editor', async t => {
  let drafted=false, organizer=true;
  const page=await visit(t,{query:'?tool=pairs',api:{
    editionAuthority:args=>{assert.deepEqual(args,{target_tournament_id:'cup'});return {data:organizer};},
    competitionSummary:(name,args)=>{assert.equal(name,'get_pair_scramble_cards');assert.deepEqual(args,{p_tournament_id:'cup'});return {data:[]};},
    competitionRows:q=>{if(q.table==='tournaments'){assert.deepEqual(q.filters,{id:'cup'});return {data:{id:'cup',status:'open'}};}
      if(q.table==='legacy_editions'){assert.deepEqual(q.filters,{source_tournament_id:'cup'});return {data:null};}
      assert.equal(q.table,'tournament_memberships');assert.deepEqual(q.filters,{tournament_id:'cup',status:'active'});
      return {data:['A','B','C','D'].map((name,i)=>({user_id:name,status:'active',role:'player',team:drafted?(i<2?'cardinal':'silver'):null,profiles:{display_name:name,handicap_index:4}}))};},
  }});
  const tool=page.locator('[data-competition-slot=pairs]');
  await expect(tool.getByRole('button',{name:'New match'})).toBeVisible();
  await page.locator('#adminBack').click(); drafted=true;
  await page.locator('#adminSectionLinks').getByRole('link',{name:'2v2 Scramble',exact:true}).click();
  await tool.getByRole('button',{name:'New match'}).click();
  await expect(tool.locator('[name=blue1] option')).toHaveText(['Choose a partner','A','B'],{timeout:1500});
  await expect(tool.locator('[name=white1] option')).toHaveText(['Choose a partner','C','D']);
  await page.locator('#adminBack').click(); organizer=false;
  await page.locator('#adminSectionLinks').getByRole('link',{name:'2v2 Scramble',exact:true}).click();
  await expect(tool.locator('[data-pair-plan]')).toHaveCount(0, {timeout: 1500});
  await expect(tool.locator('[data-pair-status]')).toContainText(/administrator/);
});

test('finish distinguishes an exhibition-only edition from a real tied nine awarding zero points', async t=>{
  let hasPair=false;
  const page=await visit(t,{query:'?tool=completion',api:{
    competitionSummary:()=>({data:{event_count:1,pending_count:0,blue:0,white:0}}),
    competitionRows:q=>{assert.deepEqual(q.filters,{tournament_id:'cup'});assert.equal(q.limit,1);assert.equal(q.cols,'source_id');
      assert.ok(['pair_scramble_cup_rows','skills_cup_rows'].includes(q.table));return {data:hasPair && q.table==='pair_scramble_cup_rows'?[{source_id:'nine'}]:[]};},
  }});
  const submit=page.locator('#tournamentCompletionForm button[type=submit]');
  await page.locator('#completionConfirmation').fill('COMPLETE 2027 HEREFORD CUP');
  await expect(page.locator('#completionReadiness')).toContainText('No confirmed Cup results',{timeout:1500});await expect(submit).toBeDisabled();
  hasPair=true; await page.locator('#refreshCompetitionReadiness').click(); await expect(submit).toBeEnabled();
});

test('Admin Home offers unfinished items without expanding the four sections; Friday pairings lives under Rounds',async t=>{
  const page=await visit(t), nav=page.locator('#adminSectionLinks');
  await expect(nav.getByRole('link')).toHaveCount(4);
  const shortcut=page.locator('#adminWorkspaceNav').getByRole('link',{name:'Needs attention',exact:true});
  await expect(shortcut).toBeVisible({timeout:1700});await shortcut.click();
  await expect(page.locator('[data-competition-admin="attention"]')).toBeVisible();
  await page.locator('#adminBack').click();await expect(nav.getByRole('link',{name:'Rounds & pairings',exact:true})).toBeVisible();
  await nav.getByRole('link',{name:'Rounds & pairings',exact:true}).click();
  await nav.getByRole('link',{name:'Build Friday pairings',exact:true}).click();
  await expect(page.locator('[data-competition-admin="friday"]')).toBeVisible();
});

const linkedEdition='10000000-0000-4000-8000-000000000001';
const firstGolfer='20000000-0000-4000-8000-000000000001', otherGolfer='20000000-0000-4000-8000-000000000002';
function linkedRosterApi(allowed=true) {
  const tournaments=[{id:'10000000-0000-4000-8000-000000000002',name:'Other year',edition_year:2098,status:'live'},
    {id:linkedEdition,name:'Selected edition',edition_year:2027,status:'open'}];
  const memberships=[firstGolfer,otherGolfer].map((id,i)=>({tournament_id:linkedEdition,user_id:id,status:'active',role:'player',team:'cardinal',profiles:{id,display_name:'Same name',handicap_index:i?null:7}}));
  return {loadAdminData:()=>({...emptyData,tournaments,memberships}),loadMembershipRosterData:()=>({tournaments,memberships}),
    competitionRows:q=>{assert.equal(q.table,'tournaments');assert.deepEqual(q.filters,{id:linkedEdition});return {data:tournaments[1]};},
    competitionSummary:()=>({data:null}),editionAuthority:a=>{assert.equal(a.target_tournament_id,linkedEdition);return {data:allowed};}};
}
test('a checklist link focuses the exact member handicap even with the same name and another live year',async t=>{
  const page=await visit(t,{query:`?tool=roster&edition=${linkedEdition}&member=${otherGolfer}`,api:linkedRosterApi()});
  const card=page.locator(`[data-member-id="${otherGolfer}"]`);
  await expect(card.locator('input[type=number]')).toBeFocused({timeout:1700});
  await expect(card.locator('input[type=number]')).toHaveValue('');
  await expect(page.locator(`[data-member-id="${firstGolfer}"] input[type=number]`)).toHaveValue('7');
  await page.locator('#adminBack').click();await expect(page).not.toHaveURL(/member=/);
  await expect(page.getByRole('navigation',{name:'Players & teams'})).toBeVisible();
});
test('an unfinished-match link opens only the intended scorecard when two editions use the same match name',async t=>{
  const api=linkedRosterApi(), data=api.loadAdminData(), otherEdition=data.tournaments.find(x=>x.id!==linkedEdition).id;
  const ids=['30000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000002'];
  data.matches=ids.map((id,i)=>({id,name:'Friday morning',tournament_id:i?linkedEdition:otherEdition,status:'live',format:'singles',scoring_mode:'gross',match_segments:[]}));
  data.rounds=ids.map((id,i)=>({id:`round-${i}`,match_id:id,user_id:otherGolfer,profiles:{display_name:'Same name'},scores:[{id:`score-${i}`,round_id:`round-${i}`,hole_number:1,gross_score:i?4:9}]}));
  api.loadAdminData=()=>data;
  const page=await visit(t,{query:`?tool=scorecards&edition=${linkedEdition}&match=${ids[1]}`,api});
  await expect(page.locator('#resultMatch')).toHaveValue(ids[1]);await expect(page.locator('#resultMatch')).toBeFocused();
  await expect(page.locator('#scorecardHoles')).toContainText('Gross 4');await expect(page.locator('#scorecardHoles')).not.toContainText('Gross 9');
  const wrong=await visit(t,{query:`?tool=scorecards&edition=${linkedEdition}&match=${ids[0]}`,api});
  await expect(wrong.locator('#adminStatus')).toContainText(/link is not available/i);await expect(wrong.locator('#adminContent')).toBeHidden();
});
test('stale or unauthorized checklist targets never open another golfer or an unrelated Admin workspace',async t=>{
  for(const [member,allowed] of [[otherGolfer,false],['20000000-0000-4000-8000-000000000099',true],['not-a-uuid',true]]) {
    const page=await visit(t,{query:`?tool=roster&edition=${linkedEdition}&member=${member}`,api:linkedRosterApi(allowed)});
    await expect(page.locator('#adminStatus')).toContainText(/link.*(unavailable|no longer|not available)/i,{timeout:1700});
    await expect(page.locator('#adminContent')).toBeHidden();
  }
});

test('new competition tools are separate destinations behind the unchanged Admin home', async t => {
  const page = await visit(t);
  const nav = page.locator('#adminSectionLinks');
  for (const [section, title, route] of [
    ['Players & teams', 'Captain draft', 'draft'],
    ['Rounds & pairings', '2v2 Scramble', 'pairs'],
    ['Tournament tools', 'Skills contests', 'skills'],
  ]) {
    await nav.getByRole('link', { name: section, exact: true }).click();
    const link = nav.getByRole('link', { name: title, exact: true });
    await expect(link).toHaveCount(1, { timeout: 1000 });
    await link.click();
    const panel = page.locator(`[data-competition-admin="${route}"]`);
    await expect(panel).toBeVisible();
    await expect(page.locator('#adminContent')).toHaveAttribute('data-admin-route', route);
    await page.locator('#adminBack').click();
    await expect(link).toBeFocused();
    await expect(panel).toBeHidden();
    await page.locator('#adminBack').click();
  }
  await expect(nav.getByRole('link')).toHaveCount(4);
});

for (const width of [320, 390, 1280]) {
  test(`the four-section Admin home opens without any forms at ${width}px`, async t => {
    const page = await visit(t, { width });
    await expect(page.locator('#adminContent')).toBeVisible();
    if (width === 320) await page.setViewportSize({ width, height: 568 });
    const home = page.getByRole('navigation', { name: 'Admin sections' });
    assert.deepEqual(await home.locator('a strong').allTextContents(), homeTitles);
    await expect(page.getByRole('heading', { name: 'Tournament Admin', exact: true })).toBeVisible();
    const current = await layout(page);
    assert.deepEqual(current.tools, [], 'do not open results, editors or another workspace on landing');
    assert.equal(current.grid, false, 'hidden tools leave no empty wrapper');
    await expect(page.locator('#adminTool')).toBeHidden();
    assert.equal(current.width, width);
    for (const title of homeTitles) {
      const link = home.getByRole('link', { name: title, exact: true });
      await expect(link).toBeInViewport({ ratio: 1 });
      assert.ok((await link.boundingBox()).height >= 44, 'each section is a touch target');
    }
  });
}

for (const width of [390, 1280]) {
  test(`all workspaces and the full view remain reachable at ${width}px`, async t => {
    const page = await visit(t, { width, query: '?tool=scorecards' });
    await expect(page.locator('#adminContent')).toBeVisible();
    const chooser = page.locator('#adminTool');
    const keys = Object.keys(anchors);
    const options = await chooser.locator('option').evaluateAll(options => options.map(option => option.value));
    assert.deepEqual(options, [...keys, 'requests', 'roster', 'all']);
    const compact = await layout(page);
    const overflowing = [];
    for (const key of options) {
      await chooser.selectOption(key);
      const current = await layout(page);
      assert.deepEqual(current.tools, key === 'all' ? keys : [['requests', 'roster'].includes(key) ? 'members' : key]);
      if (['requests', 'roster', 'members', 'all'].includes(key)) {
        assert.equal(await page.locator('#pendingMembers').isVisible(), key !== 'roster');
        assert.equal(await page.locator('#activeMemberSearch').isVisible(), key !== 'requests');
      }
      assert.equal(current.grid, ['rules', 'commentary', 'all'].includes(key));
      if (current.width > width) overflowing.push([key, current.width]);
    }
    const full = await layout(page);
    t.diagnostic(`Scorecards: ${compact.height}px; All tools: ${full.height}px`);
    assert.ok(compact.height < full.height / 2, 'the default no longer stacks the full page');
    assert.deepEqual(overflowing, [], 'no horizontal page overflow');
  });
}

test('each section points to its published tools and the Back link returns to the right section', async t => {
  const page = await visit(t);
  const nav = page.locator('#adminSectionLinks');
  const groups = {
    'Players & teams': [['Membership requests', '#pendingMembers'], ['Team roster', '#activeMemberSearch'], ['Captain draft', anchors.draft]],
    'Rounds & pairings': [['Match plans & pairings', '#matchPlanForm'], ['Build Friday pairings', anchors.friday], ['Texas Scramble lineups', '#texasScrambleForm'], ['2v2 Scramble', anchors.pairs], ['Courses & tees', '#courseForm']],
    'Tournament tools': [['Needs attention', anchors.attention], ['Skills contests', anchors.skills], ['Playing rules', '#ruleForm'], ['Match commentary', '#commentarySettingsForm'], ['Past Trips', '#legacyEditionPanel'], ['Finish tournament', '#tournamentCompletionForm']],
  };
  for (const [section, items] of Object.entries(groups)) {
    await nav.getByRole('link', { name: section, exact: true }).click();
    await expect(nav.locator('a strong')).toHaveText(items.map(([label]) => label));
    for (const [label, panel] of items) {
      const link = nav.getByRole('link', { name: label, exact: true });
      await link.click();
      await expect(page.locator(panel)).toBeVisible();
      await page.locator('#adminBack').click();
      await expect(link).toBeFocused();
    }
    await page.locator('#adminBack').click();
    await expect(nav.getByRole('link', { name: section, exact: true })).toBeFocused();
  }
});

test('a bookmarked tool opens after authorization, and switching preserves other URL state', async t => {
  const gate = Promise.withResolvers();
  const page = await visit(t, { query: '?ref=portal&tool=commentary#adminContent', api: { loadPlayerData: () => gate.promise } });
  await expect(page.locator('#adminContent')).toBeHidden();
  await expect(page.locator('#adminTool')).toBeHidden();
  gate.resolve({ profile: { role: 'player' }, memberships: [{ status: 'active', role: 'admin', tournament_id: 'cup' }] });
  const chooser = page.locator('#adminTool');
  await expect(chooser).toBeVisible();
  await expect(chooser).toHaveValue('commentary');
  assert.deepEqual((await layout(page)).tools, ['commentary']);
  await chooser.selectOption('all');
  const bookmark = new URL(page.url());
  assert.equal(bookmark.searchParams.get('tool'), 'all');
  assert.equal(bookmark.searchParams.get('ref'), 'portal');
  assert.equal(bookmark.hash, '#adminContent');
  await page.reload();
  await expect(chooser).toHaveValue('all');
  await expect(page.locator('#adminContent')).toBeVisible();
  assert.deepEqual((await layout(page)).tools, Object.keys(anchors));
});

test('unknown tool bookmarks fall back to the four-section home', async t => {
  const page = await visit(t, { query: '?tool=not-a-workspace' });
  await expect(page.locator('#adminContent')).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Admin sections' })).toBeVisible();
  assert.deepEqual((await layout(page)).tools, []);
});

test('section links, Back and Forward keep the actual form and the unsaved draft', async t => {
  const page = await visit(t, { query: '?ref=portal#adminContent' });
  const nav = page.locator('#adminSectionLinks');
  await nav.getByRole('link', { name: 'Tournament tools', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Tournament tools', exact: true })).toBeFocused();
  await nav.getByRole('link', { name: 'Playing rules', exact: true }).click();
  const title = page.locator('#ruleForm [name=title]');
  await title.fill('Draft survives navigation');
  const original = await title.elementHandle();
  const back = page.locator('#adminBack');
  await back.click();
  await expect(nav.getByRole('link', { name: 'Playing rules', exact: true })).toBeFocused();
  await nav.getByRole('link', { name: 'Match commentary', exact: true }).click();
  await expect(page.locator('#commentarySettingsForm')).toBeVisible();
  await page.goBack();
  await expect(nav.getByRole('link', { name: 'Match commentary', exact: true })).toBeFocused();
  await nav.getByRole('link', { name: 'Playing rules', exact: true }).click();
  await expect(title).toHaveValue('Draft survives navigation');
  assert.ok(await original.evaluate(node => node === document.querySelector('#ruleForm [name=title]')));
  await page.goBack();
  await expect(nav).toBeVisible();
  await page.goForward();
  await expect(title).toBeVisible();
  await expect(title).toHaveValue('Draft survives navigation');
  const url = new URL(page.url());
  assert.deepEqual([url.searchParams.get('tool'), url.searchParams.get('ref'), url.hash], ['rules', 'portal', '#adminContent']);
  await back.click();
  await back.click();
  await expect(nav.getByRole('link', { name: 'Tournament tools', exact: true })).toBeFocused();
  await nav.getByRole('link', { name: 'Scorecards', exact: true }).click();
  await expect(page.locator('#resultMatch')).toBeFocused();
  await expect(page.locator('#resultMatch')).toHaveValue('');
});

test('Players & teams shows a count only for real pending requests, without displaying names on home', async t => {
  const tournament = { id: 'cup', name: 'Cup', edition_year: 2027, status: 'open' };
  const data = { tournaments: [tournament], memberships: [{ user_id: 'pending1', tournament_id: 'cup',
    status: 'pending', role: 'player', profiles: { display_name: 'Test Applicant' } }], matches: [], courses: [],
    scrambleSessions: [], settings: [], commentaries: [], rounds: [], resultAudits: [], legacyEditions: [], rules: [] };
  const page = await visit(t, { api: { loadAdminData: () => data } });
  const list = page.locator('#adminSectionLinks');
  const players = list.getByRole('link', { name: 'Players & teams', exact: true });
  await expect(players).toHaveAccessibleDescription(/1 pending request\b/, { timeout: 1000 });
  await expect(list).not.toContainText('Test Applicant');
  await players.click();
  await list.getByRole('link', { name: 'Membership requests', exact: true }).click();
  await expect(page.locator('#pendingMembers')).toContainText('Test Applicant');
  await expect(page.locator('#activeMembers')).toBeHidden();
  await page.locator('#refreshMemberships').click();
  await expect(page.locator('#pendingMembers .membership-card')).toHaveCount(0);
  await page.locator('#adminBack').click();
  await list.getByRole('link', { name: 'Team roster', exact: true }).click();
  await expect(page.locator('#activeMemberSearch')).toBeVisible();
  await expect(page.locator('#pendingMembers')).toBeHidden();
  await page.locator('#adminBack').click();
  await page.locator('#adminBack').click();
  await expect(players).not.toHaveAccessibleDescription(/\d+ pending/);
});

test('switching keeps the original draft field and the selected Legacy tab mounted', async t => {
  const page = await visit(t, { query: '?tool=rules' });
  const chooser = page.locator('#adminTool');
  const title = page.locator('#ruleForm [name=title]');
  await title.fill('Unpublished local rule draft');
  const originalField = await title.elementHandle();

  await chooser.selectOption('legacy');
  const tabs = page.getByRole('tab');
  await expect(tabs).toHaveCount(3);
  for (const name of ['Edition details', 'Scores & results', 'Photos']) {
    await page.getByRole('tab', { name, exact: true }).click();
    await expect(page.getByRole('tabpanel', { name, exact: true })).toBeVisible();
    await expect(page.getByRole('tabpanel')).toHaveCount(1);
  }
  await chooser.selectOption('rules');
  await expect(title).toHaveValue('Unpublished local rule draft');
  assert.ok(await originalField.evaluate(input => input === document.querySelector('#ruleForm [name=title]')));
  await chooser.selectOption('legacy');
  await expect(page.getByRole('tab', { name: 'Photos' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tabpanel', { name: 'Photos' })).toBeVisible();
  assert.equal(new URL(page.url()).search, '?tool=legacy');
  assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
});

test('keyboard selection keeps focus on the chooser; the next Tab enters only the chosen workspace', async t => {
  const page = await visit(t, { width: 1280, query: '?tool=scorecards' });
  const chooser = page.locator('#adminTool');
  await expect(chooser).toBeVisible();
  await page.locator('#adminBack').focus();
  await page.keyboard.press('Tab');
  await expect(chooser).toBeFocused();
  await chooser.press('ArrowDown');
  await chooser.press('ArrowDown');
  await expect(chooser).toHaveValue('rules');
  await expect(chooser).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.locator('#ruleTournament')).toBeFocused();
});

for (const [name, api, status] of [
  ['signed-out visitor', { getCurrentSession: () => null }, /Sign in through the player portal/],
  ['ordinary member', { loadPlayerData: () => ({ profile: { role: 'player' }, memberships: [{ role: 'player', status: 'active' }] }) }, /limited to the tournament administrator/],
  ['pending administrator', { loadPlayerData: () => ({ profile: { role: 'player' }, memberships: [{ role: 'admin', status: 'pending' }] }) }, /limited to the tournament administrator/],
  ['failed Admin load', { loadAdminData: () => { throw new Error('Test data unavailable'); } }, /Test data unavailable/],
]) {
  test(`the ${name} cannot expose tools through a bookmark`, async t => {
    for (const width of [390, 1280]) {
      const page = await visit(t, { width, query: width === 390 ? '' : '?tool=all', api });
      await expect(page.locator('#adminStatus')).toContainText(status);
      await expect(page.locator('#adminContent')).toBeHidden();
      await expect(page.locator('#adminTool')).toBeHidden();
      await expect(page.locator('#adminSectionLinks')).toBeHidden();
      const current = await layout(page);
      assert.deepEqual(current.tools, []);
      assert.equal(current.width, width);
      await expect(page.getByRole('combobox')).toHaveCount(0);
    }
  });
}

test('the empty access status is already in the accessibility tree before a sign-in message arrives', async t => {
  const session = Promise.withResolvers();
  const page = await visit(t, { api: { getCurrentSession: () => session.promise } });
  const status = page.locator('#adminStatus');
  await expect(status).toHaveText('');
  const cdp = await page.context().newCDPSession(page);
  const { root } = await cdp.send('DOM.getDocument');
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#adminStatus' });
  const axStatus = async () => (await cdp.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false })).nodes[0];
  const before = await axStatus();
  assert.ok(!before.ignored && before.role?.value === 'status', 'keep the empty live region present for the first asynchronous message');
  assert.ok(await status.evaluate(el => el.getBoundingClientRect().height <= 1), 'the empty status should not reserve visible space');
  session.resolve(null);
  await expect(status).toBeVisible();
  await expect(status).toContainText('Sign in through the player portal first.');
  assert.ok(await status.evaluate(el => el.getBoundingClientRect().height > 1), 'show the message at its natural height');
  assert.equal((await axStatus()).role?.value, 'status');
  await expect(page.locator('#adminContent')).toBeHidden();
  await cdp.detach();
});

test('an authorized Admin retains the original full page if the chooser module is unavailable', async t => {
  const page = await visit(t, { skipChooser: true, query: '?tool=rules' });
  await expect(page.locator('#adminContent')).toBeVisible();
  await expect(page.locator('#adminTool')).toHaveCount(0);
  assert.deepEqual((await layout(page)).tools, Object.keys(anchors));
  await expect(page.locator('#ruleForm')).toBeVisible();
  await expect(page.locator('#commentarySettingsForm')).toBeVisible();
});
