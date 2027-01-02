import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import { at, course, draft, edition, fourth, golfer, group, native, pair, partner, rival, roster, tee, uuid } from './fixtures/weekend-next.mjs';

// Real portal, real DOM and route handlers; only the authenticated transport is replaced.
// This lane tests the separate side-card module's public mount contract, not its scoring engine.
const origin = 'http://127.0.0.1';
const ok = data => ({ data, error: null });
let chrome;
before(async () => { chrome = await chromium.launch({ channel: 'chrome', args: ['--disable-background-networking'] }); });
after(async () => { await chrome?.close(); });

function state() {
  const tournament = { id: edition, name: 'Synthetic Cup', slug: 'hereford-cup-2027', edition_year: 2027, status: 'open' };
  const players = roster.map(p => ({ user_id: p.id, team: p.team, status: 'active', role: 'player', profiles: { display_name: p.name, handicap_index: 8 } }));
  const data = { tournament, profile: { id: golfer, display_name: 'Golfer', role: 'player', handicap_index: 8 },
    memberships: [{ status: 'active', role: 'player', team: 'cardinal', tournaments: tournament }], players, courses: [course],
    matches: [], assignments: [], events: [], segments: [], rounds: [], statistics: [], commentaries: [], rules: [], scrambleSquads: [], holeOutcomes: [] };
  return { data, matches: [], pairs: [], fullPairs: [], sheet: null, calls: [], fullReads: [], writes: [] };
}
function ordinary(n, name = 'Clubhouse group') {
  const row = native('ordinary', n, at('12'));
  row.matches.name = name; row.matches.cup_tee_id = tee.id;
  Object.assign(row.matches.match_segments[0], { end_hole: 9, handicap_allowance: 90, scoring_mode: 'net' });
  return row;
}
const sideModule = `export function mountCupSideCard(host, options) {
  window.mounts ??= []; window.mounts.push([options.tournamentId,options.matchId,options.teeId,options.userId]); window.sideOptions=options;
  const label=document.createElement('label'), input=document.createElement('input'); label.textContent='Synthetic partner gross'; label.append(input); host.append(label);
  return { hasDraft:()=>!!input.value, isBusy:()=>!!window.sideBusy, refresh(){}, dispose(){label.remove();} };
}`;
async function open(t, s) {
  const page = await chrome.newPage({ viewport: { width: 360, height: 660 }, timezoneId: 'America/Los_Angeles', serviceWorkers: 'block' });
  t.after(() => page.close()); page.setDefaultTimeout(5000);
  const errors = []; page.on('pageerror', e => errors.push(e.message)); t.after(() => assert.deepEqual(errors, []));
  await page.context().setOffline(true);
  await page.clock.install({ time: new Date('2027-03-19T11:00:00Z') });
  await page.exposeFunction('rpc', async (name, args) => {
    s.calls.push(name);
    if (name === 'get_competition_totals') return ok({ blue: 0, white: 0, event_count: 0, pending_count: 0 });
    if (name === 'get_captain_draft') return ok({ ...draft, status: 'complete' });
    if (name === 'get_friday_tee_sheet') return ok({ tournament_id: edition, sheet: s.sheet });
    if (name === 'get_pair_scramble_cards') return ok(s.fullPairs);
    s.writes.push({ name, args }); return s.write?.(name, args) ?? { error: { code: '42501', message: 'Unexpected write' } };
  });
  await page.exposeFunction('read', async (table, fields, filters, single) => {
    s.calls.push(table);
    if (table === 'tournaments') { assert.deepEqual(filters, { id: edition }); return ok({ ...s.data.tournament, legacy_editions: [] }); }
    if (table === 'texas_scramble_hole_scores') {
      await s.beforeHole?.(filters);
      return ok(s.texasScores.find(row => Object.entries(filters).every(([k,v]) => row[k] === v)) ?? null);
    }
    if (table === 'tournament_memberships') { assert.equal(filters.tournament_id, edition); return ok(s.data.players); }
    if (table === 'pair_scramble_matches') {
      assert.deepEqual(JSON.parse(filters.roster), [{ user_id: golfer }]); assert.equal(filters.tournament_id, edition); return ok(s.pairs);
    }
    assert.equal(table, 'match_players'); assert.equal(filters.user_id, golfer); assert.equal(filters['matches.tournament_id'], edition);
    if (!single) return ok(s.matches);
    assert.equal(filters['matches.rounds.user_id'], golfer); s.fullReads.push(filters.match_id);
    const row = structuredClone(s.matches.find(r => r.matches.id === filters.match_id) ?? null);
    if (row?.matches.texas_scramble_squads) row.matches.texas_scramble_squads.texas_scramble_hole_scores = s.texasScores ?? [];
    await s.beforeFull?.(filters.match_id); return ok(row);
  });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || route.request().method() !== 'GET' || !/^\/(portal\.html|[\w-]+\.css|src\/[\w-]+\.js|assets\/icon\.svg)$/.test(url.pathname)) return route.abort();
    const js = body => route.fulfill({ contentType: 'text/javascript', body });
    if (url.pathname === '/src/config.js') return js("export const hasSupabaseConfig=()=>true, SUPABASE_URL=location.origin, SUPABASE_PUBLISHABLE_KEY='';");
    if (url.pathname === '/src/cup-side-card.js') return js(sideModule);
    if (url.pathname === '/cup-side-card.css') return route.fulfill({ contentType: 'text/css', body: '/* companion fixture */' });
    if (url.pathname === '/src/supabase.js' && !url.searchParams.has('fixture')) return js(`export * from './supabase.js?fixture';
      import { correctTeamScoreEntry as correct } from './supabase.js?fixture';
      const data=${JSON.stringify(s.data)}; window.fixtureData=data;
      export const getCurrentSession=async()=>({user:{id:window.testActor ?? data.profile.id}}), requestTournamentMembership=async()=>{},
        loadPlayerData=async()=>data, loadOwnTournamentMemberships=async()=>data.memberships,
        correctTeamScoreEntry=p=>correct(p,{rpc:window.rpc}),
        selectTexasScrambleCourseTee=(p)=>window.rpc('select_texas_scramble_course_tee',p), submitTexasScrambleHole=p=>window.rpc('submit_texas_scramble_hole',p),
        submitMatchHoleOutcome=p=>window.rpc('submit_match_hole_outcome',p), saveRound=p=>window.rpc('save_round',p),
        generateMatchCommentary=id=>window.rpc('generate_match_commentary',{id});
      export const getSupabase=async()=>({rpc:window.rpc,from(table){let fields;const filters={};return {select(f){fields=f;return this},eq(k,v){filters[k]=v;return this},
        in(k,v){filters[k]=v;return this},contains(k,v){filters[k]=v;return this},order(){return this},limit(){return this},maybeSingle(){return window.read(table,fields,filters,true)},
        then(a,b){return window.read(table,fields,filters,false).then(a,b)}}}});`);
    const contentType = { html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml' }[url.pathname.split('.').at(-1)];
    await route.fulfill({ contentType, body: await readFile(new URL(`..${url.pathname}`, import.meta.url)) });
  });
  await page.goto(`${origin}/portal.html`);
  await expect(page.locator('#weekendNextDetail')).not.toHaveText('Checking your next step…');
  return page;
}
const nav = (page, name) => page.locator('#memberNav').getByRole('button', { name, exact: true }).click();
const match = (page, id) => page.locator(`#cupMatchups [data-cup-match-id="${id}"]`);
async function noSetup(page) {
  const play = page.locator('#scoreView');
  await expect(play.locator('#courseSelect:visible,#teeSelect:visible,#matchSelect:visible,#holeRangeSelect:visible,#handicapIndex:visible,[data-pair-select="match"]:visible')).toHaveCount(0);
  await expect(play).not.toContainText(/(?:^|\n)(?:Personal round|Standalone gross scorecard)(?:\n|$)/, { useInnerText: true });
  await expect(play.locator('[data-competition-member="pairs"]')).toBeHidden();
}

