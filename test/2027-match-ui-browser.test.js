import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';

// Real pages, loaders, controls, scorer and save payloads. Only the SDK is local;
// it returns synthetic records. Do not fetch a hosted endpoint, CDN or real profile.
const root = new URL('../', import.meta.url), origin = 'http://127.0.0.1';
const uuid = n => `90000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [edition, other, organizer, golfer, plus, second, course, tee, card] = Array.from({ length: 9 }, (_, i) => uuid(i + 1));
function fixture(actor = organizer) {
  const tournament = { id: edition, slug: 'hereford-cup-2027', edition_year: 2027, name: 'Test Cup', status: 'open' };
  const tournaments = [tournament, { ...tournament, id: other, slug: 'another-cup', name: 'Control Cup' }];
  const holes = Array.from({ length: 18 }, (_, i) => ({ hole_number: i + 1, par: 4, stroke_index: i < 9 ? 2 * i + 1 : 2 * (i - 8) }));
  const profiles = [organizer, golfer, plus, second].map((id, i) => ({ id, display_name: `Test player ${i}`, role: i ? 'player' : 'admin', handicap_index: [0,38,-2,34][i] }));
  const courses = [{ id: course, name: 'Test links', active: true, tees: [{ id: tee, name: 'White', rating_category: 'M', rating: 72, slope: 113, par: 72, holes }] }];
  const memberships = profiles.map((profile, i) => ({ user_id: profile.id, team: i < 2 ? 'cardinal' : 'silver', profiles: profile, role: 'player',
    tournament_id: edition, status: 'active', tournaments: tournament }));
  return { actor, tournaments, courses, holes, memberships, profiles, matches: [], rounds: [], writes: [], reads: [] };
}
const sdk = `export const createClient=()=>({auth:{getSession:()=>window.readSession()},rpc:window.readRpc,
  from(table){const q={table,filters:{}};return {select(s){q.select=s;return this},eq(k,v){q.filters[k]=v;return this},
  in(){return this},contains(){return this},order(){return this},limit(){return this},range(){return this},
  single(){return window.readRows(q,true)},maybeSingle(){return window.readRows(q,true)},then(ok,no){return window.readRows(q,false).then(ok,no)}}}});`;
let chrome;
before(async () => { chrome = await chromium.launch({ channel: 'chrome' }); });
after(async () => { await chrome?.close(); });
async function open(t, f, path) {
  const page = await chrome.newPage({ serviceWorkers: 'block' });
  t.after(() => page.close());
  const errors = []; page.on('pageerror', e => errors.push(e.message)); t.after(() => assert.deepEqual(errors, []));
  page.setDefaultTimeout(4000);
  await page.exposeFunction('readSession', () => ({ data: { session: { user: { id: f.actor } } } }));
  await page.exposeFunction('readRows', async (q, one) => {
    f.reads.push(q);
    const special = await f.project?.(q, one);
    if (special !== undefined) return { data: special };
    const tables = { tournaments: f.tournaments, courses: f.courses, tournament_memberships: f.memberships, profiles: f.profiles,
      matches: f.matches, match_segments: f.matches.flatMap(m => m.match_segments), rounds: f.rounds };
    const rows = (tables[q.table] ?? []).filter(r => Object.entries(q.filters).every(([k,v]) => k.includes('.') || r[k] === v));
    return { data: one ? rows[0] ?? null : rows };
  });
  await page.exposeFunction('readRpc', async (name, args) => {
    const special = await f.rpc?.(name, args);
    if (special !== undefined) return { data: special };
    if (name === 'save_match_plan_with_entry_modes') {
      f.writes.push(args); const m = args.match_payload;
      f.matches.push({ ...m, id: card, format: args.segment_payload[0].format, match_segments: args.segment_payload.map(({players,...s}, i) => ({
        ...s, id: uuid(20+i), match_id: card, match_segment_players: players, match_hole_outcomes: [], status: 'scheduled' })) });
      return { data: card };
    }
    if (name === 'get_competition_totals') return { data: { blue: 0, white: 0, event_count: 0, pending_count: 0 } };
    if (name === 'get_captain_draft') return { data: { tournament_id: edition, status: 'not_started', writable: true, entries: [], roster: f.profiles.map(p => ({ id: p.id, name: p.display_name })) } };
    if (name === 'is_tournament_admin') return { data: f.profiles.some(p => p.id === f.actor && p.role === 'admin') && f.tournaments.some(t => t.id === args.target_tournament_id) };
    if (name.startsWith('request_')) return { data: null };
    throw new Error(`Unexpected RPC ${name}`);
  });
  await page.route('**/*', async r => {
    const u = new URL(r.request().url());
    if (u.origin !== origin || r.request().method() !== 'GET') return r.abort();
    const js = body => r.fulfill({ contentType: 'text/javascript', body });
    if (u.pathname === '/local-sdk.js') return js(sdk);
    if (u.pathname === '/src/config.js') return js("export const hasSupabaseConfig=()=>true,SUPABASE_URL=location.origin,SUPABASE_PUBLISHABLE_KEY='test';");
    if (!/^\/((?:portal|admin)\.html|[\w-]+\.css|src\/[\w-]+\.js|assets\/icon\.svg)$/.test(u.pathname)) return r.abort();
    let body = await readFile(new URL(u.pathname.slice(1),root), 'utf8');
    if (u.pathname.endsWith('.html')) body = body.replace('</head>','<script type="importmap">{"imports":{"https://esm.sh/@supabase/supabase-js@2":"/local-sdk.js"}}</script></head>');
    return r.fulfill({ contentType: { html:'text/html', css:'text/css', js:'text/javascript', svg:'image/svg+xml' }[u.pathname.split('.').at(-1)], body });
  });
  await page.goto(`${origin}/${path}`);
  await page.locator(path.startsWith('admin') ? '#adminContent' : '#dashboardView').waitFor();
  return page;
}
const values = locator => locator.evaluateAll(list => list.map(el => el.value));

test('new event plans submit separate regulation nines, format allowances and different Singles opponents', async t => {
  const f = fixture(), page = await open(t, f, 'admin.html?tool=matches');
  const form = page.locator('#matchPlanForm'), cards = form.locator('.segment-card');
  const field = name => cards.locator(`[name=${name}]`);
  await form.locator('#matchTournament').selectOption(edition);
  assert.deepEqual(await values(field('startHole')), ['1','10']);
  assert.deepEqual(await values(field('endHole')), ['9','18']);
  assert.deepEqual(await values(field('pointValue')), ['1','1']);
  for (const format of ['singles','fourball','singles']) {
    for (const el of await field('format').all()) await el.selectOption(format);
    const allowance = format === 'singles' ? '100' : '90';
    assert.deepEqual(await values(field('handicapAllowance')), [allowance,allowance]);
  }
  await form.locator('[name=matchName]').fill('Synthetic two nines');
  await form.locator('[name=session]').fill('Morning');
  await form.locator('[name=startsAt]').fill('2027-03-20T08:00');
  for (const nine of await cards.all()) {
    await nine.locator('[data-player-select]').nth(0).selectOption(golfer);
    await nine.locator('[data-player-select]').nth(1).selectOption(plus);
  }
  const save = form.locator('button[type=submit]');
  await save.click();
  await expect(form.locator('#matchPlanMessage')).toContainText(/different opponent|new opponent/i);
  assert.equal(f.writes.length, 0);
  await cards.nth(1).locator('[data-player-select]').nth(1).selectOption(second);
  // The disabled/read-only defaults must also be validated at the payload boundary.
  for (const [name, invalid, valid, message] of [['pointValue','0.5','1',/point/i], ['endHole','18','9',/nine|1–9/i], ['handicapAllowance','80','100',/100%|allowance/i]]) {
    const input = field(name).first();
    await input.evaluate((el,v) => { el.value=v; },invalid);
    await save.click(); await expect(form.locator('#matchPlanMessage')).toContainText(message);
    assert.equal(f.writes.length,0); await input.evaluate((el,v) => { el.value=v; },valid);
  }
  await save.click(); await expect(form.locator('#matchPlanMessage')).toHaveText('Match plan saved.');
  assert.equal(f.writes.length,1);
  assert.deepEqual(f.writes[0].segment_payload.map(s=>[s.start_hole,s.end_hole,s.point_value,s.handicap_allowance,s.players[1].user_id]), [[1,9,1,100,plus],[10,18,1,100,second]]);
  assert.ok(f.writes[0].segment_payload.every(s => !Object.hasOwn(s,'match_stroke_cap')), 'only the database stamps the rule');
  await form.locator('#matchTournament').selectOption(other);
  assert.deepEqual(await values(field('pointValue')), ['0.5','0.5']);
  assert.deepEqual(await values(field('format')), ['fourball','foursomes']);
});

function scoredFixture(actor) {
  // The SDK projections below mimic stored records, not user-editable match rules.
  const f = fixture(actor);
  const lineup = (id, index, side, n) => ({ user_id: id, segment_id: uuid(20+n), side, team: side, playing_order: index,
    profiles: f.profiles.find(p => p.id === id) });
  const m = { id: card, tournament_id: edition, course_id: course, name: 'Two nines', starts_at: '2027-03-20T12:00:00Z', session: 'Morning',
    format: 'singles', scoring_mode: 'net', status: 'live', texas_scramble_squads: null, match_players: f.memberships.slice(1).map(p=>({user_id:p.user_id,team:p.team})),
    match_segments: [plus,second].map((op,i)=>({ id:uuid(20+i), match_id:card, segment_number:i+1, start_hole:i ? 10 : 1, end_hole:i ? 18 : 9,
      match_stroke_cap:1, scoring_mode:'net', format:'singles', entry_mode:'individual_scores', handicap_allowance:100, point_value:1, status:'live', differential:0, holes_played:0,
      match_segment_players:[lineup(golfer,1,'cardinal',i),lineup(op,2,'silver',i)],match_hole_outcomes:[] })) };
  f.matches = [m];
  f.rounds = [golfer,plus,second].map((user_id,i)=>({ id:uuid(30+i), match_id:card, course_id:course, tee_id:tee, user_id, course_handicap:[38,-2,34][i],
    tees: f.courses[0].tees[0], scores: f.holes.filter(h => actor === organizer || h.hole_number === 1).map(h=>({id:uuid(100+20*i+h.hole_number), round_id:uuid(30+i),user_id,hole_number:h.hole_number,gross_score:i === 1 ? 4 : 5})) }));
  f.project = (q, one) => {
    if (q.table !== 'match_players') return;
    assert.equal(q.filters.user_id, f.actor); assert.equal(q.filters['matches.tournament_id'], edition);
    const match = structuredClone(m);
    if (q.select.includes('match_segments(') && !/match_segments\(\*|match_stroke_cap/.test(q.select)) {
      for (const s of match.match_segments) delete s.match_stroke_cap;
    }
    const fields = /match_handicaps:rounds\(([^()]*)\)/.exec(q.select)?.[1];
    if (fields) {
      assert.deepEqual(fields.split(',').map(s=>s.trim()).sort(), ['course_handicap','match_id','tee_id','user_id']);
      match.match_handicaps = f.rounds.map(r => Object.fromEntries(fields.split(',').map(k=>[k.trim(),r[k.trim()]])));
    }
    if (one) {
      assert.equal(q.filters.match_id, card); assert.equal(q.filters['matches.rounds.user_id'], f.actor);
      match.rounds = f.rounds.filter(r => r.user_id === f.actor);
    } else match.rounds = [{ scores:[{count:1}] }];
    const assignment = { user_id: f.actor, team:'cardinal', matches: match };
    return one ? assignment : [assignment];
  };
  return f;
}

test('Play separates uncapped personal net from match strokes and reopens the exact card without losing drafts', async t => {
  const f = scoredFixture(golfer), secondRound = f.rounds.pop();
  f.profiles.find(p => p.id === golfer).handicap_index = 7; // A later profile edit cannot re-handicap a saved round.
  const page = await open(t,f,'portal.html');
  await expect(page.locator('#matchPreview')).toContainText(/(?:one|1) (?:received )?stroke per hole/i);
  await page.locator('#memberNav [data-member-view="score"]').click();
  const summary = page.locator('#segmentSummaries > div'), row = n => page.locator('#scorecard .hole-row').nth(n-1);
  await expect(page.locator('#courseHandicap')).toHaveText('38');
  await expect(page.locator('#assignmentSummary')).toContainText(/lowest.*18-hole/i);
  await expect(row(1)).toContainText(/Match: 1 stroke/);
  await expect(summary.nth(1)).toContainText(/Match strokes pending/i);
  await expect(summary.nth(0)).toContainText(/Personal net 2\b.*Match net 4\b/i);
  await row(12).locator('input').fill('5');
  await expect(summary.nth(1)).toContainText(/Personal net 3\b/i);
  await expect(page.locator('#grossTotal')).toHaveText('10');
  // The back-nine opponent has now started their own round. No existing handicap changes.
  f.rounds.push(secondRound);
  await page.locator('#memberNav [data-member-view="home"]').click();
  await page.getByRole('button',{name:'Open scorecard',exact:true}).click();
  await expect(row(10)).toContainText(/Match: 1 stroke/);
  await expect(row(12)).toContainText(/Match: 0 strokes/);
  await expect(summary.nth(1)).toContainText(/Personal net 3\b.*Match net 5\b/i);
  await expect(row(12).locator('input')).toHaveValue('5');
  await expect(row(1).locator('input')).toHaveAttribute('readonly','');
  assert.equal(f.writes.length,0);
});

test('a missing opponent round never turns a profile or the personal subtotal into a match net', async t => {
  const f = scoredFixture(golfer); f.rounds = f.rounds.filter(r=>r.user_id !== plus);
  const page = await open(t,f,'portal.html');
  await page.locator('#memberNav [data-member-view="score"]').click();
  const front = page.locator('#segmentSummaries > div').first();
  await expect(front).toContainText(/Personal net 2\b/i);
  await expect(front).toContainText(/Match strokes pending/i);
  assert.doesNotMatch(await front.innerText(),/match net\s+\d/i);
  await page.locator('#matchSelect').selectOption('');
  await page.selectOption('#courseSelect',course); await page.selectOption('#teeSelect',tee);
  await page.getByLabel('Hole 1 gross score',{exact:true}).fill('5');
  await expect(page.locator('#grossTotal')).toHaveText('5');
  await expect(page.locator('#netTotal')).toHaveText('5');
  assert.doesNotMatch(await page.locator('#scorecard').innerText(),/match: \d stroke/i);
});

test('Play does not use a round from a different tee for match strokes when the two startup reads race', async t => {
  const f = scoredFixture(golfer), existingProjection = f.project;
  f.project = (q, one) => q.table === 'rounds' && q.filters.user_id === golfer ? [] : existingProjection(q,one);
  const alternative = { ...f.courses[0].tees[0], id:uuid(90),name:'Copper' }; f.courses[0].tees.push(alternative);
  const page = await open(t,f,'portal.html'); await page.locator('#memberNav [data-member-view="score"]').click();
  await page.selectOption('#teeSelect',alternative.id); await page.getByLabel('Hole 1 gross score',{exact:true}).fill('5');
  await expect(page.locator('#segmentSummaries > div').first()).toContainText(/Match strokes pending/i);
});

test('Admin previews the stored stroke policy but never replaces a saved result with a browser recalculation', async t => {
  const f = scoredFixture(organizer), page = await open(t,f,'admin.html?tool=scorecards');
  await page.selectOption('#resultMatch', card);
  const front = page.locator('#resultSegmentRows > fieldset').first();
  await expect(front).toContainText('Match Halved');
  await expect(front).toContainText(/(?:one|1) (?:received )?stroke per hole/i);
  await expect(page.locator('#resultSegmentRows > fieldset').nth(1)).toContainText('Blue wins 2 & 1');
  // A legacy saved match in exactly the same event remains authoritative.
  Object.assign(f.matches[0].match_segments[0],{match_stroke_cap:null,status:'final',differential:-1,holes_played:9});
  await page.reload(); await page.selectOption('#resultMatch',card);
  await expect(front).toContainText('White wins 1 Up');
  assert.doesNotMatch(await front.innerText(),/stroke per hole/i);
});

for (const start of [1,10]) test(`the event can publish only the ${start === 1 ? 'front' : 'back'} nine without synthesizing another nine`, async t => {
  const f = fixture(), page = await open(t,f,'admin.html?tool=matches'), form = page.locator('#matchPlanForm');
  await form.locator('#matchTournament').selectOption(edition);
  await form.locator('.remove-segment').nth(start === 1 ? 1 : 0).click();
  const matchName = form.locator('[name=matchName]'); await matchName.fill('One nine');
  await form.locator('[name=session]').fill('Morning'); await form.locator('[name=startsAt]').fill('2027-03-20T08:00');
  await form.locator('[name=format]').selectOption('fourball');
  const slots = form.locator('[data-player-select]');
  for (const [i,id] of [organizer,golfer,plus,second].entries()) await slots.nth(i).selectOption(id);
  await form.locator('button[type=submit]').click();
  await expect(form.locator('#matchPlanMessage')).toHaveText('Match plan saved.');
  assert.deepEqual(f.writes[0].segment_payload.map(s=>[s.start_hole,s.end_hole,s.format,s.scoring_mode,s.handicap_allowance,s.point_value]), [[start,start+8,'fourball','net',90,1]]);
});

test('the event planner keeps the returning golfer, rule-controlled net mode and other format settings distinct', async t => {
  const f = fixture(), page = await open(t,f,'admin.html?tool=matches');
  const form = page.locator('#matchPlanForm'), cards = form.locator('.segment-card');
  const front = cards.nth(0), back = cards.nth(1);
  await form.locator('#matchTournament').selectOption(edition);
  await expect(form.locator('#addSegment')).toBeDisabled();
  await form.locator('[name=matchName]').fill('Changing opponent');
  await form.locator('[name=session]').fill('Morning'); await form.locator('[name=startsAt]').fill('2027-03-20T08:00');
  await front.locator('[name=format]').selectOption('foursomes');
  const allowance = front.locator('[name=handicapAllowance]'); await allowance.fill('75');
  await front.locator('[name=format]').selectOption('fourball'); await expect(allowance).toHaveValue('90');
  await front.locator('[name=format]').selectOption('foursomes'); await expect(allowance).toHaveValue('75');
  await front.locator('[name=scoringMode]').selectOption('gross');
  await front.locator('[name=format]').selectOption('singles');
  await expect(front.locator('[name=scoringMode]')).toHaveValue('net'); await expect(allowance).toHaveValue('100');
  for (const [nine,ids] of [[front,[organizer,plus]],[back,[golfer,second]]]) {
    for (const [i,id] of ids.entries()) await nine.locator('[data-player-select]').nth(i).selectOption(id);
  }
  await form.locator('button[type=submit]').click();
  await expect(form.locator('#matchPlanMessage')).toContainText(/returning player|same player|one player/i);
  assert.equal(f.writes.length,0);
  await front.locator('.remove-segment').click();
  await form.locator('#addSegment').click();
  assert.deepEqual(await values(cards.locator('[name=startHole]')), ['1','10']);
  assert.deepEqual(await values(back.locator('[data-player-select]')), [golfer,second,'','']);
  await front.locator('[data-player-select]').nth(0).selectOption(organizer);
  await front.locator('[data-player-select]').nth(1).selectOption(second);
  await front.locator('[name=scoringMode]').evaluate(el=>{el.value='gross';});
  await form.locator('button[type=submit]').click();
  await expect(form.locator('#matchPlanMessage')).toContainText(/net/i); assert.equal(f.writes.length,0);
});

test('a planner save and retained Admin scorecard agree with the database-stamped rule and official scorer', { timeout: 60000 }, async t => {
  const db = await createMixedEntryFixture({ throughMigration: 50 }); t.after(() => db.db.close());
  const read = (sql, args = []) => db.as(db.admin, sql, args);
  await db.db.query("update public.tournaments set slug='hereford-cup-2027',edition_year=2027 where id=$1",[db.tournament]);
  const f = fixture(db.admin);
  f.tournaments = await read('select * from public.tournaments where id=$1',[db.tournament]);
  f.profiles = await read('select id,role,display_name from public.profiles where id=$1',[db.admin]);
  f.memberships = await read(`select user_id,team,m.role,m.status,tournament_id,jsonb_build_object('display_name',p.display_name) profiles
    from public.tournament_memberships m join public.profiles p on p.id=m.user_id where tournament_id=$1`, [db.tournament]);
  f.courses = [{ id:db.tee.course_id, name:'Test links', tees:[db.tee], active:true }];
  const rounds = matchId => read(`select r.*, coalesce((select jsonb_agg(s order by s.hole_number) from public.scores s where s.round_id=r.id),'[]') scores,
    jsonb_build_object('holes',(select jsonb_agg(jsonb_build_object('hole_number',h.hole_number,'stroke_index',h.stroke_index)) from public.holes h where h.tee_id=r.tee_id)) tees
    from public.rounds r where r.match_id=$1`,[matchId]);
  let savedId, retainedReads = 0;
  f.rpc = async (name,args) => {
    if (name !== 'save_match_plan_with_entry_modes') return;
    assert.ok(args.segment_payload.every(s=>!Object.hasOwn(s,'match_stroke_cap')));
    const [{id}] = await read('select public.save_match_plan_with_entry_modes($1,$2) id',[JSON.stringify(args.match_payload),JSON.stringify(args.segment_payload)]);
    f.writes.push(name); savedId = id; return id;
  };
  f.project = async (q, one) => {
    if (q.table === 'rounds') return savedId ? rounds(savedId) : [];
    if (q.table !== 'matches') return;
    const matches = await read(`select m.*,coalesce((select jsonb_agg(to_jsonb(s)||jsonb_build_object('match_segment_players',
      (select jsonb_agg(p order by p.playing_order) from public.match_segment_players p where p.segment_id=s.id),'match_hole_outcomes','[]'::jsonb) order by s.segment_number)
      from public.match_segments s where s.match_id=m.id),'[]') match_segments from public.matches m where tournament_id=$1 and ($2::uuid is null or m.id=$2)`,[db.tournament,q.filters.id??null]);
    for (const m of matches) {
      if (!/match_segments\(\*|match_stroke_cap/.test(q.select)) for (const s of m.match_segments) delete s.match_stroke_cap;
      if (q.select.includes('rounds(')) m.rounds = await rounds(m.id);
      if (one && q.select.includes('texas_scramble_squads!')) {
        assert.deepEqual([q.filters.id,q.filters.tournament_id],[savedId,db.tournament]);
        retainedReads++; m.texas_scramble_squads = null;
      }
    }
    return one ? matches[0] : matches;
  };
  const planner = await open(t,f,`admin.html?tool=matches&edition=${db.tournament}`), form=planner.locator('#matchPlanForm');
  await form.locator('[name=matchName]').fill('Synthetic singles'); await form.locator('[name=session]').fill('Morning');
  await form.locator('[name=startsAt]').fill('2027-03-21T08:00'); await form.locator('#matchCourse').selectOption(db.tee.course_id);
  for (const [i, opponent] of [db.white,db.whitePartner].entries()) {
    const c=form.locator('.segment-card').nth(i); await c.locator('[name=format]').selectOption('singles');
    await c.locator('[data-player-select]').nth(0).selectOption(db.blue); await c.locator('[data-player-select]').nth(1).selectOption(opponent);
  }
  await form.locator('[type=submit]').click(); await expect(form.locator('#matchPlanMessage')).toHaveText('Match plan saved.');
  const facts = () => read('select match_stroke_cap, differential, holes_played from public.match_segments where match_id=$1 order by start_hole',[savedId]);
  assert.deepEqual((await facts()).map(s=>s.match_stroke_cap),[1,1]);
  const page = await open(t,f,`admin.html?tool=scorecards&edition=${db.tournament}&match=${savedId}`);
  const cards = page.locator('#resultSegmentRows > fieldset');
  await expect(cards.first()).toContainText('Waiting for completed scorecards');
  await page.locator('#scorecardHistory > summary').click();
  await page.selectOption('#adminTool','rules'); const unsaved = page.locator('#ruleForm [name=title]'); await unsaved.fill('Keep this rule draft');
  for (const [who,hcp,gross,start,count] of [[db.blue,38,5,1,18],[db.white,-2,4,1,9],[db.whitePartner,28,5,10,9]]) {
    const round = await db.openRound(who,savedId,db.tee.id,hcp);
    await db.saveScores(who,round,Array.from({length:count},(_,i)=>({hole_number:start+i,gross_score:gross})));
  }
  await page.goBack();
  await expect(cards.first()).toContainText('Match Halved'); await expect(cards.last()).toContainText('Blue wins 1 Up');
  await expect(cards.first()).toContainText(/one stroke per hole/i);
  assert.ok(retainedReads > 0); await expect(page.locator('#scorecardHistory')).toHaveAttribute('open','');
  assert.deepEqual((await facts()).map(s=>s.holes_played),[0,0], 'preview never settles a result');
  await page.goForward(); await expect(unsaved).toHaveValue('Keep this rule draft');
  assert.deepEqual(f.writes,['save_match_plan_with_entry_modes']);
  assert.equal((await db.complete(db.blue,savedId)).finalized,true);
  assert.deepEqual((await facts()).map(s=>[s.differential,s.holes_played]),[[0,9],[1,9]]);
});
