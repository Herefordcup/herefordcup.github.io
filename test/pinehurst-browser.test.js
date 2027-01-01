import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const origin = 'http://127.0.0.1';
const tournament = {
  name: 'Hereford Cup 2027',
  editionYear: 2027,
  startsOn: '2027-03-18',
  endsOn: '2027-03-21',
  status: 'open',
};
const course = (title, startsAt, endsAt) => ({
  title,
  startsAt,
  endsAt,
  eventType: 'golf',
  timePrecision: 'exact',
});
const events = [
  course('The Matchbox', '2027-03-18T15:52:00Z'),
  { ...course('Pinehurst No. 3', '2027-03-19T12:00:00Z'), isCompetitive: true },
  course('Pinehurst No. 2', '2027-03-20T14:12:00Z', '2027-03-20T14:48:00Z'),
  { title: 'Long drive competition', startsAt: '2027-03-20T19:30:00Z', eventType: 'activity' },
  course('The Cradle', '2027-03-20T21:20:00Z', '2027-03-20T22:00:00Z'),
  course('Pinehurst No. 10', '2027-03-21T11:30:00Z', '2027-03-21T12:10:00Z'),
];
const sample = { tournament, events, matches: [], totals: { blue: 6.5, white: 5.5 } };
let browser;
before(async () => {
  browser = await chromium.launch({ channel: 'chrome' });
});
after(async () => {
  await browser?.close();
});