test('Play shows just the member’s physical matchup, with its players, Eastern time, course, tee and nine; it never auto-opens', async t => {
  const s = state(), own = ordinary(40), other = ordinary(41, 'Another Blue group'), settled = ordinary(42, 'Already posted');
  other.matches.match_segments[0].match_segment_players = other.matches.match_segments[0].match_segment_players.filter(p => p.user_id !== golfer);
  settled.matches.status = 'final'; s.matches = [other, settled, own];
  const page = await open(t, s); assert.deepEqual(s.fullReads, []);
  await nav(page, 'Play'); const list = page.locator('#cupMatchups'), choice = match(page, own.matches.id);
  await expect(list.getByRole('button')).toHaveCount(1); await expect(choice).toBeVisible();
  for (const text of ['Clubhouse group','Partner','Opponent','Other opponent','Pinehurst No. 3','White','8:16 AM ET','1–9']) await expect(choice).toContainText(text);
  await expect(list).not.toContainText(/Another Blue group|Already posted/); await noSetup(page);
  assert.deepEqual(s.fullReads, []); assert.deepEqual(s.writes, []); assert.ok(!s.calls.includes('get_pair_scramble_cards'));
});

test('a tap opens exactly one bound side card; Back and refocus keep the original draft separate from another tee time', async t => {
  const s = state(), first = ordinary(44,'Front group'), second = ordinary(45,'Back group');
  second.matches.starts_at = at('18'); Object.assign(second.matches.match_segments[0], { start_hole:10, end_hole:18 });
  s.matches = [second, first];
  const page = await open(t,s), back = page.locator('[data-cup-back]'); await nav(page,'Play');
  await expect(page.locator('#cupMatchups button')).toHaveCount(2);
  await expect(match(page,second.matches.id)).toContainText('10–18');
  await match(page,first.matches.id).click(); const gross = page.getByLabel('Synthetic partner gross');
  await expect(gross).toBeVisible(); await expect(back).toBeVisible(); await expect(page.locator('#cupMatchups')).toBeHidden(); await noSetup(page);
  assert.deepEqual(await page.evaluate(()=>window.mounts), [[edition, first.matches.id, tee.id, golfer]]);
  await expect(page.locator('link[rel=stylesheet][href*="cup-side-card.css"]')).toHaveCount(1);
  await gross.fill('7'); await page.evaluate(()=>window.dispatchEvent(new Event('focus'))); await expect(gross).toHaveValue('7');
  await nav(page,'Home'); assert.equal(await page.evaluate(()=>window.sideOptions.isCurrent()),false);
  await nav(page,'Play'); await expect(match(page,first.matches.id)).toBeVisible(); await match(page,first.matches.id).click(); await expect(gross).toHaveValue('7');
  await back.click(); await expect(match(page,first.matches.id)).toBeFocused(); await expect(gross).toBeHidden();
  page.once('dialog', d=>d.dismiss()); await match(page,second.matches.id).click();
  await match(page,first.matches.id).click(); await expect(gross).toHaveValue('7');
  await page.evaluate(()=>{window.sideBusy=true;}); await back.click(); await expect(gross).toBeVisible(); await expect(page.locator('[data-cup-shell-status]')).toContainText(/saving/i);
  await page.evaluate(()=>{window.sideBusy=false;}); await back.click();
  page.once('dialog', d=>d.accept()); await match(page,second.matches.id).click(); await expect(gross).toHaveValue('');
  assert.deepEqual(await page.evaluate(()=>window.mounts), [[edition,first.matches.id,tee.id,golfer],[edition,second.matches.id,tee.id,golfer]]);
  assert.deepEqual(s.writes, []);
});

