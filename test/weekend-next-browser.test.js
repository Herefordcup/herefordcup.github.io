import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import { draftFixture } from './fixtures/captain-draft.mjs';
import { uuid, edition, other, golfer, partner, course, draft, at, native, pair, group } from './fixtures/weekend-next.mjs';

const origin = 'http://127.0.0.1';
const root = new URL('../', import.meta.url);
const now = '2027-03-19T11:00:00Z';
let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome' }); });
after(async () => { await browser?.close(); });

function portalData(id, user, role = 'player') {
  // Home is shared across editions. Use a distinct slug for the legacy Play cases.
  const tournament = { id, slug: 'other-cup-2027', edition_year: 2027, name: 'Test Cup', status: 'open' };
  return { tournament, profile: { id: user, display_name: 'Test golfer', role: 'player', handicap_index: 0 },
    memberships: [{ user_id:user, tournament_id:id, status:'active', role, tournaments:tournament }], matches: [], assignments: [], events: [],
    players: [], rules: [], segments: [], rounds: [], statistics: [], commentaries: [], courses: [], scrambleSquads: [], holeOutcomes: [] };
}
const ok = data => ({ data, error: null });

// Only the authenticated transport is replaced; no outside requests or real accounts.
async function openHome(t, { data, rpc, read, saveTexas, signedOut = false, width = 390 }) {
  const page = await browser.newPage({ viewport: { width, height: 780 }, timezoneId: 'America/Los_Angeles', serviceWorkers: 'block' });
  await page.context().setOffline(true);
  t.after(() => page.close());
  page.setDefaultTimeout(7500);
  await page.clock.install({ time: new Date(now) });
  const calls = [], errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.exposeFunction('saveTexas', p => {
    calls.push('submit_texas_scramble_hole');
    if (!saveTexas) throw new Error('Navigation must not save a score');
    return saveTexas(p);
  });
  await page.exposeFunction('rpc', async (name, args) => {
    calls.push(name);
    if (name === 'get_competition_totals') return ok({ blue: 0, white: 0, event_count: 0, pending_count: 0 });
    return rpc(name, args);
  });
  await page.exposeFunction('read', async (table, fields, filters, single) => {
    if (table === 'tournament_memberships') {
      assert.deepEqual(filters,{tournament_id:data.tournament.id,status:'active'});
      return ok(data.players);
    }
    if (read) return read(table, fields, filters, single);
    throw new Error(`Unexpected read: ${table}`);
  });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === origin && url.pathname === '/admin.html') return route.fulfill({ contentType: 'text/html', body: 'Admin destination' });
    if (url.origin !== origin || route.request().method() !== 'GET' || !/^\/(portal\.html|[\w-]+\.css|src\/[\w-]+\.js|assets\/icon\.svg)$/.test(url.pathname)) return route.abort();
    const js = body => route.fulfill({ contentType: 'text/javascript', body });
    if (url.pathname === '/src/config.js') return js("export const hasSupabaseConfig=()=>true, SUPABASE_URL=location.origin, SUPABASE_PUBLISHABLE_KEY='';");
    if (url.pathname === '/src/supabase.js' && !url.searchParams.has('fixture')) return js(`export * from './supabase.js?fixture';
      const data = ${JSON.stringify(data)};
      export const getCurrentSession = async () => ${signedOut ? 'null' : '({user:{id:window.testUser ?? data.profile.id}})'}, requestTournamentMembership = async () => {},
        loadPlayerData = async () => data, loadOwnTournamentMemberships = async () => data.memberships, submitTexasScrambleHole = window.saveTexas,
        selectTexasScrambleCourseTee=p=>window.rpc('select_texas_scramble_course_tee',p), saveRound=p=>window.rpc('save_round',p);
      export const getSupabase = async () => ({rpc:window.rpc, auth:{getSession:async()=>({data:{session:await getCurrentSession()}})}, from(table){
        let fields; const filters = {};
        return {select(f){fields=f;return this},eq(k,v){filters[k]=v;return this},in(k,v){filters[k]=v;return this},contains(k,v){filters[k]=v;return this},
          order(){return this},limit(n){filters.limit=n;return this},maybeSingle(){return window.read(table,fields,filters,true)},
          then(a,b){return window.read(table,fields,filters,false).then(a,b)}}}});`);
    const type = { html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml' }[url.pathname.split('.').at(-1)];
    await route.fulfill({ contentType: type, body: await readFile(new URL(url.pathname.slice(1), root)) });
  });
  await page.goto(`${origin}/portal.html`);
  t.after(() => assert.deepEqual(errors, []));
  return { page, calls, home: page.locator('#weekendNext'), nav: page.locator('#memberNav') };
}

