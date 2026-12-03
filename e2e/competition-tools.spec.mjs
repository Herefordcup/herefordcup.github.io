import { expect, test as base } from '@playwright/test';
import { allowCompetitionBrowserRequest, withCompetitionFixture } from '../scripts/e2e/competition-fixture.mjs';
import { assertDisposableSupabaseUrl } from '../scripts/e2e/safety.mjs';
import { observeFridayPublication } from './helpers/friday-publication-receipt.mjs';
import { playCompetitionWeekend } from './helpers/competition-journey.mjs';
import { verifyObserverRosters } from './helpers/cup-rosters.mjs';
import { playFridayHandoff } from './helpers/friday-handoff.mjs';
import { play2027Rules } from './helpers/rules2027-journey.mjs';
import { playCupMatchups } from './helpers/cup-matchups-journey.mjs';

// Poll booleans. A normal failed locator matcher can attach the whole signed-in DOM.
const until = (message, predicate, timeout = 10_000) => expect.poll(predicate, { message, timeout }).toBe(true);
const visible = (message, locator, timeout) => until(message, () => locator.isVisible(), timeout);

async function signIn(page, actor, apiOrigin) {
  await page.goto('/portal.html');
  const form = page.locator('#emailAuthForm');
  await visible('portal sign-in form', form.locator('#emailAuthSubmit'));
  const [reply] = await Promise.all([
    page.waitForResponse(r => {
      const url = new URL(r.url());
      return r.request().method() === 'POST' && url.origin === apiOrigin && url.pathname === '/auth/v1/token'
        && url.searchParams.get('grant_type') === 'password';
    }, { timeout: 20_000 }),
    // Use the real sign-in form and submit handler. Avoid fill(value) action titles,
    // auth response bodies, storage state files and credential-bearing DOM snapshots.
    form.evaluate((element, values) => {
      element.elements.email.value = values.email;
      element.elements.password.value = values.password;
      try { element.requestSubmit(element.querySelector('#emailAuthSubmit')); }
      finally { element.reset(); }
    }, { email: actor.email, password: process.env.E2E_USER_PASSWORD }),
  ]);
  expect(reply.status(), 'local password grant').toBe(200);
  await visible('authenticated dashboard', page.locator('#dashboardView'), 20_000);
  await until('signed in as the expected actor', async () => (await page.locator('#playerIdentity').textContent()) === actor.name);
}

const test = base.extend({
  // Auto fixture validates the origin and provisions the private roster before browser setup.
  competition: [async ({}, use) => { await withCompetitionFixture(use); }, { auto: true, timeout: 120_000 }],
  portals: [async ({ competition: f, browser, baseURL }, use) => {
    const apiOrigin = assertDisposableSupabaseUrl(process.env.E2E_SUPABASE_URL);
    const contexts = [];
    const pages = {};
    let pageErrors = 0;
    let localApiErrors = 0;
    let delivery;
    try {
      // Independent, concurrently authenticated sessions; never share cookies or seed a JWT.
      const actors={organizer:f.organizer,blue:f.captains.blue,white:f.captains.white};
      if (!f.matchupsLane) actors.member=f.member;
      if (f.archiveLane && !f.matchupsLane) actors.partner=f.players[3];
      if (f.archiveLane) actors.public=null;
      async function openActor(label, actor) {
        const context = await browser.newContext({baseURL,serviceWorkers:'block',viewport:['white','member'].includes(label)?{width:390,height:844}:{width:1280,height:800}});
        contexts.push(context);
        await context.route('**/*', route => allowCompetitionBrowserRequest(route.request(), baseURL, apiOrigin) ? route.continue() : route.abort());
        const page = await context.newPage();
        page.on('pageerror', () => { ++pageErrors; });
        page.on('response', r => { if (new URL(r.url()).origin === apiOrigin && r.status() >= 400) ++localApiErrors; });
        if (!actor) return page; // Fresh anonymous browser for public scoreboard and archive.
        try { await signIn(page, actor, apiOrigin); }
        catch (error) { if (!f.matchupsLane) throw error; throw new Error('Cup Play acceptance: isolated portal sign-in failed.'); }
        if (actor !== f.organizer) {
          await until('ordinary player has no Admin link', () => page.locator('#adminLink').isHidden());
          await until('member dashboard selected the owned edition', async () => (await page.locator('#homeSeason').textContent()) === f.tournament.name);
          const team = f.matchupsLane ? (label === 'white' ? 'White' : 'Blue') : 'Unassigned';
          await until('player starts on the fixture team', async () => (await page.locator('#homeTeam').textContent()) === team);
        }
        return page;
      }
      for (const [label, actor] of Object.entries(actors)) pages[label] = await openActor(label, actor);
      if (f.matchupsLane) pages.openPartnerForReadback = () => openActor('reader', f.players[2]);
      if (f.weekendLane) delivery=observeFridayPublication(pages.organizer,{apiOrigin,webOrigin:baseURL,edition:f.tournament.id});
      await use(pages);
      if (delivery) await delivery.verify();
      expect(pageErrors, 'uncaught browser errors').toBe(0);
      expect(localApiErrors, 'failed disposable API responses').toBe(0);
    } finally {
      delivery?.dispose();
      await Promise.all(contexts.map(async context => {
        try { await Promise.all(context.pages().map(page => page.close())); }
        finally { await context.close(); }
      }));
    }
  }, { timeout: 150_000 }],
});
test.describe.configure({ mode: 'serial', retries: 0 });
test.use({ screenshot: 'off', trace: 'off', video: 'off' });