test('only matches that can award Cup points appear: no practice or unsegmented card, but a Texas squad with a zero starting total counts',async t=>{
  const s=state(), exhibition=ordinary(105,'Practice group'), unfinished=ordinary(106,'Placeholder'), texas=native('texas',107,at('13'));
  exhibition.matches.match_segments[0].point_value=0;unfinished.matches.match_segments=[];
  texas.matches.match_segments[0].point_value=0;s.matches=[exhibition,unfinished,texas];
  const page=await open(t,s);await nav(page,'Play');
  await expect.poll(async()=>await match(page,texas.matches.id).isVisible(),{message:'assigned Texas card is offered'}).toBe(true);
  assert.deepEqual(await page.locator('#cupMatchups [data-cup-match-id]').evaluateAll(nodes=>nodes.map(n=>n.dataset.cupMatchId)),[texas.matches.id]);
  assert.deepEqual(s.fullReads,[]);assert.deepEqual(s.writes,[]);
  await nav(page,'Home');
  await page.locator('#weekendNext').getByRole('button',{name:'Open scorecard',exact:true}).click({timeout:1500});
  await expect.poll(()=>page.locator('#teamScorecard').isVisible(),{message:'Home opens the same point-scoring squad',timeout:1500}).toBe(true);
  assert.deepEqual(s.fullReads,[texas.matches.id]);assert.deepEqual(s.writes,[]);
});