test('two signed-in Homes follow the real turn; one tap opens the real captain controls', async t => {
  const f = await draftFixture();
  t.after(() => f.db.close());
  const [blue, white, third, fourth] = f.golfers;
  await f.as(f.organizer, "select public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating')", [f.tournament, blue, white, [third, fourth]]);
  const asCaptain = user => openHome(t, { data: portalData(f.tournament, user), read: (table, fields, filters) => {
    assert.ok(['match_players', 'pair_scramble_matches'].includes(table));
    assert.doesNotMatch(fields, /\(\*\)/);
    assert.equal(filters.user_id || JSON.parse(filters.roster)[0].user_id, user);
    return ok([]);
  }, rpc: async (name, args) => {
    assert.equal(args.target_tournament_id, f.tournament);
    if (name === 'get_captain_draft') return ok(await f.read(user));
    assert.equal(name, 'pick_captain_draft');
    const [row] = await f.as(user, 'select public.pick_captain_draft($1,$2,$3) as state', [f.tournament, args.player_id, args.expected_version]);
    return ok(row.state);
  } });
  const b = await asCaptain(blue), w = await asCaptain(white);
  await expect(b.home.getByRole('button', { name: 'Make your pick' })).toBeVisible();
  await expect(w.home.getByRole('button', { name: 'Follow the draft' })).toBeVisible();
  await w.home.getByRole('button', { name: 'Follow the draft' }).click();
  await expect(w.page.getByText(/Pick 1: Blue/)).toBeVisible();
  await expect(w.page.getByLabel('Choose player', { exact: true })).toHaveCount(0);
  await w.nav.getByRole('button', { name: 'Home', exact: true }).click();
  assert.ok(!w.calls.includes('get_pair_scramble_cards'));
  await b.home.getByRole('button', { name: 'Make your pick' }).click();
  await expect(b.page.locator('[data-competition-member="draft"]')).toHaveAttribute('open', '');
  await b.page.getByLabel('Choose player', { exact: true }).selectOption(third);
  await b.page.getByRole('button', { name: 'Confirm pick' }).click();
  await expect.poll(async () => (await f.read(white)).can_pick).toBe(true);
  await w.page.clock.fastForward(31_000);
  await expect(w.home.getByRole('button', { name: 'Make your pick' })).toBeVisible();
  await w.home.getByRole('button', { name: 'Make your pick' }).click();
  await expect(w.page.getByLabel('Choose player', { exact: true })).toBeVisible();
  await b.nav.getByRole('button', { name: 'Home', exact: true }).click();
  await expect(b.home.getByRole('button', { name: 'Follow the draft' })).toBeVisible();
  assert.equal((await f.read(white)).version, 2, 'following or opening Home must not pick');
});

// Home gets counts; Play's list also gets the actor's existing course/tee. Neither gets a scoring ledger.
function compactAssignment({user_id,team,matches:m},play) {
  const pick=(row,keys)=>Object.fromEntries(keys.split(' ').map(k=>[k,row[k]??null]));
  const counted=rows=>[{count:rows?.[0]?.count??rows?.length??0}];
  const match=pick(m,'id tournament_id name starts_at status format scoring_mode course_id courses');
  if(play) match.cup_tee_id=m.cup_tee_id??null;
  match.rounds=m.rounds.filter(r=>!play||r.user_id===user_id).map(r=>({...(play ? pick(r,'user_id course_id tee_id') : {}),scores:counted(r.scores)}));
  match.match_players=m.match_players.map(p=>pick(p,'user_id team'));
  match.match_segments=m.match_segments.map(s=>({...pick(s,'status start_hole end_hole format scoring_mode handicap_allowance match_stroke_cap point_value entry_mode'),
    match_segment_players:s.match_segment_players.map(p=>pick(p,'user_id side profiles')),match_hole_outcomes:counted(s.match_hole_outcomes)}));
  const squad=m.texas_scramble_squads;
  match.texas_scramble_squads=squad&&{...pick(squad,'id match_id session_id side status'),
    texas_scramble_sessions:pick(squad.texas_scramble_sessions,'id tournament_id course_id tee_id status'+(play?' start_hole end_hole':'')),
    texas_scramble_squad_players:squad.texas_scramble_squad_players.map(p=>pick(p,'squad_id user_id')),
    texas_scramble_hole_scores:counted(squad.texas_scramble_hole_scores)};
  return {user_id,team,matches:match};
}

function cardFixture(tournamentId=edition) {
  const data = portalData(tournamentId, golfer);
  data.courses=[course];
  const state={data, draft:{...draft,tournament_id:tournamentId,status:'complete'}, sheet:null,matches:[],pairs:[], fullReads:[]};
  state.rpc = async (name,args) => {
    if (name==='get_pair_scramble_cards') { assert.deepEqual(args,{p_tournament_id:tournamentId}); return ok(state.pairCards ?? []); }
    assert.deepEqual(args,{target_tournament_id:tournamentId});
    if (name==='get_captain_draft') return ok(state.draft);
    assert.equal(name,'get_friday_tee_sheet'); return ok({ tournament_id:tournamentId,sheet:state.sheet });
  };
  state.read=(table,fields,filters,single) => {
    if (table==='pair_scramble_matches') { assert.equal(filters.tournament_id,tournamentId);assert.deepEqual(JSON.parse(filters.roster),[{user_id:golfer}]); return ok(state.pairs); }
    assert.equal(table,'match_players'); assert.equal(filters.user_id,golfer); assert.equal(filters['matches.tournament_id'],tournamentId);
    if (!single) {
      const play=fields.includes('cup_tee_id');assert.equal(filters['matches.rounds.user_id'],play?golfer:undefined);
      if(play) assert.match(fields,/rounds\(user_id,course_id,tee_id,scores!scores_round_id_fkey\(count\)\)/);
      assert.doesNotMatch(fields,/gross_score|hole_number|\(\*\)/);
      return ok(state.matches.map(row=>compactAssignment(row,play)));
    }
    assert.equal(filters['matches.rounds.user_id'],golfer); state.fullReads.push(filters.match_id);
    const row=structuredClone(state.matches.find(a=>a.matches.id===filters.match_id));
    if(row) {
      assert.match(fields,/rounds\(\*,scores!scores_round_id_fkey\(\*\)\)/);
      row.matches.match_handicaps=row.matches.rounds.map(({match_id,user_id,tee_id,course_handicap})=>({match_id,user_id,tee_id,course_handicap}));
      row.matches.rounds=row.matches.rounds.filter(r=>r.user_id===golfer);
    }
    const squad=row?.matches.texas_scramble_squads;
    if (squad) squad.texas_scramble_hole_scores=(state.savedTexas || []).filter(h=>h.squad_id===squad.id);
    return ok(row || null);
  };
  return state;
}
function cupFixture() {
  const state=cardFixture(), data=state.data;
  data.tournament.slug='hereford-cup-2027';data.memberships[0].team='cardinal';
  data.players=state.draft.roster.map(p=>({user_id:p.id,team:p.team,status:'active',role:'player',tournament_id:edition,profiles:{display_name:p.name,handicap_index:0}}));
  return state;
}
const visit = (view, name) => view.nav.getByRole('button',{name,exact:true}).click();

