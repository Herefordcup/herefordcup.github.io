import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const origin = 'http://127.0.0.1';
const tournament = { name: 'Hereford Cup 2027', editionYear: 2027, startsOn: '2027-03-18', endsOn: '2027-03-21', status: 'setup' };
const events = [
  { title: 'Tobacco Road', eventType: 'golf', startsAt: '2027-03-18T17:00:00Z', timePrecision: 'tbd', isCompetitive: false, publicDetails: 'Optional, non-competition round.' },
  { title: 'Thursday dinner', eventType: 'meal', startsAt: '2027-03-19T00:00:00Z', isCompetitive: false },
  { title: 'Pinehurst No. 3', eventType: 'golf', startsAt: '2027-03-19T12:00:00Z', endsAt: '2027-03-19T12:32:00Z', isCompetitive: true },
  { title: 'Friday dinner', eventType: 'meal', startsAt: '2027-03-19T23:00:00Z', isCompetitive: false },
  { title: 'Long drive', eventType: 'activity', startsAt: '2027-03-20T19:30:00Z', isCompetitive: true },
  { title: 'Shuttle', eventType: 'travel', startsAt: '2027-03-21T17:30:00Z', timePrecision: 'approximate', isCompetitive: false },
];
let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome' }); });
after(async () => { await browser?.close(); });

// Real public page and assets with an anonymous, disposable preview response. No network passthrough.
async function openPage(t, { width = 390, feed = { tournament, events, matches: [] } } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 844 }, timezoneId: 'Asia/Tokyo', serviceWorkers: 'block' });
  await page.clock.setFixedTime(new Date('2027-02-01T12:00:00Z'));
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || route.request().method() !== 'GET') return route.abort();
    if (url.pathname === '/src/supabase.js') return route.fulfill({ contentType: 'text/javascript', body: `
      export const loadLegacyArchive = async () => [];
      export const loadPublicTournamentPreview = async () => ${feed === 'unavailable' ? '{ throw Error("unavailable"); }' : `(${JSON.stringify(feed)})`};` });
    if (!/^\/(index\.html|cup-home\.css|player-access\.css|assets\/pinehurst\/[\w.-]+|itinerary-tee-times\.css|src\/[\w-]+\.js|assets\/icon\.svg)$/.test(url.pathname)) return route.abort();
    return route.fulfill({ path: fileURLToPath(new URL(`..${url.pathname}`, import.meta.url)) });
  });
  await page.goto(`${origin}/index.html`);
  await page.locator('#previewStatus[data-state]').waitFor();
  t.after(() => assert.deepEqual(errors, []));
  return page;
}

test('a signed-out golfer can find and open the trip itinerary from the phone homepage', async t => {
  const page = await openPage(t, { width: 320 });
  const link = page.getByRole('link', { name: 'View trip itinerary', exact: true });
  await expect(link).toBeVisible({ timeout: 1000 });
  await link.click();
  assert.equal(new URL(page.url()).hash, '#itinerary');
  const schedule = page.locator('#itinerary');
  await expect(schedule.getByRole('heading', { name: 'Trip itinerary' })).toBeVisible();
  await expect(schedule.getByText('Tobacco Road', { exact: true })).toBeVisible();
  assert.equal(await schedule.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
  // Old shared match links still lead to this same schedule.
  assert.equal(await page.locator('#matches').evaluate(el => el.contains(document.querySelector('#sessionTabs'))), true);
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(page.getByRole('navigation').getByRole('link', { name: 'Itinerary', exact: true })).toHaveAttribute('href', '#itinerary');
});

test('Pinehurst Thursday is OPTIONAL and Friday starts DAY 1 without changing any activities', async t => {
  const page = await openPage(t, { width: 320 });
  const guide = page.locator('#itinerary');
  const optional = guide.getByRole('tab', { name: /optional/i });
  await expect(optional).toHaveCount(1, { timeout: 1000 });
  await expect(optional.locator('span')).toHaveText('OPTIONAL', { timeout: 1000 });
  const expectedLines = ['OPTIONAL\nThu, Mar 18', 'DAY 1\nFri, Mar 19', 'DAY 2\nSat, Mar 20', 'DAY 3\nSun, Mar 21'];
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    assert.deepEqual(await guide.getByRole('tab').allInnerTexts(), expectedLines);
    await expect(optional).toHaveAccessibleName('OPTIONAL Thu, Mar 18');
    await expect(guide.getByRole('tab').nth(1)).toHaveAccessibleName('DAY 1 Fri, Mar 19');
    assert.equal(await optional.evaluate(tab => {
      const label = tab.querySelector('span');
      const range = document.createRange(); range.selectNodeContents(label);
      return range.getClientRects().length === 1 && tab.scrollWidth <= tab.clientWidth + 1;
    }), true, `Optional should fit on one line at ${width}px`);
  }
  const card = name => guide.getByRole('article').filter({ has: page.getByText(name, { exact: true }) });
  await expect(card('Tobacco Road')).toContainText('Time TBD');
  await expect(card('Thursday dinner')).toContainText('8:00 PM');
  await expect(guide.locator('.event-badge')).toHaveText(['Itinerary', 'Itinerary']);
  await expect(guide).not.toContainText(/\brequired\b/i);
  await guide.getByRole('tab', { name: /Fri/ }).click();
  await expect(guide.locator('.event-badge')).toHaveText(['Cup event', 'Itinerary']);
  await expect(card('Pinehurst No. 3')).toContainText('8:00–8:32 AM');
  await guide.getByRole('tab', { name: /Sat/ }).click();
  await expect(guide.locator('.event-badge')).toHaveText(['Cup event']);
  await guide.getByRole('tab', { name: /Sun/ }).click();
  await expect(card('Shuttle')).toContainText('Around 1:30 PM');
  await expect(guide.locator('.event-badge')).toHaveText(['Itinerary']);
  await expect(guide.getByText('Pairings will appear after they are published.')).toBeVisible();
  await optional.click();
  await expect(optional).toHaveAttribute('aria-selected', 'true');
  await expect(card('Thursday dinner')).toBeVisible();
});