test('native Texas uses the assigned squad and preset tee, even before any points; Home and Play reach the same card', async t => {
  const s = state(), tx = native('texas',50,at('12')), stranger = native('texas',51,at('13'));
  tx.matches.match_segments[0].point_value = 0;
  stranger.matches.texas_scramble_squads.texas_scramble_squad_players[0].user_id = uuid(131);
  s.matches = [stranger,tx]; const page=await open(t,s);
  await page.locator('#weekendNext').getByRole('button',{name:'Open scorecard'}).click();
  const back=page.locator('[data-cup-back]'), first=page.locator('#teamScorecardRows .team-hole-row').first();
  await expect(first.getByLabel('Team gross')).toBeVisible(); await expect(back).toBeVisible(); await noSetup(page);
  await expect(page.locator('#matchSelect')).toHaveValue(tx.matches.id);
  await first.getByLabel('Team gross').fill('6'); await first.getByLabel('Tee shot used').selectOption(partner);
  await back.click(); await expect(page.locator('#cupMatchups button')).toHaveCount(1); await match(page,tx.matches.id).click();
  await expect(first.getByLabel('Team gross')).toHaveValue('6'); await expect(first.getByLabel('Tee shot used')).toHaveValue(partner);
  assert.deepEqual(s.writes, []);
  const pending=Promise.withResolvers(); s.write=async (name,payload)=>{assert.equal(name,'submit_texas_scramble_hole'); await pending.promise;
    const hole={id:uuid(129),squad_id:payload.squadId,hole_number:1,gross_score:Number(payload.grossScore),tee_shot_player_id:payload.teeShotPlayerId,submitted_by:golfer};
    s.texasScores=[hole]; return {hole,finalized:false};};
  await first.getByRole('button',{name:'Save hole'}).click(); await expect.poll(()=>s.writes.length).toBe(1);
  await back.click(); await expect(page.locator('#cupMatchups')).toBeHidden(); pending.resolve();
  await expect(first.getByRole('button',{name:'Locked'})).toBeDisabled();
  assert.equal(s.writes[0].args.squadId,tx.matches.texas_scramble_squads.id);
});

async function correctionMatchups(t) {
  const s = state(), tx = native('texas',110,at('12')), next = ordinary(111,'Afternoon Singles');
  const squad = tx.matches.texas_scramble_squads, [nine] = next.matches.match_segments;
  next.matches.starts_at = at('18'); next.matches.format = nine.format = 'singles';
  next.matches.match_players = nine.match_segment_players = nine.match_segment_players.filter(p => [golfer,rival].includes(p.user_id));
  squad.texas_scramble_hole_scores = [{ count: 1 }];
  s.texasScores = [{ id: uuid(710), squad_id: squad.id, hole_number: 1, revision: 3, gross_score: 4, tee_shot_player_id: golfer }];
  s.data.memberships[0].role = 'admin'; s.data.assignments = s.matches = [tx,next];
  const page = await open(t,s); await nav(page,'Play');
  const edit = page.locator(`#teamScorecardRows button[data-edit-hole][data-entry-id="${s.texasScores[0].id}"]`);
  return { page, s, edit, texas: tx.matches.id, singles: next.matches.id,
    back: page.locator('[data-cup-back]'), gross: page.getByLabel('Synthetic partner gross') };
}

for (const failed of [false,true]) test(`Cup Play: a late Texas Edit import ${failed ? 'failure' : 'success'} cannot affect Singles`, async t => {
  const { page, s, edit, texas, singles, back, gross } = await correctionMatchups(t);
  // Observe the real click listener's promise. A finished module request alone doesn't mean the handler ran.
  await page.evaluate(() => {
    const add = HTMLButtonElement.prototype.addEventListener;
    HTMLButtonElement.prototype.addEventListener = function(type, listener, options) {
      if (type !== 'click' || !this.matches('[data-edit-hole]')) return add.call(this,type,listener,options);
      delete HTMLButtonElement.prototype.addEventListener;
      add.call(this,type,event => { this.editDone = listener.call(this,event); },options);
    };
  });
  await match(page,texas).click();
  const trigger = await edit.elementHandle(), release = Promise.withResolvers(), editor = '**/src/scorecard-hole-editor.js?*';
  const message = page.locator('#saveMessage'), originalMessage = await message.textContent();
  await page.route(editor, async route => { await release.promise; return failed ? route.abort() : route.fallback(); });
  try {
    await Promise.all([page.waitForRequest(editor), edit.click()]);
    await back.click(); await match(page,singles).click(); await gross.fill('7');
    await expect(page.locator('#matchSelect')).toHaveValue(texas);
    await expect(edit).toBeHidden(); assert.equal(await trigger.evaluate(b => b.isConnected), true);
  } finally { release.resolve(); }
  assert.equal(await trigger.evaluate(b => b.editDone.then(() => b.isConnected)), true);
  assert.equal(await page.locator('#holeEditDialog').count(), 0, 'the hidden Texas card must not open over Singles');
  assert.equal(await message.textContent(), originalMessage);
  assert.deepEqual(await page.evaluate(() => [window.sideOptions.matchId, window.sideOptions.teeId, window.sideOptions.isCurrent()]), [singles,tee.id,true]);
  await expect(gross).toHaveValue('7'); await expect(gross).toBeFocused();
  assert.deepEqual(s.writes, []);
  if (failed) return;
  await back.click(); page.once('dialog', d => d.accept()); await match(page,texas).click(); await edit.click();
  await expect(page.locator('#holeEditDialog')).toBeVisible(); await expect(page.locator('#holeEditGross')).toHaveValue('4');
  await expect(page.locator('#holeEditDriver')).toHaveValue(golfer); await page.click('#holeEditCancel');
  await expect(edit).toBeFocused(); assert.deepEqual(s.writes, []);
});