test('a teammate follows the Home shortcut to both current rosters, not the captain’s board', async t => {
  const state=cupFixture();
  state.draft={...draft,status:'open',next_side:'cardinal',version:1,can_close:false,
    entries:[{id:partner,side:'cardinal',is_captain:true},{id:state.draft.roster[2].id,side:'silver',is_captain:true}]};
  const view=await openHome(t,state), roster=view.page.getByRole('region',{name:'Team Rosters',exact:true});
  await view.home.getByRole('button',{name:'View team rosters',exact:true}).click();
  await expect(roster.getByRole('heading',{name:'Team Rosters',exact:true})).toBeFocused();
  await expect(roster.locator('[data-roster-side="cardinal"] .cup-roster-name')).toHaveText(['Partner','Golfer']);
  await expect(roster.locator('[data-roster-side="silver"] .cup-roster-name')).toHaveText(['Opponent','Other opponent']);
  await expect(view.page.locator('#cupCaptainTools')).toBeHidden();
  assert.deepEqual(mutations(view),[]);
});
const matchup = (page,id) => page.locator(`#cupMatchups [data-cup-match-id="${id}"]`);
async function noPlayerSetup(page) {
  const play=page.locator('#scoreView');
  await expect(play.locator('#courseSelect:visible,#teeSelect:visible,#holeRangeSelect:visible,#handicapIndex:visible,#matchSelect:visible')).toHaveCount(0);
  await expect(play).not.toContainText(/standalone|personal round|select a course|choose a tee/i,{useInnerText:true});
}
const mutations=view=>view.calls.filter(name=>!name.startsWith('get_')&&name!=='is_tournament_admin');
const check = page => page.evaluate(()=>window.dispatchEvent(new Event('focus')));
const openCard = home => home.getByRole('button',{name:'Open scorecard',exact:true});

function twoStartedCards() {
  const state=cardFixture(), texas=native('texas',30,at('12')), pm=pair(31);
  const squad=texas.matches.texas_scramble_squads;
  state.savedTexas=[{id:uuid(71),squad_id:squad.id,hole_number:1,gross_score:4,tee_shot_player_id:golfer,submitted_by:partner}];
  squad.texas_scramble_hole_scores=[{count:state.savedTexas.length}];
  pm.started_at=at('18'); state.matches=[texas]; state.pairs=[pm];
  state.sheet={id:uuid(40),groups:[group('texas',texas.matches,at('12')),group('pairs',pm,at('18'))]};
  const card={...pm,my_side:'cardinal',read_only:false,blue_handicap:0,white_handicap:0,
    nines:pm.pair_scramble_nines.map(n=>({...n,played:0,result_label:'Not started'})),
    holes:Array.from({length:18},(_,i)=>({hole:i+1,stroke_index:i+1,white_score:i===0?{gross:4}:null}))};
  // The target is not the first card returned by the native paired workspace.
  state.pairCards=[{...card,id:uuid(99),name:'A different pairing'},card];
  return {state,texas,pm};
}

test('Home offers both named Friday cards; deliberate keyboard choices reach their native editors and retain pending input', async t => {
  const {state,texas,pm}=twoStartedCards(), view=await openHome(t,{...state,width:320}), {page,home}=view;
  const choices=home.getByRole('list',{name:'Choose a scorecard'});
  const no3=choices.getByRole('button',{name:/Blue morning squad.*8:16 AM ET.*Pinehurst No\. 3/i});
  const no4=choices.getByRole('button',{name:/Afternoon pair.*2:16 PM ET.*Pinehurst No\. 4/i});
  await expect(choices.getByRole('button')).toHaveCount(2); await expect(no3).toBeVisible(); await expect(no4).toBeVisible();
  assert.deepEqual(state.fullReads,[]); assert.ok(!view.calls.includes('get_pair_scramble_cards'));
  for (const choice of [no3,no4]) { const box=await choice.boundingBox(); assert.ok(box.height>=44 && box.x>=0 && box.x+box.width<=321); }
  await no3.focus(); await no3.press('Tab'); await expect(no4).toBeFocused(); await no4.press('Shift+Tab'); await no3.press('Enter');
  await expect(page.locator('#matchSelect')).toHaveValue(texas.matches.id); await expect(page.locator('#teamScorecard')).toBeVisible();
  const first=page.locator('#teamScorecardRows .team-hole-row').first(); await expect(first.locator('input')).toHaveValue('4');
  await expect(first.getByRole('button',{name:'Locked',exact:true})).toBeDisabled();
  const texasHole=page.locator('#teamScorecardRows .team-hole-row').nth(1); await texasHole.locator('input').fill('6'); await texasHole.locator('select').selectOption(golfer);
  await visit(view,'Home'); await no4.click();
  const pairCard=page.locator(`[data-pair-card="${pm.id}"]`); await expect(pairCard).toBeVisible();
  await pairCard.getByRole('button',{name:'Back 9',exact:true}).click(); const pairHole=pairCard.getByLabel('Hole 10 · Blue team gross'); await pairHole.fill('5');
  await visit(view,'Home'); await no3.click(); await expect(texasHole.locator('input')).toHaveValue('6'); await expect(texasHole.locator('select')).toHaveValue(golfer);
  await visit(view,'Home'); await no4.click(); await expect(pairHole).toBeVisible(); await expect(pairHole).toHaveValue('5');
  assert.deepEqual(new Set(state.fullReads),new Set([texas.matches.id])); assert.ok(!view.calls.some(n=>/^(submit|save|pick)_/.test(n)));
});

