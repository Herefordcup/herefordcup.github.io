import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { chromium } from '@playwright/test';
import { verifyPublicScore } from '../e2e/helpers/rules2027-journey.mjs';

test('hosted standings checks accept half-point and integer labels on the real public page', async t => {
  const origin = 'http://127.0.0.1:54321';
  const edition = { name:'Competition QA 2027', edition_year:2027, starts_on:'2027-03-18', ends_on:'2027-03-21', status:'live' };
  const feed = { tournament:{ name:edition.name, editionYear:2027, startsOn:'2027-03-18', endsOn:'2027-03-21', status:'live' }, events:[], matches:[] };
  const browser = await chromium.launch({ channel:'chrome' }); t.after(() => browser.close());
  const page = await browser.newPage({ baseURL:origin, serviceWorkers:'block' });
  // Substitute only data access; serve the real index, styles and renderer. No network passthrough.
  await page.route('**/*', route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (request.method() === 'POST' && url.pathname === '/rest/v1/rpc/get_public_tournament_preview') return route.fulfill({ json:feed });
    if (request.method() !== 'GET') return route.abort();
    if (url.pathname === '/src/supabase.js') return route.fulfill({ contentType:'text/javascript', body:`
      export const loadLegacyArchive = async () => [];
      export const loadPublicTournamentPreview = () => fetch('/rest/v1/rpc/get_public_tournament_preview', {method:'POST'}).then(r => r.json());` });
    if (!/^\/(index\.html|cup-home\.css|player-access\.css|itinerary-tee-times\.css|assets\/pinehurst\/[\w.-]+|src\/[\w-]+\.js|assets\/icon\.svg)$/.test(url.pathname)) return route.abort();
    return route.fulfill({ path:fileURLToPath(new URL(`..${url.pathname}`, import.meta.url)) });
  });

  const verify = stage => verifyPublicScore(page, edition, stage, origin);
  for (const [stage, totals, labels] of [
    ['tied', { blue:6.5, white:6.5 }, ['6½','6½']],
    ['corrected', { blue:6, white:7 }, ['6','7']],
  ]) {
    feed.totals = totals;
    await verify(stage);
    assert.ok(same(await page.locator('#cardinalTotal:visible, #silverTotal:visible').allInnerTexts(), labels), 'unexpected public score labels');
  }

  // Both of these still render 6 and 7. Neither is the expected numeric receipt for this edition.
  feed.totals.blue = '6';
  await assert.rejects(verify('corrected'), { message:'2027 acceptance: signed-out preview has the expected numeric totals.' });
  feed.totals.blue = 6;
  feed.tournament.startsOn = '2027-03-19';
  await assert.rejects(verify('corrected'), { message:'2027 acceptance: signed-out preview identifies the canonical edition.' });
  feed.tournament.startsOn = edition.starts_on;
  // Conversely, a valid receipt is not enough if one of the public scores is hidden.
  await page.addInitScript(() => addEventListener('DOMContentLoaded', () => { document.querySelector('#silverTotal').style.visibility = 'hidden'; }));
  await assert.rejects(verify('corrected'), { message:'2027 acceptance: signed-out standings agree with this scorecard state.' });
});