test('Cup Play: switching to Singles during Texas Edit validation prevents the correction RPC', async t => {
  const { page, s, edit, texas, singles, back, gross } = await correctionMatchups(t);
  const release = Promise.withResolvers(), [score] = s.texasScores;
  let checking;
  s.beforeHole = filters => { checking = filters; return release.promise; };
  await match(page,texas).click(); await edit.click();
  await page.selectOption('#holeEditDriver',partner); await page.fill('#holeEditReason','Checked the drive');
  const busy = page.locator('#holeEditDialog form[aria-busy="true"]');
  try {
    await page.click('#holeEditSave');
    await expect.poll(() => checking).toEqual({ id: score.id, squad_id: score.squad_id, hole_number: 1 });
    await expect(busy).toHaveCount(1);
    // The modal blocks pointer input. Dispatch the real navigation actions while validation is in flight.
    await back.dispatchEvent('click'); await match(page,singles).dispatchEvent('click');
    await expect(gross).toBeVisible(); await gross.evaluate(input => { input.value = '6'; input.dispatchEvent(new Event('input',{ bubbles:true })); });
    await expect(edit).toBeAttached(); await expect(edit).toBeHidden(); await expect(page.locator('#matchSelect')).toHaveValue(texas);
  } finally { release.resolve(); }
  await expect(busy).toHaveCount(0);
  assert.deepEqual(s.writes, []);
  await page.click('#holeEditCancel'); await expect(gross).toHaveValue('6');
  assert.deepEqual(await page.evaluate(() => [window.sideOptions.matchId, window.sideOptions.isCurrent()]), [singles,true]);
});

test('old gross Singles resume their own saved tee and let the organizer handle missing setup; outcomes need no fabricated round',async t=>{
  const s=state(), clean=ordinary(55,'Awaiting tee'), old=ordinary(56,'Imported Singles'), outcome=ordinary(57,'Winner entry');
  for(const a of [clean,old,outcome]) {
    a.matches.cup_tee_id=null; a.matches.format='singles'; Object.assign(a.matches.match_segments[0],{format:'singles',scoring_mode:'gross',handicap_allowance:null});
    const segment=a.matches.match_segments[0]; segment.match_segment_players=segment.match_segment_players.filter(p=>[golfer,rival].includes(p.user_id));
  }
  old.matches.rounds=[{id:uuid(80),user_id:golfer,match_id:old.matches.id,course_id:course.id,tee_id:tee.id,course_handicap:3,scores:[{id:uuid(81),hole_number:1,gross_score:5}]}];
  outcome.matches.match_segments[0].entry_mode='hole_outcomes'; s.matches=[clean,old,outcome];
  const page=await open(t,s), back=page.locator('[data-cup-back]'); await nav(page,'Play');
  await match(page,old.matches.id).click(); const locked=page.getByLabel('Hole 1 gross score',{exact:true});
  await expect(locked).toBeVisible(); await expect(locked).toHaveValue('5'); assert.ok(await locked.evaluate(el=>el.readOnly)); await noSetup(page);
  await back.click(); await match(page,clean.matches.id).click(); await expect(page.locator('[data-cup-shell-status]')).toContainText(/organizer/);
  await expect(page.locator('#roundWorkspace')).toBeHidden(); await noSetup(page);
  await back.click(); await match(page,outcome.matches.id).click(); await expect(page.locator('#holeOutcomeScorecard')).toBeVisible(); await noSetup(page);
  await expect(page.locator('#scorecard')).toBeHidden(); assert.deepEqual(s.writes,[]);
});

