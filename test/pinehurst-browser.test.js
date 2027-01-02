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
  { path = 'index.html', width = 390, height = 844, deviceScaleFactor = 1, now = '2027-03-20T14:00:00Z', init = '' } = {}
) {
  const page = await browser.newPage({
    viewport: { width, height },
    deviceScaleFactor,
    timezoneId: 'Asia/Tokyo',
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  const errors = [];
  const landscapes = [];
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/assets/pinehurst/sandhills')) landscapes.push(pathname);
  });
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
      export const loadPublicTournamentPreview=async()=>{
        s.calls.push('feed');
        if(s.holdFeed)await new Promise(resolve=>{window.releaseFeed=resolve;});
        if(s.fail)throw new Error('Offline');
        return structuredClone(s.feed);
      };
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
  page.landscapes = landscapes;
  return page;
}

test('standings show the age of the last successful read outside Details, not the age of a score', async t => {
  const p = await open(t, { now: '2027-02-01T14:30:00Z' });
  const age = p.locator('#standings #scoreAge');
  await expect(p.locator('#previewStatus')).toHaveAttribute('data-state', 'ready');
  await expect(age).toBeVisible({ timeout: 1200 });
  await expect(age).toHaveText('Updated just now');
  await expect(age).toHaveAttribute('data-freshness', 'fresh');
  await expect(age).toHaveAttribute('title', /9:30 AM ET/);
  const firstRead = await age.getAttribute('datetime');
  await expect(p.locator('#scoreDetail')).toBeHidden();
  await p.clock.fastForward(61_000);
  await expect(age).toHaveText('Last updated 1 minute ago');
  await p.clock.fastForward(120_000);
  await expect(age).toHaveText('Last updated 3 minutes ago');
  await expect(age).toHaveAttribute('data-freshness', 'aging');
  assert.equal(await age.getAttribute('datetime'), firstRead);
  assert.equal(await p.evaluate(() => state.calls.filter(c => c === 'feed').length), 1);
  await p.clock.fastForward(121_000);
  await expect(age).toHaveText('Updated just now');
  assert.notEqual(await age.getAttribute('datetime'), firstRead);
  await expect(p.locator('#scoreRetry')).toBeHidden();
  await expect(p.locator('#cardinalTotal')).toHaveText('6½');
});

test('Retry reads the public standings once, keeping the last score, timestamp and selected day until success', async t => {
  const p = await open(t, { width: 320 });
  const age = p.locator('#scoreAge'), status = p.locator('#previewStatus');
  const retry = p.getByRole('button', { name: 'Retry', exact: true });
  await p.getByRole('tab', { name: /Fri/ }).click();
  const firstRead = await age.getAttribute('datetime');
  await p.evaluate(() => { state.fail = true; state.feed.totals.blue = 8; });
  await p.clock.fastForward(61_000);
  await expect(status).toHaveAttribute('data-state', 'stale');
  await expect(retry).toBeVisible({ timeout: 1200 });
  await expect(age).toHaveText('Last updated 1 minute ago');
  await expect(age).toHaveAttribute('data-freshness', 'stale');
  await expect(age).toHaveAttribute('datetime', firstRead);
  await expect(p.locator('#cardinalTotal')).toHaveText('6½');
  await expect(p.locator('#scoreDetail')).toBeHidden();
  await p.evaluate(() => { state.fail = false; state.holdFeed = true; });
  await retry.click();
  await expect(p.locator('#scoreRetry')).toBeDisabled();
  await p.locator('#scoreRetry').dispatchEvent('click');
  await expect(age).toHaveAttribute('datetime', firstRead);
  await expect(p.locator('#cardinalTotal')).toHaveText('6½');
  assert.deepEqual(await p.evaluate(() => state.calls.slice().sort()), ['feed','feed','feed','summary']);
  await p.evaluate(() => window.releaseFeed());
  await expect(status).toHaveAttribute('data-state', 'ready');
  await expect(retry).toBeHidden();
  await expect(age).toHaveText('Updated just now');
  await expect(p.locator('#cardinalTotal')).toHaveText('8');
  await expect(p.locator('#sessionTabs [aria-selected=true]')).toContainText('Fri, Mar 19');
});