test('a stale card choice never opens a replacement or survives a changed session', async t => {
  const {state,pm}=twoStartedCards(), {page,home,calls}=await openHome(t,state);
  const choice=home.getByRole('button',{name:/Afternoon pair/});
  await expect(choice).toBeVisible(); pm.pair_scramble_nines.forEach(n=>{n.settled=true;});
  await choice.click(); await expect(openCard(home)).toBeVisible(); await expect(page.locator('#homeView')).toBeVisible();
  pm.pair_scramble_nines[0].settled=false; await check(page); await expect(choice).toBeVisible();
  await page.evaluate(()=>{window.testUser='another golfer';}); await choice.click();
  await expect(home.getByRole('button',{name:'Try again'})).toBeVisible(); await expect(choice).toHaveCount(0);
  assert.deepEqual(state.fullReads,[]); assert.ok(!calls.includes('get_pair_scramble_cards'));
});

test('after a sanctioned Cup-side change Home still opens the exact Texas squad but not the old paired side', async t => {
  const {state,texas}=twoStartedCards(), view=await openHome(t,state), {page,home}=view;
  const oldPair=home.getByRole('button',{name:/Afternoon pair/}); await expect(oldPair).toBeVisible();
  state.draft=structuredClone(state.draft); state.draft.roster.find(r=>r.id===golfer).team='silver';
  await oldPair.click(); await expect(openCard(home)).toBeVisible(); await expect(home).toContainText('Texas Scramble');
  await expect(oldPair).toHaveCount(0); assert.deepEqual(state.fullReads,[]); assert.ok(!view.calls.includes('get_pair_scramble_cards'));
  await openCard(home).click(); await expect(page.locator('#teamScorecard')).toBeVisible(); await expect(page.locator('#matchSelect')).toHaveValue(texas.matches.id);
  await expect(page.locator('#assignmentSummary')).toContainText('Blue morning squad');
  await visit(view,'Home'); await expect(openCard(home)).toBeVisible(); state.draft.roster=state.draft.roster.filter(r=>r.id!==golfer);
  await openCard(home).click(); await expect(home).toContainText('No current playing membership'); await expect(openCard(home)).toHaveCount(0);
  assert.deepEqual(state.fullReads,[texas.matches.id]);
});

test('Matches & results shows a future Texas tee and partners, not a live duel; a real posted hole changes only that card', async t => {
  const state=cardFixture(), own=native('texas',30,at('12')), other=native('texas',31,at('13')), ordinary=native('ordinary',32,at('10'));
  other.matches.name='Other morning squad'; other.matches.match_players=draft.roster.filter(p=>p.team==='silver').map(p=>({team:p.team,profiles:{display_name:p.name}}));
  ordinary.matches.status='live'; state.matches=[own];
  // The main loader has full shared rows for my squad only. Other squads' match lineups are visible, their scores are not.
  state.data.matches=[own,other,ordinary].map(({matches:{texas_scramble_squads,match_segments,rounds,...match}})=>match);
  state.data.scrambleSquads=[{...own.matches.texas_scramble_squads,texas_scramble_hole_scores:[]}];
  const {page,home}=await openHome(t,state), row=name=>page.locator('#recentResults article').filter({hasText:name});
  await expect(home).toContainText('8:16 AM ET');
  for (const [name,partners] of [['Blue morning squad','Golfer & Partner'],['Other morning squad','Opponent & Other opponent']]) {
    await expect(row(name)).toContainText('UP NEXT'); await expect(row(name)).toContainText(partners); await expect(row(name)).not.toContainText(/\b(LIVE|vs)\b/i);
  }
  await expect(row('Early Four-Ball')).toContainText('LIVE'); await expect(row('Early Four-Ball')).toContainText(' vs ');
  own.matches.texas_scramble_squads.texas_scramble_hole_scores=[{count:1}]; await check(page);
  await expect(row('Blue morning squad')).toContainText('LIVE'); await expect(row('Other morning squad')).toContainText('UP NEXT');
  assert.deepEqual(state.fullReads,[]);
});