function pairsFixture() {
  const s=state(), own=pair(65), remote=pair(66), settled=pair(67);
  own.plan_version=1; remote.name='Unrelated four'; remote.roster[0].user_id=uuid(92); settled.pair_scramble_nines.forEach(n=>{n.settled=true;});
  const card=p=>({...p,read_only:false,my_side:p===own?'cardinal':null,plan_version:1,blue_handicap:0,white_handicap:0,
    nines:p.pair_scramble_nines.map(n=>({...n,played:0,result_label:'Not started'})),holes:Array.from({length:18},(_,i)=>({hole:i+1,stroke_index:i+1}))});
  s.pairs=[remote,settled,own]; s.fullPairs=[card(remote),card(own),card(settled)]; s.sheet={groups:[group('pairs',own,at('18'))]};
  return {s,own,remote};
}

test('direct Home pairs opens only the assigned native card; no full-field selector, and changing the nine cannot silently lose a shared gross',async t=>{
  const {s,own}=pairsFixture(), page=await open(t,s);
  await page.locator('#weekendNext').getByRole('button',{name:'Open scorecard'}).click();
  const card=page.locator(`[data-pair-card="${own.id}"]`), back=page.locator('[data-cup-back]'); await expect(card).toBeVisible(); await expect(back).toBeVisible();
  await expect(page.locator('#scoreView select[name="match"]')).toHaveCount(0); await expect(page.locator('#scoreView')).not.toContainText('Unrelated four');
  await noSetup(page); const gross=card.getByLabel('Hole 1 · Blue team gross'); await gross.fill('5');
  page.once('dialog',d=>d.dismiss()); await card.getByRole('button',{name:'Back 9',exact:true}).click(); await expect(gross).toHaveValue('5');
  await back.click(); await expect(page.locator('#cupMatchups button')).toHaveCount(1); await match(page,own.id).click();
  await expect(gross).toHaveValue('5'); assert.deepEqual(s.writes,[]);
  const pending=Promise.withResolvers();s.write=async (name,args)=>{assert.equal(name,'submit_pair_scramble_gross'); await pending.promise;
    const receipt={id:uuid(98),match_id:own.id,hole:1,side:'cardinal',submitted_by:golfer,gross:5}; s.fullPairs[1].holes[0].blue_score=receipt; return ok(receipt);};
  await card.getByRole('button',{name:'Save team gross'}).click(); await expect.poll(()=>s.writes.length).toBe(1);
  await back.click(); await expect(card).toBeVisible(); pending.resolve(); await expect(card).toContainText('Waiting for White');
  assert.equal(s.writes[0].args.p_match_id,own.id); assert.deepEqual(s.fullReads,[]);
});

test('no assigned matchups means one empty message and no alternate golf; other editions keep their original Play',async t=>{
  const s=state(), unplayed=ordinary(70), p=pair(71);unplayed.matches.match_segments[0].status='final';p.pair_scramble_nines.forEach(n=>{n.settled=true;});
  s.matches=[unplayed];s.pairs=[p];const page=await open(t,s);await nav(page,'Play');
  await expect(page.locator('#cupMatchups')).toContainText(/no assigned Cup matchups/i);await expect(page.locator('#scoreView button:visible,#scoreView input:visible,#scoreView select:visible')).toHaveCount(0);
  assert.deepEqual(s.fullReads,[]);assert.deepEqual(s.writes,[]);
  for(const change of [{slug:'different-2027'},{edition_year:2028}]) {
    const other=state();Object.assign(other.data.tournament,change);const p=await open(t,other);const before=other.calls.filter(c=>c==='match_players').length;
    await nav(p,'Play');await expect(p.locator('#cupPlay')).toBeHidden();await expect(p.locator('#courseSelect')).toBeVisible();
    assert.equal(other.calls.filter(c=>c==='match_players').length,before);
    await nav(p,'Cup');await expect(p.locator('#cupStandingsScore')).toBeHidden();
  }
});

test('a verified newly finalized selected side card requests its existing recap once, never an extra finalization or score',async t=>{
  const s=state(), own=ordinary(75);s.matches=[own];s.write=(name,payload)=>{assert.equal(name,'generate_match_commentary');assert.equal(payload.id,own.matches.id);
    return {id:uuid(178),match_id:own.matches.id,status:'approved',commentary:'Synthetic recap'};};
  const page=await open(t,s);await nav(page,'Play');await match(page,own.matches.id).click();await expect(page.getByLabel('Synthetic partner gross')).toBeVisible();
  await page.evaluate(async()=>{
    const done={finalized:true,already_final:false,commentary_eligible:true}; const notify=window.sideOptions.onComplete;
    await notify({...done,already_final:true});await notify({...done,commentary_eligible:false});await notify({...done,finalized:false});
    await Promise.all([notify(done),notify(done)]);await notify(done);
  });
  assert.deepEqual(s.writes,[{name:'generate_match_commentary',args:{id:own.matches.id}}]);
  assert.deepEqual(await page.evaluate(()=>window.fixtureData.commentaries.map(c=>c.id)),[uuid(178)]);
});