test('losing connectivity warns immediately, retires a pending read and refreshes on reconnection', async t => {
  const p = await open(t, { width: 320 });
  const status = p.locator('#previewStatus'), retry = p.locator('#scoreRetry');
  await expect(status).toHaveAttribute('data-state', 'ready');
  const firstRead = await p.locator('#scoreAge').getAttribute('datetime');
  await p.evaluate(() => { state.holdFeed = true; dispatchEvent(new Event('online')); });
  await p.waitForFunction(() => Boolean(window.releaseFeed));
  await p.context().setOffline(true);
  await expect(status).toHaveText('Connection lost', { timeout: 1500 });
  await expect(retry).toBeVisible();
  await expect(retry).toBeEnabled();
  await expect(p.locator('#scoreAge')).toHaveAttribute('datetime', firstRead);
  await expect(p.locator('#scoreAge')).toHaveText('Last updated 10:00 AM ET');
  assert.ok(await p.locator('#scoreAge').evaluate(el => el.clientHeight <= parseFloat(getComputedStyle(el).lineHeight) + 1),
    'Keep the time zone on the same line as the last update on a 320px phone');
  await expect(p.locator('#cardinalTotal')).toHaveText('6½');
  await p.evaluate(() => { state.holdFeed = false; state.feed.totals.blue = 9; });
  await p.context().setOffline(false);
  await expect(p.locator('#cardinalTotal')).toHaveText('9');
  await expect(status).toHaveAttribute('data-state', 'ready');
  await expect(retry).toBeHidden();
  await p.evaluate(async () => { state.feed.totals.blue = 3; window.releaseFeed(); await new Promise(requestAnimationFrame); });
  await expect(p.locator('#cardinalTotal')).toHaveText('9');
});

test('a stalled initial read offers Retry without inventing a refresh time or reviving a withdrawn tournament', async t => {
  const p = await open(t, { init: 'state.holdFeed = true;' });
  await p.waitForFunction(() => Boolean(window.releaseFeed));
  await p.clock.fastForward(20_000);
  await expect(p.locator('#scoreRetry')).toBeVisible({ timeout: 1200 });
  await expect(p.locator('#scoreAge')).toBeHidden();
  await expect(p.locator('#cardinalTotal')).toHaveText('—');
  await p.evaluate(() => { state.holdFeed = false; state.feed = null; });
  await p.locator('#scoreRetry').click();
  await expect(p.locator('#previewStatus')).toHaveAttribute('data-state', 'empty');
  await expect(p.locator('#scoreRetry')).toBeHidden();
  await p.evaluate(async feed => { state.feed = feed; window.releaseFeed(); await new Promise(requestAnimationFrame); }, sample);
  await expect(p.locator('#scoreAge')).toBeHidden();
  await expect(p.locator('#previewStatus')).toHaveAttribute('data-state', 'empty');
});

test('the pre-trip caption distinguishes the actual first tee from official Cup play in Eastern time', async t => {
  const p = await open(t, { now: '2027-03-17T15:52:00Z', width: 320 });
  const caption = p.locator('#teeCaption');
  await expect(caption).toBeVisible({ timeout: 1200 });
  await expect(caption).toContainText('First tee · Thursday, March 18');
  await expect(caption).toContainText('Official Cup competition begins Friday.');
  await expect(p.getByRole('timer')).toHaveAccessibleDescription(/First tee.*Thursday, March 18.*Friday/);
  await expect(p.locator('.countdown')).toHaveAttribute('title', 'First tee: Mar 18 at 11:52 AM ET');
  const targetMs = await p.evaluate(() => {
    const [d, h, m, s] = [...document.querySelectorAll('.countdown b')].map(el => Number(el.textContent));
    return Date.now() + (((d * 24 + h) * 60 + m) * 60 + s) * 1000;
  });
  assert.ok(Math.abs(targetMs - Date.parse('2027-03-18T15:52:00Z')) < 2500);
  // A public schedule edit can move both dates. The browser is in Tokyo.
  await p.evaluate(() => {
    state.feed.events[0].timePrecision = 'tbd';
    state.feed.events[1].isCompetitive = false;
    state.feed.events[2].isCompetitive = true;
    dispatchEvent(new Event('online'));
  });
  await expect(caption).toContainText('First tee · Friday, March 19');
  await expect(caption).toContainText('Official Cup competition begins Saturday.');
  await p.evaluate(() => { state.feed.events = []; dispatchEvent(new Event('online')); });
  await expect(caption).toBeHidden();
  await expect(p.locator('.countdown')).toBeHidden();
  await p.evaluate(events => { state.feed.events = events; dispatchEvent(new Event('online')); }, events);
  await expect(caption).toBeVisible();
  await p.clock.fastForward(24 * 60 * 60 * 1000);
  await expect(p.locator('#nextTee')).toBeVisible();
  await expect(caption).toBeHidden();
});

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

