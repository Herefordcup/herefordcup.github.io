import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const text = path => readFile(new URL(path, root), 'utf8');

test('each entrypoint is versioned while unchanged scoring imports retain their release key', async () => {
  const key = 'compact-scorecard-1';
  const entryKey = 'cup-play-1';
  const notificationKey = 'email-notices-1';
  const rosterKey = 'cup-rosters-1';
  for (const [page, entry] of [['index', 'app'], ['portal', 'portal'], ['admin', 'admin'], ['past-trips', 'past-trips']]) {
    const [html, js] = await Promise.all([text(`${page}.html`), text(`src/${entry}.js`)]);
    const featurePage = ['portal','admin'].includes(page);

    const usesTeeTimes = page === 'index' || page === 'portal';
    const teeTimeKey = 'itinerary-tee-times-1';
    const pageKey = featurePage ? rosterKey : usesTeeTimes ? teeTimeKey : notificationKey;
    assert.ok(html.includes(`src="src/${entry}.js?v=${pageKey}"`), `${page} loads this release's entrypoint`);
    if (usesTeeTimes) assert.ok(html.includes(`href="itinerary-tee-times.css?v=${teeTimeKey}"`), 'both itinerary pages load the compact time styles');
    if (page === 'portal') assert.ok(js.includes(`from './member-itinerary.js?v=${teeTimeKey}'`), 'Portal loads the grouped itinerary module');
    if (featurePage) {
      assert.ok(js.includes(`from './competition-hub.js?v=${rosterKey}'`));
      assert.ok(html.includes('href="competition-tools.css?v=competition-2027-1"'), 'shared scoring styles are unchanged');
    }
    assert.ok(js.includes(`from './supabase.js?v=${notificationKey}'`), `${entry} loads the matching data client`);
  }
  const admin = await text('src/admin.js');
  assert.ok(admin.includes("from './admin-helpers.js?v=competition-2027-1'"));
  for (const name of ['team-correction-editor', 'texas-scramble-planner', 'match-results']) {
    const version = name === 'texas-scramble-planner' ? entryKey : name === 'match-results' ? 'cup-rules-2027-1' : key;
    assert.ok(admin.includes(`from './${name}.js?v=${version}'`), `Admin loads this release's ${name}`);
  }
});