test('a signed-in actor change cannot leave the previous member’s card open or accept a stale native write',async t=>{
  const s=state(), tx=native('texas',79,at('12'));s.matches=[tx];const page=await open(t,s);await nav(page,'Play');await match(page,tx.matches.id).click();
  const hole=page.locator('#teamScorecardRows .team-hole-row').first();await hole.getByLabel('Team gross').fill('6');await hole.getByLabel('Tee shot used').selectOption(golfer);
  await page.evaluate(()=>{window.testActor='different account';});await hole.getByRole('button',{name:'Save hole'}).click();
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await expect(page.locator('#roundWorkspace')).toBeHidden();
  await expect(page.locator('#scoreView')).not.toContainText('Blue morning squad',{useInnerText:true});await expect(page.locator('#cupMatchups button')).toHaveCount(0);
  assert.deepEqual(s.writes,[]);
});

test('a past, unconfigured assigned match is listed without inventing a tee; changed opponents appear only on the member’s nines', async t=>{
  const s=state(), unbound=ordinary(83,'Unconfigured match'), swaps=ordinary(84,'Singles at the turn');
  unbound.matches.cup_tee_id=null;unbound.matches.course_id=null;unbound.matches.courses=null;unbound.matches.starts_at='2027-03-16T13:00:00Z';
  const [front]=swaps.matches.match_segments;front.format='singles';front.match_segment_players=front.match_segment_players.filter(p=>[golfer,rival].includes(p.user_id));
  const late={...front,id:uuid(185),start_hole:10,end_hole:18,match_segment_players:[front.match_segment_players[0],{...front.match_segment_players[1],user_id:fourth,profiles:{display_name:'Second opponent'}}]};
  swaps.matches.match_segments.push(late);s.matches=[swaps,unbound];const page=await open(t,s);await nav(page,'Play');
  await expect(page.locator('#cupMatchups button')).toHaveCount(2);
  await expect(match(page,swaps.matches.id)).toContainText('Holes 1–9 · Golfer vs Opponent');await expect(match(page,swaps.matches.id)).toContainText('Holes 10–18 · Golfer vs Second opponent');
  await expect(match(page,swaps.matches.id)).toContainText('Singles');
  await match(page,unbound.matches.id).click();await expect(page.locator('[data-cup-shell-status]')).toContainText('organizer');await noSetup(page);
  assert.deepEqual(s.writes,[]);
});

test('a late read after Back cannot mount the first matchup over a different choice, and a changed tee is not silently rebound',async t=>{
  const s=state(), first=ordinary(88,'First match'), second=ordinary(89,'Second match');s.matches=[first,second];
  const entered=Promise.withResolvers(),release=Promise.withResolvers();s.beforeFull=id=>{if(id===first.matches.id){entered.resolve();return release.promise;}};
  const page=await open(t,s);await nav(page,'Play');await match(page,first.matches.id).click();await entered.promise;
  await page.locator('[data-cup-back]').click();await match(page,second.matches.id).click();await expect(page.getByLabel('Synthetic partner gross')).toBeVisible();release.resolve();
  await expect(page.locator('[data-cup-title]')).toHaveText('Second match');assert.deepEqual(await page.evaluate(()=>window.mounts.map(x=>x[1])),[second.matches.id]);
  await page.locator('[data-cup-back]').click();await expect(match(page,first.matches.id)).toBeVisible();
  first.matches.cup_tee_id=null;first.matches.rounds=[{id:uuid(190),user_id:golfer,match_id:first.matches.id,course_id:course.id,tee_id:tee.id,course_handicap:0,scores:[]}];
  await match(page,first.matches.id).click();await expect(page.locator('#roundWorkspace')).toBeHidden();await expect(page.locator('[data-cup-shell-status]')).toContainText(/could not be verified|changed/i);
  assert.deepEqual(s.writes,[]);
});