// This is the real website with only the data transport replaced. No network passthrough.
async function open(
  t,
  { path = 'index.html', width = 390, height = 844, now = '2027-03-20T14:00:00Z', init = '' } = {}
) {
  const page = await browser.newPage({
    viewport: { width, height },
    timezoneId: 'Asia/Tokyo',
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.clock.install({ time: new Date(now) });
  await page.addInitScript(`window.state={calls:[], archive:[], feed:${JSON.stringify(sample)}};${init}`);
  await page.route('**/*', (route) => {
    const request = route.request(),
      url = new URL(request.url());
    const js = (body) => route.fulfill({ contentType: 'text/javascript', body });
    if (request.method() !== 'GET') {
      errors.push(`Unexpected ${request.method()} request to ${url.pathname}`);
      return route.abort();
    }
    if (url.href === 'https://esm.sh/@supabase/supabase-js@2')
      return js(`export function createClient(){window.clientCount=(window.clientCount||0)+1;return {}}`);
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/src/config.js')
      return js(
        `export const hasSupabaseConfig=()=>true,SUPABASE_URL=location.origin,SUPABASE_PUBLISHABLE_KEY='';`
      );
    if (url.pathname === '/src/supabase.js' && url.search !== '?base')
      return js(`
      export * from './supabase.js?base';
      const s=window.state;
      export const loadPublicTournamentPreview=async()=>{s.calls.push('feed');if(s.fail)throw new Error('Offline');return structuredClone(s.feed);};
      export const loadLegacyArchive=async options=>{
        s.calls.push(options?.summaryOnly?'summary':options?.year||'full');
        const rows=structuredClone(s.archive);
        if(options?.summaryOnly && s.holdSummary){
          s.holdSummary=false;
          await new Promise(resolve=>{window.releaseSummary=resolve;});
        }
        if(options?.summaryOnly && s.failSummary)throw new Error('History unavailable');
        return rows;
      };
      export const legacyPhotoUrl=async(photo)=>{
        window.state.calls.push(photo.caption);
        if(photo.caption==='Late')await new Promise(resolve=>{window.releaseOld=resolve;});
        if(photo.caption==='Missing')throw new Error('Photo not available');
        return '/assets/icon.svg';
      };
      export const getCurrentSession=async()=>null;
      export const waitForPasswordRecovery=async()=>null;
      export const getSupabase=async()=>{throw new Error('Unexpected data path');};`);
    if (
      !/^\/(index\.html|portal\.html|past-trips\.html|[\w-]+\.css|src\/[\w-]+\.js|assets\/[\w./-]+)$/.test(
        url.pathname
      )
    )
      return route.abort();
    return route.fulfill({ path: fileURLToPath(new URL('..' + url.pathname, import.meta.url)) });
  });
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  await page.goto(`${origin}/${path}`);
  await page.evaluate(() => document.fonts.ready);
  return page;
}

test('Friday keeps Day 1 beside Today even when Tokyo is already on Saturday', async (t) => {
  const p = await open(t, { width: 320, now: '2027-03-20T01:00:00Z' });
  const current = p.locator('#sessionTabs [aria-selected=true]');
  await expect(current).toHaveAccessibleName('DAY 1 · TODAY Fri, Mar 19');
  await expect(p.locator('#date-2027-03-18')).toHaveAccessibleName('OPTIONAL Thu, Mar 18');
  assert.ok(await current.evaluate((tab) => tab.scrollWidth <= tab.clientWidth + 1));
});

test('Saturday is automatic; tee windows and score refresh preserve the reader’s chosen day', async (t) => {
  const p = await open(t);
  await expect(p.locator('#previewStatus')).toHaveAttribute('data-state', 'ready');
  await expect(p.locator('#sessionTabs [aria-selected=true]')).toHaveAccessibleName('DAY 2 · TODAY Sat, Mar 20');
  await expect(p.locator('#nextTee')).toContainText('Pinehurst No. 2');
  await expect(p.locator('#nextWindow')).toContainText('10:12–10:48 AM');
  await expect(p.locator('.row[data-upcoming=true]')).toContainText('Pinehurst No. 2');
  await p.getByRole('tab', { name: /Fri/ }).click();
  await p.evaluate(() => {
    window.state.feed.totals = { blue: 8, white: 7 };
  });
  await p.clock.fastForward(61000);
  await expect(p.locator('#cardinalTotal')).toHaveText('8');
  await expect(p.locator('#sessionTabs [aria-selected=true]')).toContainText('Fri, Mar 19');
  await expect(p.locator('#matchList')).toContainText('Pinehurst No. 3');
  await p.clock.fastForward(60 * 60 * 1000);
  await expect(p.locator('#nextTee')).toContainText('The Cradle');
  await p.locator('#showToday').click();
  await expect(p.locator('.row[data-upcoming=true]')).toContainText('Long drive');
  assert.deepEqual(await p.evaluate(() => window.state.calls.filter((x) => x !== 'feed')), ['summary']);
  await p.evaluate(() => {
    window.state.fail = true;
  });
  await p.clock.fastForward(61000);
  await expect(p.locator('#previewStatus')).toContainText(/last|stale|unavailable/i);
  await p.evaluate(() => {
    window.state.fail = false;
    window.state.feed = null;
  });
  await p.clock.fastForward(61000);
  await expect(p.locator('#previewStatus')).toHaveAttribute('data-state', 'empty');
  await expect(p.locator('#cardinalTotal')).toHaveText('—');
  await expect(p.locator('#nextTee')).toBeHidden();
});

const priorTrips = `state.archive = [
  {edition_year:2026,status:'completed',venue:'Previous trip',winner_name:'White Team'},
  {edition_year:2027,status:'planned',venue:'Pinehurst'}];`;
const publishedFinal = {
  edition_year: 2027, status: 'completed', venue: 'Pinehurst', winner_name: 'Blue Team',
  final_score: 'Blue 17.5 - White 14.5', legacy_photos: [{ caption: 'Not for home' }],
};
const historyReads = (page) => page.evaluate(() => window.state.calls.filter((call) => call !== 'feed'));

test('withdrawal refreshes the published final, all-time record and Past Trips links only once', async (t) => {
  const p = await open(t, { init: priorTrips });
  const record = p.locator('#recordStats div');
  const newest = p.locator('#legacyWinners .historyRow').first();
  await expect(record).toHaveText(['0 Blue', '1 White', '0 Ties']);
  await expect(newest).toHaveAttribute('href', 'past-trips.html?year=2026');
  await p.evaluate((final) => {
    window.state.archive[1] = final;
    window.state.feed = null;
    window.state.fail = true;
  }, publishedFinal);
  await p.clock.fastForward(61_000);
  await expect(p.locator('#previewStatus')).toHaveAttribute('data-state', 'stale');
  assert.deepEqual(await historyReads(p), ['summary']);
  await p.evaluate(() => { window.state.fail = false; });
  await p.clock.fastForward(61_000);
  await expect(p.locator('#previewStatus')).toHaveAttribute('data-state', 'empty');
  await expect(newest).toHaveAttribute('href', 'past-trips.html?year=2027');
  await expect(newest).toContainText('Team Blue');
  await expect(record).toHaveText(['1 Blue', '1 White', '0 Ties']);
  await p.clock.fastForward(61_000);
  assert.deepEqual(await historyReads(p), ['summary', 'summary']);

  for (const link of [p.locator('nav [data-past]'), p.locator('#legacy .sectionHead [data-past]'), newest]) {
    await link.click();
    await expect(p.locator('#panel')).toBeVisible();
    await expect(p.locator('#archiveTabs [aria-selected=true]')).toHaveText('2027');
    await expect(p.locator('#edition .finalPoints strong')).toHaveText(['17½', '14½']);
    await expect(p.locator('#edition .recordNote')).toContainText('Blue 1 · White 1 · 0 ties');
    await expect(p.locator('#edition a')).toHaveAttribute('href', 'past-trips.html?year=2027');
    await p.keyboard.press('Escape');
  }
  assert.deepEqual(await historyReads(p), ['summary', 'summary', 2027, 2027, 2027]);
});

test('a replacement edition supersedes a slow initial history read, even across repeated polls', async (t) => {
  const p = await open(t, { init: `${priorTrips}state.holdSummary=true;` });
  await p.waitForFunction(() => typeof window.releaseSummary === 'function');
  await p.clock.fastForward(61_000);
  assert.deepEqual(await historyReads(p), ['summary']);
  await p.evaluate((final) => {
    window.state.archive[1] = final;
    window.state.feed = {
      tournament: { name: 'Hereford Cup 2028', editionYear: 2028, startsOn: '2028-03-16', endsOn: '2028-03-19', status: 'open' },
      events: [], matches: [], totals: { blue: 0, white: 0 },
    };
  }, publishedFinal);
  await p.clock.fastForward(61_000);
  await expect(p.locator('#heroTitle')).toHaveText('Hereford Cup 2028');
  await expect(p.locator('#legacyWinners [data-year="2027"]')).toBeVisible();
  await p.evaluate(() => window.releaseSummary());
  await p.clock.fastForward(301_000);
  await p.clock.fastForward(301_000);
  assert.equal(await p.evaluate(() => window.state.calls.filter((call) => call === 'feed').length), 5);
  assert.deepEqual(await historyReads(p), ['summary', 'summary']);
  await expect(p.locator('#recordStats div')).toHaveText(['1 Blue', '1 White', '0 Ties']);
  await p.locator('nav [data-past]').click();
  await expect(p.locator('#edition h2')).toHaveText('Pinehurst');
  await expect(p.locator('#edition a')).toHaveAttribute('href', 'past-trips.html?year=2027');
});

test('a failed transition summary retries on the next successful feed refresh, not while pending or after success', async (t) => {
  const p = await open(t, { init: priorTrips });
  await p.evaluate((final) => {
    window.state.archive[1] = final;
    window.state.feed = null;
    window.state.failSummary = true;
  }, publishedFinal);
  await p.clock.fastForward(61_000);
  await expect(p.locator('#legacyWinners')).toContainText('temporarily unavailable');
  await expect(p.locator('#recordStats')).toBeHidden();
  await p.evaluate(() => { window.state.fail = true; });
  await p.clock.fastForward(61_000);
  assert.deepEqual(await historyReads(p), ['summary', 'summary']);
  await p.evaluate(() => {
    window.state.fail = window.state.failSummary = false;
    window.state.holdSummary = true;
  });
  await p.clock.fastForward(61_000);
  assert.deepEqual(await historyReads(p), ['summary', 'summary', 'summary']);
  await p.clock.fastForward(61_000);
  await p.evaluate(() => window.releaseSummary());
  await expect(p.locator('#legacyWinners [data-year="2027"]')).toBeVisible();
  await p.clock.fastForward(61_000);
  assert.deepEqual(await historyReads(p), ['summary', 'summary', 'summary']);
});

test('withdrawal retires an open results sheet and leaves full Past Trips navigation on summary failure', async (t) => {
  const p = await open(t, { init: priorTrips });
  await p.locator('nav [data-past]').click();
  await expect(p.locator('#edition h2')).toHaveText('Previous trip');
  await p.evaluate(() => {
    window.state.feed = null;
    window.state.holdSummary = true;
    window.state.failSummary = true;
  });
  await p.clock.fastForward(61_000);
  await expect(p.locator('#previewStatus')).toHaveAttribute('data-state', 'empty');
  await expect(p.locator('#panel')).toBeHidden();
  await expect(p.locator('#legacyWinners .historyRow')).toHaveCount(0);
  await expect(p.locator('#recordStats')).toBeHidden();
  await p.evaluate(() => window.releaseSummary());
  await expect(p.locator('#legacyWinners')).toContainText('temporarily unavailable');
  assert.deepEqual(await historyReads(p), ['summary', 2026, 'summary']);
  await p.locator('#legacy .sectionHead [data-past]').click();
  await expect(p).toHaveURL(`${origin}/past-trips.html`);
  await expect(p.locator('#legacy-tab-2026')).toHaveAttribute('aria-selected', 'true');
});

test('invitation uses real dates and countdown; public controls and large point totals fit', async (t) => {
  const p = await open(t, { now: '2027-03-17T14:50:59Z', init: 'state.feed.totals={blue:23.5,white:19.5};' });
  await expect(p.locator('#heroTitle')).toContainText('Pinehurst');
  await expect(p.locator('.meta')).toContainText('March 18–21');
  await expect(p.locator('.countdown')).toBeVisible();
  await expect(p.locator('.countdown b').first()).toHaveText('01');
  await expect(p.locator('#cardinalTotal')).toHaveText('23½');
  await expect(p.locator('#silverTotal')).toHaveText('19½');
  await expect(p.locator('#deviceToggle,#sim,#game,.tools,.previewtag')).toHaveCount(0);
  for (const width of [320, 375, 390, 687, 688, 780, 1024, 1366]) {
    await p.setViewportSize({ width, height: 844 });
    assert.ok(
      await p.evaluate(() => {
        const scores = [...document.querySelectorAll('.team strong')];
        const [a, b] = scores.map((s) => s.getBoundingClientRect());
        return (
          document.documentElement.scrollWidth <= innerWidth + 1 &&
          scores.every((s) => s.clientHeight <= parseFloat(getComputedStyle(s).lineHeight) + 1) &&
          Math.abs(a.y - b.y) < 2 &&
          a.right < b.x &&
          b.right <= innerWidth &&
          [...document.querySelectorAll('.matchup,.team,.times,.actions')].every(
            (e) => e.scrollWidth <= e.clientWidth + 1
          )
        );
      }),
      `No clipped scores or horizontal drift at ${width}px`
    );
  }
});
test('published results open on the newest completed trip, link to each year, and never label the tie a win', async (t) => {
  const p = await open(t, {
    init: `state.archive = [
    {edition_year:2024,status:'completed',venue:'Innisbrook', winner_name:'Blue Team',final_score:'Blue 23.5 – White 19.5'},
    {edition_year:2025,status:'completed',venue:'PGA Frisco',score_confidence:'confirmed',cardinal_total:26,silver_total:26,final_score:'Blue 26 – White 26'},
    {edition_year:2026,status:'completed',venue:'Kiawah',destination:'South Carolina',winner_name:'White Team', final_score:'Blue 18 - White 23',legacy_results:[{event_group:'Round 1 - Test',cardinal_points:18,silver_points:23}]},
    {edition_year:2027,status:'planned',venue:'Pinehurst'}]`,
  });
  await expect(p.locator('#legacyWinners .historyRow')).toHaveCount(3);
  await expect(p.locator('#legacyWinners')).toContainText('26–26 tie');
  await p.locator('nav [data-past]').click();
  await expect(p.locator('#panel')).toBeVisible();
  await expect(p.locator('#edition')).toContainText('Kiawah');
  await expect(p.locator('#edition table')).toContainText('Round 1 - Test');
  await p.locator('#archiveTabs [aria-selected=true]').focus();
  await p.keyboard.press('ArrowRight');
  await expect(p.locator('#edition')).toContainText('PGA Frisco');
  await expect(p.locator('#edition')).toContainText('Match tied');
  await p.keyboard.press('Escape');
  await p.locator('#legacyWinners [data-year="2024"]').click();
  await expect(p.locator('#edition')).toContainText('23½');
  await p.locator('#edition a').click();
  await expect(p.locator('#legacy-tab-2024')).toHaveAttribute('aria-selected', 'true');
  await expect(p.locator('#legacyDetails')).toContainText('Innisbrook');
  await p.goto(`${origin}/past-trips.html`);
  await expect(p.locator('#legacy-tab-2026')).toHaveAttribute('aria-selected', 'true');
  await expect(p.locator('#legacy-tab-2027')).toBeVisible();
});
test('photo links are requested only on the selected archive tab; slow and missing ones cannot replace the new gallery', async (t) => {
  const p = await open(t, {
    path: 'past-trips.html',
    init: `state.archive=[
    {edition_year:2025,venue:'PGA Frisco',status:'completed',legacy_photos:[{caption:'Current'},{caption:'Missing'}]},
    {edition_year:2026,venue:'Kiawah',status:'completed',legacy_photos:[{caption:'Late'}]},
    {edition_year:2027,venue:'Pinehurst',status:'planned',legacy_photos:[]}];`,
  });
  await p.waitForFunction(() => typeof window.releaseOld === 'function');
  assert.deepEqual(await p.evaluate(() => window.state.calls), ['full', 'Late']);
  await p.locator('#legacy-tab-2025').click();
  await expect(p.locator('#legacyGallery button')).toHaveCount(1);
  await p.evaluate(() => window.releaseOld());
  await expect(p.locator('#legacyGallery')).toContainText('Photo temporarily unavailable.');
  await expect(p.locator('#legacyGallery img')).toHaveAttribute('alt', 'Current');
  await p.locator('#legacyGallery button').click();
  await expect(p.locator('#legacyPhotoDialog')).toBeVisible();
  await p.keyboard.press('Escape');
  await expect(p.locator('#legacyPhotoDialog')).toBeHidden();
});
test('concurrent first public reads share a single SDK client with sign-in', async (t) => {
  const page = await open(t);
  assert.deepEqual(
    await page.evaluate(async () => {
      const { getSupabase } = await import('./src/supabase.js?base');
      const [a, b] = await Promise.all([getSupabase(), getSupabase()]);
      return [window.clientCount, a === b];
    }),
    [1, true]
  );
});