test('a later Friday publication opens the exact shared Texas card, protects an unfinished round, and reenters without erasing a drive', async t => {
  const state=cardFixture(), view=await openHome(t,{...state,width:320}), {page,home}=view;
  await expect(home).toContainText(/tee sheet.*not.*posted/i);
  await visit(view,'Play');
  await page.locator('#courseSelect').selectOption(course.id); await page.locator('#teeSelect').selectOption(course.tees[0].id);
  const score=page.getByLabel('Hole 1 gross score',{exact:true}); await score.fill('6');
  await visit(view,'Home');
  const mine=native('texas',30,at('12')), later=pair(31);
  state.sheet={id:uuid(40),date:'2027-03-19',groups:[group('pairs',later,at('18')),group('texas',mine.matches,at('12'))]};
  state.matches.push(mine); state.pairs.push(later); await check(page);
  await expect(home).toContainText('8:16 AM ET'); await expect(home).toContainText('Partner');
  assert.equal(await home.getByRole('button').count(),1);
  const box=await openCard(home).boundingBox(); assert.ok(box.height>=44 && box.x>=0 && box.x+box.width<=321);
  const attempt = async accept => {
    const dialog = page.waitForEvent('dialog').then(async d=>{ assert.match(d.message(),/unsaved/i); await d[accept?'accept':'dismiss'](); });
    await Promise.all([dialog,openCard(home).click()]);
  };
  await attempt(false); await expect(page.locator('#homeView')).toBeVisible();
  await visit(view,'Play'); await expect(score).toHaveValue('6'); await expect(page.locator('#matchSelect')).toHaveValue('');
  await visit(view,'Home'); await attempt(true);
  await expect(page.locator('#matchSelect')).toHaveValue(mine.matches.id);
  await expect(page.locator('#teamScorecard')).toBeVisible(); await expect(page.locator('#assignmentSummary')).toContainText('Blue morning squad');
  const hole=page.locator('#teamScorecardRows .team-hole-row').first(); await hole.locator('input').fill('7'); await hole.locator('select').selectOption(golfer);
  await visit(view,'Home'); await openCard(home).click();
  await expect(hole.locator('input')).toHaveValue('7'); await expect(hole.locator('select')).toHaveValue(golfer);
  assert.deepEqual(new Set(state.fullReads),new Set([mine.matches.id]));
  // The host gives the pair tool its target before showing it, and notifies a
  // mounted consumer after it is visible. The parent tests the consumer itself.
  await page.evaluate(()=>{ const slot=document.querySelector('[data-competition-slot="pairs"]'); window.targets=[];
    slot.addEventListener('hereford:pair-target',()=>window.targets.push([slot.dataset.flowEdition,slot.dataset.flowPair,slot.checkVisibility(),slot.closest('details').open])); });
  mine.matches.status='final'; await visit(view,'Home'); await expect(home).toContainText('2:16 PM ET');
  await expect(page.locator('#liveMatchPanel')).toBeHidden(); // No second, contradictory “NEXT MATCH”.
  await openCard(home).click(); await expect.poll(()=>page.evaluate(()=>window.targets)).toEqual([[edition,later.id,true,true]]);
  await expect(page.locator('[data-competition-member="pairs"] summary')).toBeFocused();
  await page.locator('[data-competition-member="pairs"] summary').click(); await expect(hole.locator('input')).toHaveValue('7');
});