test('a partial Pinehurst schedule keeps the Cup day numbers attached to their dates', async t => {
  const page = await openPage(t, { feed: { tournament, events: events.slice(-2), matches: [] } });
  assert.deepEqual(await page.getByRole('tab').allInnerTexts(), ['DAY 2\nSat, Mar 20', 'DAY 3\nSun, Mar 21']);
});

test('public tee-time cards show only the five distinct Eastern starts in compact columns', async t => {
  const golf = { eventType: 'golf', isCompetitive: false, publicDetails: 'Optional, non-competition round.', timePrecision: 'exact' };
  const friday = events[2];
  const feed = { tournament, matches: [], events: [friday, events[1],
    { ...golf, title: 'Tobacco Road', course: 'Tobacco Road Golf Club', startsAt: '2027-03-18T18:12:00Z', teeTimes: ['2027-03-18T18:12:00Z','2027-03-18T18:24:00Z','2027-03-18T18:36:00Z'] },
    { ...golf, title: 'The Matchbox', course: 'Tobacco Road’s 12-hole par-3 course.', startsAt: '2027-03-18T15:52:00Z', teeTimes: ['2027-03-18T15:52:00Z','2027-03-18T20:32:00Z'] },
  ] };
  const page = await openPage(t, { width: 320, feed });
  const guide = page.locator('#itinerary'), cards = guide.getByRole('article');
  for (const width of [320,1280]) {
    await page.setViewportSize({ width, height: 900 });
    assert.deepEqual(await cards.locator('.itinerary-details strong').allTextContents(), ['The Matchbox','Tobacco Road','Thursday dinner']);
    for (const [i, times] of [['11:52 AM','4:32 PM'],['2:12 PM','2:24 PM','2:36 PM']].entries()) {
      const card = cards.nth(i), column = card.locator('.itinerary-time');
      assert.deepEqual(await column.locator('li').allTextContents(), times, 'one plain clock on each row');
      const clocks = column.locator('li time');
      assert.deepEqual(await clocks.allTextContents(), times);
      assert.ok(await clocks.evaluateAll(els => els.every((el,i) => el.dateTime && parseFloat(getComputedStyle(el).fontSize) >= 14 && parseFloat(getComputedStyle(el).fontSize) < parseFloat(getComputedStyle(el.closest('article').querySelector('strong')).fontSize) && (!i || el.getBoundingClientRect().top >= els[i-1].getBoundingClientRect().bottom - 1))));
      assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      await expect(card).toContainText('Optional, non-competition round.');
    }
    await expect(cards.first()).toContainText('Golf · Tobacco Road’s 12-hole par-3 course.');
    await expect(guide).not.toContainText(/Time TBD|11:12|Confirmed|Gilbert|foursome|players|Preview only/i);
  }
  await guide.getByRole('tab', { name: /Fri/ }).click();
  assert.equal(await cards.count(), 1);
  await expect(cards.locator('.itinerary-time')).toHaveText('8:00–8:32 AM');
});

test('published pairings remain visible without attendance labels, private notes or unpublished lineups', async t => {
  const match = { name: 'Friday pairing', startsAt: '2027-03-19T13:00:00Z', status: 'scheduled',
    segments: [{ segmentNumber: 1, format: 'fourball', status: 'scheduled', pairings: [
      { team: 'cardinal', displayName: 'Blue golfer' }, { team: 'silver', displayName: 'White golfer' },
    ] }] };
  const page = await openPage(t, { feed: { tournament: { ...tournament, status: 'open' },
    events: [{ ...events[2], notes: 'Member-only meeting place' }], matches: [match, { ...match, name: 'Unpublished lineup', segments: [] }] } });
  const published = page.getByRole('article').filter({ hasText: 'Friday pairing' });
  await expect(published).toContainText('Blue golfer');
  await expect(published).toContainText('White golfer');
  await expect(published).not.toContainText(/\b(?:required|optional)\b/i);
  await expect(page.getByRole('tab', { name: /optional/i })).toHaveCount(0);
  await expect(page.getByText('Member-only meeting place')).toHaveCount(0);
  await expect(page.getByText('Unpublished lineup')).toHaveCount(0);
  await expect(page.locator('#pairingNotice')).toBeHidden();
});

test('other editions, empty schedules and failed reads never invent an optional day', async t => {
  for (const [feed, expected] of [
    [{ tournament: { ...tournament, name: 'Different cup' }, events, matches: [] }, 'ready'],
    [{ tournament: { ...tournament, editionYear: 2028 }, events, matches: [] }, 'ready'],
    [{ tournament, events: [], matches: [] }, 'ready'], [null, 'empty'], ['unavailable', 'unavailable'],
  ]) {
    const page = await openPage(t, { feed });
    await expect(page.locator('#previewStatus')).toHaveAttribute('data-state', expected);
    await expect(page.getByRole('tab', { name: /optional/i })).toHaveCount(0);
    if (feed?.events?.length) {
      assert.deepEqual(await page.locator('#sessionTabs .day-label').allTextContents(), ['DAY 1', 'DAY 2', 'DAY 3', 'DAY 4']);
    }
    await expect(page.locator('#itinerary')).not.toContainText(/\brequired\b/i);
  }
});