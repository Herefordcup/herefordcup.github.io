import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const text = path => readFile(new URL(path, root), 'utf8');

test('each entrypoint is versioned while unchanged scoring imports retain their release key', async () => {
  const key = 'compact-scorecard-1';
  for (const [page, entry] of [['index', 'app'], ['portal', 'portal'], ['admin', 'admin'], ['past-trips', 'past-trips']]) {
    const [html, js] = await Promise.all([text(`${page}.html`), text(`src/${entry}.js`)]);
    const featurePage = ['portal','admin'].includes(page);
    const entryKey = featurePage ? 'weekend-flow-1' : 'skills-place-archive-1';
    assert.ok(html.includes(`src="src/${entry}.js?v=${entryKey}"`), `${page} loads this release's entrypoint`);
    if (page === 'portal') assert.ok(js.includes("from './member-itinerary.js?v=portal-itinerary-days-1'"), 'Portal retains the existing itinerary module');
    if (['portal','admin'].includes(page)) {
      assert.ok(js.includes(`from './competition-hub.js?v=${entryKey}'`));
      assert.ok(html.includes('href="competition-tools.css?v=competition-2027-1"'), 'shared scoring styles are unchanged');
    }
    assert.ok(js.includes(`from './supabase.js?v=${featurePage ? entryKey : key}'`), `${entry} loads its version of the data client`);
  }
  const admin = await text('src/admin.js');
  assert.ok(admin.includes("from './admin-helpers.js?v=competition-2027-1'"));
  for (const name of ['team-correction-editor', 'texas-scramble-planner', 'match-results']) {
    assert.ok(admin.includes(`from './${name}.js?v=${key}'`), `Admin loads this release's ${name}`);
  }
});