test('high-density phones download just the intermediate Pinehurst artwork, keeping the small and large choices', async t => {
  for (const [width, deviceScaleFactor, expected, pixels] of [
    [390, 3, 'sandhills-1200.webp', 1200],
    [430, 3, 'sandhills-1200.webp', 1200],
    [390, 2, 'sandhills-small.webp', 960],
    [1440, 2, 'sandhills.webp', 2100],
  ]) {
    const page = await open(t, { width, deviceScaleFactor, now: '2027-02-01T12:00:00Z' });
    const image = await page.locator('#heroScene').evaluate(async element => {
      await element.decode();
      const bitmap = await createImageBitmap(element);
      const size = bitmap.width;
      bitmap.close();
      return { size, path: new URL(element.currentSrc).pathname };
    });
    assert.deepEqual(image, { size: pixels, path: `/assets/pinehurst/${expected}` });
    assert.deepEqual(page.landscapes, [image.path]);
  }
});

test('Pinehurst landscape reaches both desktop edges without shifting the title or cropping the flag', async t => {
  for (const now of ['2027-02-01T12:00:00Z','2027-03-20T14:00:00Z']) {
    const page = await open(t, {width:2345, now});
    await expect(page.locator(now.startsWith('2027-02') ? '#intro' : '#nextTee')).toBeVisible();
    await page.locator('#heroScene').evaluate(img => img.decode());
    for (const width of [2345, 2000, 1440, 3440, 2732, 2731]) {
      await page.setViewportSize({ width, height: 1050 });
      const banner = await page.locator('#hero').boundingBox();
      const left = await page.locator('.headwrap').boundingBox();
      const title = await page.locator('.herowrap').boundingBox();
      assert.equal(banner.width, width, `banner should span ${width}px`);
      assert.equal(title.x, left.x, 'the page grid should not shrink a second time in the banner');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth),width);
      // A full-width box can still have a transparent mask or an empty background.
      const strip = await page.screenshot({clip:{x:0, y:Math.floor(banner.y+banner.height*0.62),width,height:3}});
      const edges = await page.evaluate(async data => {
        const img = new Image(); img.src = `data:image/png;base64,${data}`; await img.decode();
        const canvas = document.createElement('canvas'); canvas.width = img.width; canvas.height = img.height;
        const ctx=canvas.getContext('2d'); ctx.drawImage(img,0,0);
        const paper = getComputedStyle(document.body).backgroundColor.match(/\d+/g).map(Number);
        return [0,img.width-1].map(x=>ctx.getImageData(x,1,1,1).data.slice(0,3).some((v,i)=>Math.abs(v-paper[i])>8));
      },strip.toString('base64'));
      assert.deepEqual(edges,[true,true], `painted edges at ${width}px`);
      const { framing, sunTop } = await page.locator('#heroScene').evaluate(img => {
        const s=getComputedStyle(img), box=img.getBoundingClientRect();
        // In the original artwork the sun starts at row 179, the pennant at 303 and the pole ends at 844.
        const scale=Math.max(box.width/2100,box.height/1064);
        const offset=(box.height-1064*scale)*parseFloat(s.objectPosition.split(' ')[1])/100;
        return {
          framing: s.objectFit==='cover' && 303*scale+offset>0 && 844*scale+offset<box.height,
          sunTop: 179 * scale + offset,
        };
      });
      assert.ok(framing, `uncut, unstretched flag at ${width}px`);
      assert.ok(sunTop > 0, `sun top clearance at ${width}px: ${sunTop.toFixed(2)}px`);
    }
  }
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
test('Past Trips starts on Results: only opening Photos requests links for the chosen published year', async t => {
  const p = await open(t, {
    path: 'past-trips.html?year=2025', width: 320,
    init: `state.archive=[
      {edition_year:2024,venue:'Unpublished',published:false,legacy_photos:[{caption:'Private'}]},
      {edition_year:2025,venue:'Frisco',status:'completed',legacy_photos:[{caption:'Team shot'}]},
      {edition_year:2026,venue:'Kiawah',status:'completed',legacy_photos:[{caption:'Clubhouse'}]}];`,
  });
  const results = p.getByRole('tab', { name: 'Results', exact: true });
  const photos = p.getByRole('tab', { name: 'Photos', exact: true });
  await expect(p.locator('#legacy-tab-2025')).toHaveAttribute('aria-selected', 'true');
  assert.deepEqual(await p.evaluate(() => state.calls), ['full']);
  await expect(results).toHaveAttribute('aria-selected', 'true');
  await expect(p.locator('#legacyGallery')).toBeHidden();
  await expect(p.getByRole('tab', { name: /2024/ })).toHaveCount(0);
  await p.locator('#legacy-tab-2026').click();
  await expect(p.locator('#legacyDetails')).toContainText('Kiawah');
  assert.deepEqual(await p.evaluate(() => state.calls), ['full']);
  await results.press('ArrowRight');
  await expect(photos).toBeFocused();
  await expect(photos).toHaveAttribute('aria-selected', 'true');
  await expect(p.getByRole('tabpanel', { name: 'Photos', exact: true })).toBeVisible();
  await expect(p.locator('#legacyDetails')).toBeHidden();
  await expect(p.locator('#legacyGallery img')).toHaveAttribute('alt', 'Clubhouse');
  assert.deepEqual(await p.evaluate(() => state.calls), ['full', 'Clubhouse']);
  await photos.press('Home');
  await expect(results).toBeFocused();
  await expect(p.getByRole('tabpanel', { name: 'Results', exact: true })).toBeVisible();
  await expect(p.locator('#legacyGallery')).toBeHidden();
  await results.press('End');
  await expect(photos).toBeFocused();
  await expect(p.locator('#legacyGallery button')).toBeVisible();
  assert.deepEqual(await p.evaluate(() => state.calls), ['full', 'Clubhouse']);
  await photos.press('ArrowLeft');
  await p.locator('#legacy-tab-2026').press('ArrowLeft');
  await expect(p.locator('#legacy-tab-2025')).toBeFocused();
  await expect(p.locator('#legacyDetails')).toContainText('Frisco');
  assert.deepEqual(await p.evaluate(() => state.calls), ['full', 'Clubhouse']);
});