const tools = ['draft', 'pairs', 'skills'];
async function openAdminDestinations(page) {
  await page.bringToFront();
  await page.locator('#adminLink').click();
  const root = page.locator('#adminContent');
  const menu = root.locator('#adminSectionLinks');
  await visible('organizer home navigation', menu);
  const seen = new Set();
  const atRoute = route => until(`admin navigation: ${route}`, async () => (await root.getAttribute('data-admin-route')) === route);
  // Find the actual links. Do not construct destinations with page.goto() or assume
  // that a particular parent menu contains a feature.
  async function visitVisibleTools(parent) {
    for (const tool of tools) {
      const link = menu.locator(`a[href$="?tool=${tool}"]`);
      if (seen.has(tool) || !(await link.count())) continue;
      await link.click();
      await until(`admin bookmark: ${tool}`, () => {
        const url = new URL(page.url());
        return url.pathname === '/admin.html' && url.searchParams.get('tool') === tool;
      });
      const panel = root.locator(`[data-competition-admin="${tool}"]`);
      await visible(`organizer panel: ${tool}`, panel);
      await page.reload(); // Bookmarks must land on the same authorized panel.
      await visible(`reloaded organizer panel: ${tool}`, panel);
      const readyButton={draft:'Start draft',pairs:'New match',skills:'Start Long Drive'}[tool];
      await visible(`mounted organizer control: ${tool}`,panel.getByRole('button',{name:readyButton,exact:true}));
      await root.locator('#adminBack').click();
      await atRoute(parent);
      seen.add(tool);
    }
  }
  await visitVisibleTools('home');
  for (const section of ['players', 'rounds', 'tournament']) {
    await menu.locator(`a[data-admin-route="${section}"]`).click();
    await atRoute(section);
    await visitVisibleTools(section);
    await root.locator('#adminBack').click();
    await atRoute('home');
  }
  expect([...seen].sort(), 'discoverable organizer destinations').toEqual(tools);
}

async function openDisclosure(view, tool) {
  const details = view.locator(`details[data-competition-member="${tool}"]`);
  const summary = details.locator(':scope > summary');
  await visible(`member disclosure: ${tool}`, summary);
  if (await details.evaluate(el => el.open)) await summary.click();
  await summary.click();
  await until(`opened member disclosure: ${tool}`, () => details.evaluate(el => el.open));
}

const journeyTitle = process.env.E2E_COMPETITION_JOURNEY === 'matchups'
  ? 'organizer selects the match tee; one player per side records both partners’ Best Ball strokes through Play'
  : 'organizer reaches competition tools; ordinary players see team rosters, pairs and skills';
test(journeyTitle, { tag: '@competition' }, async ({ competition, portals }) => {
  test.setTimeout(competition.archiveLane?320_000:120_000);
  if (competition.matchupsLane) return playCupMatchups(competition, portals);
  if (competition.rulesLane) return play2027Rules(competition, portals);
  if (competition.weekendLane) return playFridayHandoff(competition,portals);
  await openAdminDestinations(portals.organizer);
  await portals.member.bringToFront();
  const nav = portals.member.getByRole('navigation', { name: 'Member portal' });
  await nav.getByRole('button', { name: 'Cup', exact: true }).click();
  await verifyObserverRosters(portals.member,competition,{status:'not_started'});
  const skillsTitle=portals.member.locator('#cupView [data-competition-member="skills"] > summary').getByText('Skills Contests',{exact:true});
  await visible('member disclosure is labeled Skills Contests',skillsTitle);
  await openDisclosure(portals.member.locator('#cupView'), 'skills');
  await visible('loaded member skills',portals.member.getByText('No Saturday skills contests have started.',{exact:true}));
  await nav.getByRole('button', { name: 'Play', exact: true }).click();
  await openDisclosure(portals.member.locator('#scoreView'), 'pairs');
  await visible('loaded member pair cards',portals.member.getByText('No paired matches have been configured for this tournament.',{exact:true}));
  // No planning, picks, scores or awards are seeded by merely opening a tool.
  expect((await competition.read.matches()).length).toBe(0);
  expect((await competition.read.archive()).edition === null).toBe(true);
  expect((await competition.read.memberships()).filter(m => m.status === 'active' && m.role === 'player' && m.team === null).length).toBe(4);
  if(competition.archiveLane) await playCompetitionWeekend(competition,portals);
});