test('a late read after leaving Home neither fetches the next stage nor brings a previous captain or edition back', async t => {
  const state=cardFixture(), original=state.rpc;
  const entered=Promise.withResolvers(), release=Promise.withResolvers(); let hold=false;
  state.rpc=async (name,args)=>{
    const result=await original(name,args);
    if (hold && name==='get_captain_draft') { hold=false; entered.resolve(); await release.promise; }
    return result;
  };
  const view=await openHome(t,state), {page,home,calls}=view;
  await expect(home).toContainText('not been posted');
  hold=true; await check(page); await entered.promise;
  await visit(view,'More'); const reads=calls.length; release.resolve();
  await page.clock.fastForward(61_000);
  assert.equal(calls.length,reads,'no continuation reads or polling after leaving Home');
  state.draft={...draft,status:'open',next_side:'cardinal',can_pick:true,entries:[{id:golfer,is_captain:true,side:'cardinal'}]};
  await visit(view,'Home'); await expect(home).toContainText('Make your pick');
  await page.evaluate(()=>{ Object.defineProperty(document,'hidden',{configurable:true,value:true}); document.dispatchEvent(new Event('visibilitychange')); });
  const hidden=calls.length; await page.clock.fastForward(61_000); assert.equal(calls.length,hidden);
  state.draft={...state.draft,tournament_id:uuid(999)};
  await page.evaluate(()=>{ delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
  await expect(home.getByRole('button',{name:'Try again'})).toBeVisible(); await expect(home).not.toContainText('Make your pick');
  state.draft={...state.draft,tournament_id:edition}; await page.evaluate(()=>{window.testUser='different identity';});
  await home.getByRole('button',{name:'Try again'}).click(); await expect(home).not.toContainText('Make your pick');
});

test('a current playing match opens the actual ordinary card, never an old first option; a replan cannot bind a dirty score to a new segment', async t => {
  const state=cardFixture(), earlier=native('ordinary',32,at('09')), live=native('ordinary',33,at('10'));
  earlier.matches.status='scheduled'; live.matches.status='live'; state.matches=[earlier,live]; state.draft=draft;
  live.matches.rounds=[{id:uuid(63),user_id:golfer,match_id:live.matches.id,course_id:course.id,tee_id:course.tees[0].id,scores:[]}];
  state.data.matches=state.matches.map(r=>r.matches); state.data.assignments=state.matches;
  state.data.segments=state.matches.flatMap(r=>r.matches.match_segments); state.data.rounds=live.matches.rounds;
  const view=await openHome(t,state), {page,home}=view; await expect(home).toContainText('6:16 AM ET');
  await openCard(home).click(); await expect(page.locator('#matchSelect')).toHaveValue(live.matches.id);
  const score=page.getByLabel('Hole 1 gross score',{exact:true}); await score.fill('7'); await visit(view,'Home');
  // An old ordinary planner can replace the unplayed plan while preserving its match ID.
  live.matches.match_segments[0].id=uuid(93); live.matches.match_segments[0].entry_mode='hole_outcomes';
  const answer=page.waitForEvent('dialog').then(async d=>{assert.match(d.message(),/unsaved/i);await d.dismiss();});
  await Promise.all([answer,openCard(home).click()]); await expect(page.locator('#homeView')).toBeVisible();
  await visit(view,'Play'); await expect(score).toHaveValue('7'); await visit(view,'Home');
  page.once('dialog',d=>d.accept()); await openCard(home).click(); await expect(page.locator('#holeOutcomeScorecard')).toBeVisible();
  await expect(page.locator('#scorecard')).toBeHidden(); await expect(page.locator('#matchSelect')).toHaveValue(live.matches.id);
});

test('opening tournament Play waits for my matchup choice even when I have just one, with no course setup or personal fallback', async t => {
  const state=cupFixture(), own=native('texas',30,at('12')), unrelated=native('texas',39,at('13'));
  unrelated.matches.name='Other Blue foursome';
  const otherPlayers=[90,91,92,93].map(n=>({user_id:uuid(n),side:'cardinal',team:'cardinal',profiles:{display_name:`Other player ${n}`}}));
  unrelated.matches.match_players=otherPlayers;unrelated.matches.match_segments[0].match_segment_players=otherPlayers;
  unrelated.matches.texas_scramble_squads.texas_scramble_squad_players=otherPlayers.map(p=>({...p,squad_id:unrelated.matches.texas_scramble_squads.id}));
  state.data.players.push(...otherPlayers.map(p=>({...p,tournament_id:edition,status:'active',role:'player'})));
  state.matches=[own];state.data.assignments=[own];state.data.matches=[own.matches,unrelated.matches];state.data.segments=own.matches.match_segments;
  state.data.scrambleSquads=[{...own.matches.texas_scramble_squads,texas_scramble_hole_scores:[]}];
  const view=await openHome(t,{...state,width:360}),page=view.page,play=page.locator('#scoreView');
  await visit(view,'Play');
  await noPlayerSetup(page);
  const choices=play.locator('#cupMatchups [data-cup-match-id]');await expect(choices).toHaveCount(1);
  assert.equal(await choices.getAttribute('data-cup-match-id'),own.matches.id);await expect(choices).toBeVisible();
  assert.ok(!(await play.innerText()).includes('Other Blue foursome'),'another group must not appear');await expect(page.locator('#teamScorecard')).toBeHidden();
  await matchup(page,own.matches.id).click();await expect(page.locator('#teamScorecard')).toBeVisible();await noPlayerSetup(page);
  await play.locator('[data-cup-back]').click();await expect(choices).toBeVisible();await expect(page.locator('#teamScorecard')).toBeHidden();
  assert.ok(!view.calls.some(n=>/^(submit|save|select_texas|publish|start)_/.test(n)),'opening or leaving my card cannot start play or save a score');
});

test('a player without a Cup assignment is never offered a blank or personal tournament scorecard', async t => {
  const state=cupFixture();
  state.data.rounds=[{id:uuid(98),match_id:null,user_id:golfer,course_id:course.id,tee_id:course.tees[0].id,course_handicap:0,
    scores:[{id:uuid(99),round_id:uuid(98),user_id:golfer,hole_number:1,gross_score:5}]}];
  const view=await openHome(t,{...state,width:360}),page=view.page;await visit(view,'Play');
  const status=page.locator('#cupMatchups').getByRole('status');
  await expect(status).toBeVisible(); await expect(status).toHaveText('You have no assigned Cup matchups.');
  await expect(page.locator('#scoreView select:visible,#scoreView input:visible,#scoreView button:visible')).toHaveCount(0);
  await noPlayerSetup(page); assert.deepEqual(state.fullReads,[]); assert.deepEqual(mutations(view),[]);
});

test('a 2027 matchup uses only its organizer-set tee; personal Play in another edition keeps the full eligible catalog and standalone scoring', async t => {
  const state=cupFixture();
  const venue=structuredClone(course);venue.name='Pinehurst No. 2';
  const holes=Array.from({length:18},(_,i)=>({hole_number:i+1,stroke_index:i+1,par:4,yardage:350}));
  venue.tees=['White','Gold','Blue','White / Blue'].map((name,i)=>({...course.tees[0],course_id:venue.id,holes,rating_category:'M',id:uuid(63+i),name}));
  venue.tees.push({...venue.tees[0],id:uuid(67),rating_category:'F'});
  const sat=native('ordinary',32,'2027-03-20T14:12:00Z'), match=sat.matches, segment=match.match_segments[0];
  Object.assign(match,{courses:{name:venue.name},cup_tee_id:uuid(64),scoring_mode:'net'});
  Object.assign(segment,{end_hole:9,scoring_mode:'net',handicap_allowance:90,match_stroke_cap:1});
  state.matches=[sat];state.data.courses=[venue];state.data.assignments=[sat];state.data.matches=[match];state.data.segments=[segment];
  const read=state.rpc;
  state.rpc=(name,args)=>{
    if(name!=='get_cup_side_card') return read(name,args);
    assert.deepEqual(args,{p_tournament_id:edition,p_match_id:match.id});
    return ok({actor_id:golfer,tournament_id:edition,match_id:match.id,course_id:venue.id,tee_id:match.cup_tee_id,match_status:match.status,
      segments:[{id:segment.id,start_hole:1,end_hole:9,format:segment.format,status:segment.status,side:'cardinal',differential:0,holes_played:0,scores:[],
        players:segment.match_segment_players.map(({user_id,side,profiles})=>({user_id,side,name:profiles.display_name}))}]});
  };
  const cup=await openHome(t,state), page=cup.page; await visit(cup,'Play');
  const choice=matchup(page,match.id); await expect(choice).toContainText('Pinehurst No. 2 · Gold tees');
  await noPlayerSetup(page); assert.deepEqual(state.fullReads,[]); await choice.click();
  await expect(page.locator('[data-cup-label]')).toContainText('Gold tees'); await noPlayerSetup(page);
  await expect(page.locator('[data-cup-side-card]').getByRole('spinbutton',{name:'Golfer',exact:true})).toBeVisible();
  assert.deepEqual(state.fullReads,[match.id]); assert.deepEqual(mutations(cup),[]);

  const personal=cardFixture(other); personal.data.courses=[venue];personal.data.profile.handicap_index=38;
  const legacy=await openHome(t,personal), p=legacy.page;await visit(legacy,'Play');
  await expect(p.locator('#cupPlay')).toBeHidden();await expect(p.locator('#matchSelect option:checked')).toHaveText('Standalone gross scorecard');
  await p.locator('#courseSelect').selectOption(venue.id); const tees=p.locator('#teeSelect');
  assert.deepEqual(await tees.locator('option:not(:disabled)').evaluateAll(rows=>rows.map(o=>o.value)),['',uuid(63),uuid(64),uuid(65),uuid(66)]);
  await tees.selectOption(uuid(65));await expect(tees).toHaveValue(uuid(65));
  await p.getByLabel('Hole 1 gross score',{exact:true}).fill('5');
  await expect(p.locator('#grossTotal')).toHaveText('5');await expect(p.locator('#netTotal')).toHaveText('5');
  await expect(p.locator('#scorecard')).not.toContainText(/match: \d+ strokes?/i);assert.deepEqual(mutations(legacy),[]);
});

test('Texas waits for organizer setup, opens a configured White tee, and preserves a previously scored Blue card', async t => {
  for(const binding of [null,'White','Blue']) {
    const state=cupFixture();
    const tx=native('texas',30,at('12')),squad=tx.matches.texas_scramble_squads;
    // Deliberately distinct hole metadata: a Blue label over White geometry is not the saved card.
    const alt={...course.tees[0],id:uuid(66),name:'Blue',rating_category:'M',holes:course.tees[0].holes.map(h=>h.hole_number===1?{...h,par:5}:h)};
    state.data.courses=[{...course,tees:[{...course.tees[0],rating_category:'U'},alt,{...alt,id:uuid(67),name:'Gold'},{...alt,id:uuid(68),name:'White Tee',rating:null}]}];
    const session=squad.texas_scramble_sessions, savedBlue=binding==='Blue';
    const status=binding?'live':'scheduled';
    Object.assign(session,{status,course_id:binding?course.id:null,tee_id:binding?(savedBlue?alt.id:course.tees[0].id):null});
    Object.assign(tx.matches,{status,course_id:session.course_id,courses:binding?{name:course.name}:null});
    squad.status=tx.matches.match_segments[0].status=status;
    state.savedTexas=squad.texas_scramble_hole_scores=savedBlue?[{id:uuid(75),squad_id:squad.id,hole_number:1,gross_score:5,tee_shot_player_id:partner,submitted_by:golfer}]:[];
    state.matches=[tx];state.data.assignments=[tx];state.data.matches=[tx.matches];state.data.scrambleSquads=[squad];state.data.segments=tx.matches.match_segments;
    const before=structuredClone({session,scores:state.savedTexas});
    const view=await openHome(t,state),page=view.page;await visit(view,'Play');
    const choice=matchup(page,tx.matches.id);await expect(choice).toBeVisible();await noPlayerSetup(page);
    if(binding) await expect(choice).toContainText(`${binding} tees`);
    else await expect(choice).not.toContainText(/(?:White|Blue|Gold) tees/i);
    assert.deepEqual(state.fullReads,[]);await choice.click();
    if(!binding) {
      const notice=page.locator('[data-cup-shell-status]');await expect(notice).toBeVisible();await expect(notice).toContainText(/organizer.*setting up/i);
      await expect(page.locator('#roundWorkspace')).toBeHidden();await expect(page.locator('#scoreView input:visible,#scoreView select:visible')).toHaveCount(0);
    } else {
      await expect(page.locator('[data-cup-label]')).toContainText(`${course.name} · ${binding} tees`);
      const row=page.locator('#teamScorecardRows .team-hole-row').first();await expect(row).toBeVisible();
      if(savedBlue) {
        await expect(row).toContainText('Par 5');await expect(row.getByLabel('Team gross')).toHaveValue('5');await expect(row.getByLabel('Tee shot used')).toHaveValue(partner);
        await expect(row.getByRole('button',{name:'Locked'})).toBeDisabled();await expect(row.getByLabel('Tee shot used')).toBeDisabled();
      } else { await expect(row).toContainText('Par 4');await expect(row.getByLabel('Team gross')).toBeEditable();await expect(row.getByLabel('Team gross')).toHaveValue(''); }
    }
    await noPlayerSetup(page);assert.deepEqual(state.fullReads,[tx.matches.id]);assert.deepEqual(mutations(view),[]);
    assert.deepEqual({session,scores:state.savedTexas},before);
  }
});

test('the nonplaying verified organizer opens exact draft setup; pending and signed-out accounts make no Home reads', async t => {
  const data=portalData(edition,golfer); data.memberships=[]; data.tournament=null; data.profile.role='admin';
  const admin=await openHome(t,{data,read:(table,fields,filters)=>{assert.equal(table,'tournaments'); assert.equal(filters.edition_year,2027);
    return ok([{id:edition,edition_year:2027,status:'open'}]); },rpc:(name,args)=>{assert.equal(name,'get_captain_draft'); assert.equal(args.target_tournament_id,edition);return ok({...draft,roster:[],can_start:true});}});
  await admin.home.getByRole('button',{name:'Set up draft',exact:true}).click();
  await expect(admin.page).toHaveURL(`${origin}/admin.html?tool=draft&edition=${edition}`);
  for (const signedOut of [false,true]) {
    const pending=portalData(edition,golfer); pending.memberships[0].status='pending';
    const restricted=await openHome(t,{data:pending,signedOut,rpc:()=>{throw new Error('Unapproved tournament access');}});
    await expect(restricted.page.locator(signedOut?'#authView':'#accessPendingView')).toBeVisible();
    await check(restricted.page); await restricted.page.clock.fastForward(61_000); assert.deepEqual(restricted.calls,[]);
    await expect(restricted.home).toBeHidden();
  }
});

test('Friday builder rechecks organizer authority on activation and protects pending portal edits before leaving', async t => {
  const state=cardFixture(), base=state.rpc; let authorized=true;
  state.data.memberships[0].role='admin';
  state.rpc=(name,args)=>name==='is_tournament_admin' ? (assert.equal(args.target_tournament_id,edition),ok(authorized)) : base(name,args);
  const view=await openHome(t,state), {page,home}=view, build=home.getByRole('button',{name:'Build Friday pairings'});
  await expect(build).toBeVisible(); authorized=false; await build.click(); await expect(build).toBeHidden(); await expect(home).toBeVisible();
  authorized=true; await visit(view,'Play'); await page.locator('#courseSelect').selectOption(course.id); await page.locator('#teeSelect').selectOption(course.tees[0].id);
  const gross=page.getByLabel('Hole 1 gross score',{exact:true}); await gross.fill('7'); await visit(view,'Home');
  const answerLeavePrompt = async leave => {
    const handled = page.waitForEvent('dialog').then(async dialog => {
      const expected = dialog.type()==='confirm' && dialog.message()==='Leave the portal for Friday pairings? Unsaved portal entries will be lost.';
      if (expected && leave) await dialog.accept(); else await dialog.dismiss();
      assert.ok(expected, 'Friday navigation must ask about the unsaved portal entry');
    });
    // Clicking starts an asynchronous read. Finish this decision before registering for the next one.
    await Promise.all([handled,build.click()]);
  };
  await answerLeavePrompt(false);
  assert.ok(page.url()===`${origin}/portal.html` && await home.isVisible(), 'Cancel keeps the organizer on Home');
  assert.ok(await gross.inputValue()==='7', 'Cancel keeps the unsaved score');
  await answerLeavePrompt(true);
  await expect.poll(()=>page.url()===`${origin}/admin.html?tool=friday&edition=${edition}`, {message:'Accept opens Friday pairings for this edition'}).toBe(true);
});

test('a late local pick refreshes only the matching edition; no reads behind an open profile dialog', async t => {
  const state=cardFixture();
  state.draft={...draft,status:'open',next_side:'cardinal',can_pick:true,entries:[{id:golfer,is_captain:true,side:'cardinal'}]};
  const {home,page,calls}=await openHome(t,state); await expect(home).toContainText('Make your pick');
  const signal=id=>page.locator('#dashboardView').evaluate((node,tournamentId)=>node.dispatchEvent(new CustomEvent('captain-draft:changed',{bubbles:true,detail:{tournamentId}})),id);
  const count=()=>calls.filter(x=>x==='get_captain_draft').length;
  state.draft={...state.draft,can_pick:false,next_side:'silver'}; const old=count(); await signal(uuid(999)); assert.equal(count(),old);
  await signal(edition); await expect(home).toContainText('Follow the draft');
  await page.getByRole('button',{name:'Edit profile'}).click(); const name=page.locator('#profileDisplayName'); await name.fill('Keep this edit');
  const behind=count(); await page.clock.fastForward(61_000); await signal(edition); assert.equal(count(),behind);
  await expect(name).toHaveValue('Keep this edit'); await expect(name).toBeFocused();
  state.draft={...state.draft,next_side:'cardinal',can_pick:true}; await page.getByRole('button',{name:'Cancel',exact:true}).click();
  await expect(home).toContainText('Make your pick');
});

test('a Home switch waits for an in-flight score save on the original card', async t => {
  const state=cardFixture(), texas=native('texas',30,at('12')), ordinary=native('ordinary',32,at('10'));
  state.matches=[texas]; state.draft=draft;
  const started=Promise.withResolvers(), release=Promise.withResolvers();
  const view=await openHome(t,{...state,saveTexas:async payload=>{
    started.resolve(); await release.promise; return {hole:{id:uuid(71),hole_number:1,gross_score:4,tee_shot_player_id:golfer,squad_id:payload.squadId},finalized:false};
  }});
  const {page,home}=view; await openCard(home).click(); const row=page.locator('#teamScorecardRows .team-hole-row').first();
  await row.locator('input').fill('4'); await row.locator('select').selectOption(golfer); await row.getByRole('button',{name:'Save hole'}).click(); await started.promise;
  ordinary.matches.status='live'; state.matches.push(ordinary); await visit(view,'Home'); await expect(home).toContainText('Early Four-Ball');
  await openCard(home).click(); await expect(home).toContainText(/finish saving/i);
  await expect(page.locator('#matchSelect')).toHaveValue(texas.matches.id);
  release.resolve(); await expect(row.locator('button').filter({ hasText: /^Locked$/ })).toHaveCount(1);
  await openCard(home).click(); await expect(page.locator('#matchSelect')).toHaveValue(ordinary.matches.id); await expect(page.locator('#scoreView')).toBeVisible();
});