test('returning to Photos renews expired links, never while looking at Results', async t => {
  const p = await open(t, {
    path: 'past-trips.html',
    init: `state.archive = [{ edition_year:2026, venue:'Kiawah', status:'completed', legacy_photos:[{caption:'Gallery'}] }];`,
  });
  const photos = p.getByRole('tab', { name: 'Photos' });
  await photos.click();
  await expect(p.locator('#legacyGallery button')).toBeEnabled();
  await p.getByRole('tab', { name: 'Results' }).click();
  await p.clock.fastForward(3_600_000);
  assert.deepEqual(await p.evaluate(() => state.calls), ['full', 'Gallery']);
  await photos.click();
  await expect(p.locator('#legacyGallery button')).toBeEnabled();
  assert.deepEqual(await p.evaluate(() => state.calls), ['full', 'Gallery', 'Gallery']);
});

test('both archive views fit a short phone above the scorecards for the five published trips', async t => {
  const p = await open(t, {
    path: 'past-trips.html', width: 320, height: 568,
    init: `state.archive = ['Barefoot','Innisbrook','PGA Frisco','Kiawah','Pinehurst'].map((venue, i) =>
      ({ edition_year:2023 + i, venue, status:i === 4 ? 'planned' : 'completed' }));`,
  });
  await expect(p.locator('#legacyViews')).toBeVisible();
  for (const tab of await p.locator('#legacyViews button').all()) {
    const { y, height } = await tab.boundingBox();
    assert.ok(height >= 44 && y + height <= 568, `Tab extends to ${y + height}px`);
  }
  assert.deepEqual(await p.evaluate(() => state.calls), ['full']);
});