test('a shared legacy mixed card can enter assigned outcomes without being asked to set up its missing individual tee',async t=>{
  const s=state(), m=ordinary(92,'Mixed legacy card');m.matches.cup_tee_id=null;const [first]=m.matches.match_segments;
  m.matches.match_segments.push({...first,id:uuid(193),entry_mode:'hole_outcomes',start_hole:10,end_hole:18});s.matches=[m];
  const page=await open(t,s);await nav(page,'Play');await match(page,m.matches.id).click();await expect(page.locator('#holeOutcomeScorecard')).toBeVisible();
  await expect(page.locator('#emptyScorecard')).toBeHidden();await expect(page.locator('#saveRound')).toBeHidden();await noSetup(page);assert.deepEqual(s.writes,[]);
});

test('double activation of a native saved hole waits for the account check and issues only one submission',async t=>{
  const s=state(), tx=native('texas',93,at('12'));s.matches=[tx];const pending=Promise.withResolvers();s.write=async (name,payload)=>{await pending.promise;
    return {hole:{id:uuid(195),squad_id:payload.squadId,hole_number:1,gross_score:4,tee_shot_player_id:golfer,submitted_by:golfer}};};
  const page=await open(t,s);await nav(page,'Play');await match(page,tx.matches.id).click();const row=page.locator('#teamScorecardRows .team-hole-row').first();
  await row.getByLabel('Team gross').fill('4');await row.getByLabel('Tee shot used').selectOption(golfer);
  await row.getByRole('button',{name:'Save hole'}).evaluate(b=>{b.click();b.click();});await expect.poll(()=>s.writes.length>0).toBe(true);
  pending.resolve();await expect(row.getByRole('button',{name:'Locked'})).toBeDisabled();assert.equal(s.writes.length,1);
});

test('a detached hole action from a former squad cannot submit on a newly selected card',async t=>{
  const s=state(), first=native('texas',96,at('12')),second=native('texas',97,at('14'));s.matches=[first,second];const page=await open(t,s);
  await nav(page,'Play');await match(page,first.matches.id).click();const row=page.locator('#teamScorecardRows .team-hole-row').first();
  await row.getByLabel('Team gross').fill('4');await row.getByLabel('Tee shot used').selectOption(golfer);
  await row.getByRole('button',{name:'Save hole'}).evaluate(b=>{window.former=b;});await page.locator('[data-cup-back]').click();
  page.once('dialog', d=>d.accept());await match(page,second.matches.id).click();await expect(page.locator('#matchSelect')).toHaveValue(second.matches.id);
  await page.evaluate(async()=>{window.former.click(); await new Promise(resolve=>requestAnimationFrame(resolve));});
  assert.deepEqual(s.writes,[]);
});

test('an imported round keeps its actual venue and tee; the old setup is not populated with the field in tournament play',async t=>{
  const s=state(), old=ordinary(101,'Imported nine'), other=ordinary(102,'Different match');old.matches.cup_tee_id=null;old.matches.course_id=null;old.matches.courses=null;
  old.matches.rounds=[{id:uuid(220),user_id:golfer,match_id:old.matches.id,course_id:course.id,tee_id:tee.id,course_handicap:0,scores:[]}];
  s.data.assignments=[old,other];s.matches=[old];const page=await open(t,s);await nav(page,'Play');
  await expect(match(page,old.matches.id)).toContainText(course.name);await expect(match(page,old.matches.id)).toContainText('White tees');
  assert.deepEqual(await page.locator('#matchSelect option').evaluateAll(rows=>rows.map(r=>r.value)), ['']);
  await match(page,old.matches.id).click();await expect(page.locator('#scorecard')).toBeVisible();await noSetup(page);
  assert.deepEqual(await page.locator('#matchSelect option').evaluateAll(rows=>rows.map(r=>r.value)), [old.matches.id]);assert.deepEqual(s.writes,[]);
});

test('a partner creating the shared round does not turn the same bound card into a new matchup or drop its next-hole draft',async t=>{
  const s=state(), own=ordinary(104);s.matches=[own];const page=await open(t,s);await nav(page,'Play');await match(page,own.matches.id).click();
  const gross=page.getByLabel('Synthetic partner gross');await gross.fill('5');
  own.matches.rounds=[{id:uuid(221),match_id:own.matches.id,user_id:golfer,course_id:course.id,tee_id:tee.id,course_handicap:8,scores:[]}];
  await page.locator('[data-cup-back]').click();await match(page,own.matches.id).click();await expect(gross).toBeVisible();await expect(gross).toHaveValue('5');
  assert.equal(await page.evaluate(()=>window.mounts.length),1);assert.deepEqual(s.writes,[]);
});
