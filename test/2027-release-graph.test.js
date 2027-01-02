import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Follow the HTML through real static and literal lazy imports. A new HTML entry URL alone
// will not update an old cached module under an unchanged child URL.
const root=new URL('../',import.meta.url), rules='cup-rules-2027-1', play='cup-play-1';
const skills='skills-result-1', notifications='email-notices-1';
const teeTimes='itinerary-tee-times-1';
const rosterKey='cup-rosters-1', draftKey='draft-handoff-1';
const weekend = 'cup-weekend-2';
const weekendAssets = new Set(['src/admin.js','src/admin-workspaces.js','src/admin-activation.js','src/app.js','src/portal.js',
  'src/cup-matchups.js','src/cup-side-card.js','src/cup-side-card-model.js','src/cup-standings.js','src/stats.js']);
const scoringAssets = new Set(['src/admin.js', 'src/app.js', 'src/portal.js', 'src/past-trips.js', 'src/player-access.js',
  'src/trip-results.js', 'src/supabase.js', 'src/scorecard-hole-editor.js', 'src/stats.js',
  'src/admin-scorecard.js', 'src/team-correction-editor.js', 'src/score-correction-state.js']);
const toolsAssets = new Set(['src/app.js','src/invitation.js','src/portal.js','src/member-itinerary.js',
  'src/itinerary-tools.js']);
const polishAssets = new Set(['src/legacy.js','src/trip-results.js','src/past-trips.js']);
const itineraryAssets = new Set(['src/trip-clock.js']);
const landingAssets = new Set(['src/player-access.js','src/admin.js','src/supabase.js']);
const draftAssets=new Set(['src/admin.js','src/portal.js','src/competition-hub.js','src/cup-matchups.js','src/captain-draft.js']);
const rosterAssets=new Set(['src/portal.js','src/cup-team-rosters.js','src/weekend-next.js','src/competition-hub.js','src/cup-matchups.js','src/captain-draft.js','src/admin.js']);
const teeTimeAssets=new Set(['src/app.js','src/portal.js','src/member-itinerary.js','src/itinerary-tee-times.js']);
const notificationAssets=new Set(['src/admin.js','src/past-trips.js','src/portal.js','src/supabase.js']);
const outcomeAssets=new Set(['src/skills-contests.js','src/competition-hub.js','src/admin-workspaces.js','src/weekend-admin-target.js','src/admin.js','src/cup-matchups.js','src/portal.js']);
const matchupAssets=new Set(['src/admin.js','src/app.js','src/past-trips.js','src/portal.js','src/supabase.js','src/competition-hub.js',
  'src/cup-legacy-setup.js','src/cup-matchups.js','src/cup-side-card-model.js','src/cup-side-card.js','src/cup-side-plan.js','src/cup-standings.js','src/pair-scramble.js',
  'src/texas-scramble-planner.js','src/weekend-admin-target.js','src/weekend-next-cards.js','src/weekend-next.js']);
const required=new Set(['src/admin.js','src/portal.js','src/cup-2027-rules.js','src/golf.js','src/match-results.js','src/match-planning.js','src/formats.js','src/supabase.js','src/weekend-next-cards.js',
  'src/skills-contests.js','src/friday-tee-sheet-editor.js','src/friday-tee-sheet-model.js','src/pair-scramble-plan.js']);

test('all released pages reach the 2027 competition rules without an old cached module on any path',async()=>{
  const inbound=new Map(), visited=new Set();
  async function visit(path){
    if(visited.has(path))return;visited.add(path);
    const text=await readFile(new URL(path,root),'utf8');
    const urls=path.endsWith('.html')?[...text.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/g)].map(m=>m[1]):
      [...text.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)["'](\.[^"']+)["']/g)].map(m=>m[1]);
    for(const spec of urls){
      const u=new URL(spec,'https://local.invalid/'+path);if(u.origin!=='https://local.invalid'||!u.pathname.endsWith('.js'))continue;
      const child=u.pathname.slice(1);if(!inbound.has(child))inbound.set(child,[]);
      inbound.get(child).push({path,version:u.searchParams.get('v')});await visit(child);
    }
  }
  for(const entry of ['admin.html','portal.html','index.html','past-trips.html'])await visit(entry);
  const covered=new Set();
  function fresh(path){
    if(covered.has(path)||path.endsWith('.html'))return;covered.add(path);
    const edges=inbound.get(path);assert.ok(edges?.length,`Missing release asset: ${path}`);
    const key=weekendAssets.has(path) ? weekend : scoringAssets.has(path) ? 'cup-scoring-1' : toolsAssets.has(path) ? 'cup-day-links-1' : polishAssets.has(path) ? 'cup-polish-1' : itineraryAssets.has(path) ? 'pinehurst-days-1' : landingAssets.has(path) ? 'pinehurst-weekend-1'
      : draftAssets.has(path) ? draftKey : rosterAssets.has(path) ? rosterKey : teeTimeAssets.has(path) ? teeTimes
      : notificationAssets.has(path)?notifications:outcomeAssets.has(path)?skills:matchupAssets.has(path)?play:rules;
    for(const edge of edges){assert.equal(edge.version,key,`${edge.path} must load ${path} at its released version`);fresh(edge.path);}
  }
  for(const file of [...required,...weekendAssets,...scoringAssets,...toolsAssets,...polishAssets,...itineraryAssets,...landingAssets,...matchupAssets,...outcomeAssets,...teeTimeAssets,...rosterAssets])fresh(file);
  const portal=await readFile(new URL('portal.html',root),'utf8');
  const shell=await readFile(new URL('src/cup-matchups.js',root),'utf8');
  assert.ok(portal.includes(`href="cup-matchups.css?v=${play}"`),'Portal loads the matchup-list styles');
  assert.ok(portal.includes(`href="cup-team-rosters.css?v=${rosterKey}"`),'Portal loads the aligned roster styles');
  assert.ok(shell.includes(`new URL('../cup-side-card.css?v=${weekend}', import.meta.url)`),'The selected card loads its own versioned styles');
  for (const [page,css] of [['portal','portal'],['admin','portal'],['admin','admin-workspaces'],['index','cup-home']]) {
    const html = await readFile(new URL(`${page}.html`,root),'utf8');
    const styleKey = css === 'cup-home' ? 'cup-desktop-1' : weekend;
    assert.ok(html.includes(`href="${css}.css?v=${styleKey}"`),`${page} loads this release's ${css} styles`);
  }
  for(const file of ['cup-matchups.css','cup-side-card.css'])assert.ok((await readFile(new URL(file,root),'utf8')).length>0);
});

test('both itinerary entrypoints ship directions and sharing without calendar export code or a personal start reader', async () => {
  for (const path of ['src/app.js','src/itinerary-tools.js','src/member-itinerary.js','src/portal.js','src/cup-matchups.js','itinerary-tee-times.css']) {
    const source = await readFile(new URL(path, root), 'utf8');
    assert.doesNotMatch(source, /itinerary-calendar|calendarStarts|trip-calendar|calendar\.google\.com|text\/calendar|add to calendar/i, path);
  }
});