test('photo links are requested only on the selected archive tab; slow and missing ones cannot replace the new gallery', async (t) => {
  const p = await open(t, {
    path: 'past-trips.html',
    init: `state.archive=[
    {edition_year:2025,venue:'PGA Frisco',status:'completed',legacy_photos:[{caption:'Current'},{caption:'Missing'}]},
    {edition_year:2026,venue:'Kiawah',status:'completed',legacy_photos:[{caption:'Late'}]},
    {edition_year:2027,venue:'Pinehurst',status:'planned',legacy_photos:[]}];`,
  });
  await p.getByRole('tab', { name: 'Photos', exact: true }).click();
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
  await expect(p.locator('#legacyGallery button')).toBeFocused();
  await p.locator('#legacy-tab-2027').click();
  await expect(p.locator('#legacyGallery')).toContainText('No photos published for this trip.');
  await expect(p.locator('#legacyGallery img')).toHaveCount(0);
  assert.deepEqual(await p.evaluate(() => state.calls), ['full', 'Late', 'Current', 'Missing']);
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

test('game day puts an earlier activity ahead of the tee window and clears it once the activity passes', async t => {
  const p = await open(t, { width: 320, now: '2027-03-20T14:47:00Z' });
  const hero = p.locator('#nextTee'), activity = hero.locator('#nextActivity');
  await expect(hero.locator('#course')).toHaveText('Pinehurst No. 2');
  await expect(activity).toBeHidden();
  await p.clock.fastForward(120_000);
  await expect(activity).toBeVisible({ timeout: 1500 });
  await expect(activity).toContainText(/Up next.*Long drive competition.*3:30 PM ET/s);
  await expect(hero.locator('#nextLabel')).toHaveText('Next tee window');
  await expect(hero.locator('#course')).toHaveText('The Cradle');
  await expect(hero.locator('#nextWindow')).toHaveText('5:20–6:00 PM ET');
  await expect(p.locator('.row[data-upcoming=true]')).toContainText('Long drive competition');
  assert.equal(await hero.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
  await p.clock.fastForward(5 * 60 * 60 * 1000);
  await expect(activity).toBeHidden();
  await expect(hero).not.toContainText('Long drive competition');
  await expect(hero.locator('#course')).toHaveText('The Cradle');
});

test('a shared date wins over today and survives a Friday link, reload and read refresh without changing the clock', async t => {
  const p = await open(t, { path: 'index.html?day=2027-03-19#itinerary' });
  const active = p.locator('#sessionTabs [aria-selected=true]');
  await expect(active).toHaveAttribute('data-date', '2027-03-19', { timeout: 1200 });
  await expect(p.locator('#course')).toHaveText('Pinehurst No. 2');
  await expect(p.locator('#matchList')).toContainText('Pinehurst No. 3');
  await p.clock.fastForward(61_000);
  await expect(active).toHaveAttribute('data-date', '2027-03-19');
  await active.press('End');
  assert.equal(new URL(p.url()).search, '?day=2027-03-21');
  assert.equal(new URL(p.url()).hash, '#itinerary');
  await p.reload();
  await expect(active).toHaveAttribute('data-date', '2027-03-21');
  await p.locator('#showToday').click();
  await expect(active).toHaveAttribute('data-date', '2027-03-20');
  assert.equal(new URL(p.url()).search, '');
  for (const param of ['2027-03-30', '2027-03-19&day=2027-03-21', 'Friday']) {
    await p.goto(`${origin}/index.html?day=${param}#matches`);
    await expect(active).toHaveAttribute('data-date', '2027-03-20');
  }
});

test('Share day sends a clean public Friday URL, respects cancel and offers copy even without a share sheet', async t => {
  const p = await open(t, { path: 'index.html?unrelated=discard#matches', width: 320 });
  await p.evaluate(() => {
    window.shared = [];
    window.copied = [];
    Object.defineProperty(navigator, 'share', { configurable:true, value: async data => { shared.push(data); } });
    Object.defineProperty(navigator, 'clipboard', { configurable:true, value:{ writeText:async url => { copied.push(url); } } });
  });
  await p.getByRole('tab', { name:/Fri/ }).click();
  const share = p.getByRole('button', { name:/Share Friday/ });
  await expect(share).toBeVisible({timeout:1200});
  const url = 'https://herefordcup.github.io/?day=2027-03-19#itinerary';
  await share.click();
  assert.deepEqual(await p.evaluate(() => shared), [{title:'Hereford Cup · Friday, March 19', url}]);
  await p.evaluate(() => { Object.defineProperty(navigator, 'share', { value: async () => { throw new DOMException('Cancelled','AbortError'); } }); });
  await share.click();
  assert.deepEqual(await p.evaluate(() => copied), []);
  await p.evaluate(() => { Object.defineProperty(navigator, 'share', { value: undefined }); });
  await share.click();
  assert.deepEqual(await p.evaluate(() => copied), [url]);
  await expect(p.getByRole('status').filter({hasText:'Friday link copied'})).toBeVisible();
  await p.evaluate(() => { navigator.clipboard.writeText = async () => { throw Error('Clipboard unavailable'); }; });
  await share.click();
  await expect(p.getByRole('textbox',{ name:'Public itinerary link' })).toHaveValue(url);
  await p.getByRole('tab', { name:/Thu/ }).click();
  await expect(p.getByRole('textbox',{ name:'Public itinerary link' })).toHaveCount(0);
  await expect(p.getByRole('button', { name:/Share Thursday/ })).toBeVisible();
});

test('Directions uses the right arrival point, including separate Matchbox parking and Sandmines, never a guessed venue', async t => {
  const p = await open(t, {width:320, init:`state.feed.events.push(
    {title:'Tobacco Road',startsAt:'2027-03-18T18:12:00Z',eventType:'golf'},
    {title:'Dinner at The Deuce',startsAt:'2027-03-19T00:00:00Z',eventType:'meal'},
    {title:'Dinner',publicDetails:'Venue TBD.',startsAt:'2027-03-19T23:00:00Z',eventType:'meal'},
    {title:'Dinner at Pinehurst Brewing Company',startsAt:'2027-03-21T00:00:00Z',eventType:'meal'});` });
  const guide = p.locator('#itinerary');
  const check = async (day, destinations) => {
    await p.locator(`#date-2027-03-${day}`).click();
    const links = guide.getByRole('link',{ name:/Directions/ });
    await expect(links).toHaveCount(destinations.length,{timeout:1500});
    for (const [index, destination] of destinations.entries()) {
      const a = links.nth(index), url = new URL(await a.getAttribute('href'));
      assert.equal(url.origin + url.pathname,'https://www.google.com/maps/dir/');
      assert.deepEqual([...url.searchParams], [['api','1'], ['destination',destination]]);
      await expect(a).toHaveAttribute('rel', /noreferrer/);
      assert.ok((await a.boundingBox()).height >= 44);
    }
  };
  const clubhouse = '1 Carolina Vista Drive, Pinehurst, NC 28374';
  await check('18', ['1259 Rocky Fork Church Road, Sanford, NC 27332', '442 Tobacco Road, Sanford, NC 27332', clubhouse]);
  await check('19', [clubhouse]);
  await check('20', [clubhouse,clubhouse,'300 Magnolia Road, Pinehurst, NC 28374']);
  await check('21', ['1075 Sandmines Crossing, Aberdeen, NC 28315']);
  await p.evaluate(() => { state.feed.tournament.name = 'Another trip'; dispatchEvent(new Event('online')); });
  await expect(guide.getByRole('link',{ name:/Directions/ })).toHaveCount(0);
});

test('public itinerary offers day sharing and venue directions without calendar actions', async t => {
  const page = await open(t, { width: 320, init: `
    state.feed.events[0].teeTimes = ['2027-03-18T15:52:00Z','2027-03-18T20:32:00Z'];` });
  const schedule = page.locator('#itinerary');
  for (const day of ['Thursday', 'Friday', 'Saturday', 'Sunday']) {
    await schedule.getByRole('tab', { name: new RegExp(day.slice(0, 3)) }).click();
    await expect(schedule.getByRole('button', { name: `Share ${day}’s public itinerary` })).toBeVisible();
    await expect(schedule.getByRole('link', { name: /Directions/ }).first()).toBeVisible();
    await expect(schedule.locator('.itinerary-card button, [download], [href*="calendar.google.com"], dialog')).toHaveCount(0, { timeout: 1200 });
    if (day === 'Thursday') await expect(schedule.locator('.tee-list time')).toHaveText(['11:52 AM', '4:32 PM']);
    if (day === 'Saturday') await expect(schedule.locator('.itinerary-card').filter({hasText:'Long drive competition'}).locator('a, button')).toHaveCount(0);
  }
  assert.equal(await page.evaluate(() => performance.getEntriesByType('resource').some(r => r.name.includes('itinerary-calendar.js'))), false);
});
