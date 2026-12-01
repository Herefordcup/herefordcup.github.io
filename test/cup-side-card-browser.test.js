import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';
import { frontNineGross, verifyNativeLedger } from '../e2e/helpers/cup-matchups-journey.mjs';

// Real Chrome, production module, synthetic SDK frames. Every page request is fulfilled
// from this checkout or refused; no server, accounts, credentials or external network.
const origin = 'http://127.0.0.1';
const uuid = n => `90000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [edition, match, course, tee, front, back, blue, partner, white, rival, alternate] =
  Array.from({ length: 11 }, (_, i) => uuid(i + 1));
const player = (user_id, name, side) => ({ user_id, name, side });
const players = [player(blue, 'Ellis <North>', 'cardinal'), player(partner, 'Robin Vale', 'cardinal'),
  player(white, 'Casey West', 'silver'), player(rival, 'Ari Lane', 'silver')];
const segment = (id = front, start = 1, lineup = players) => ({ id, start_hole: start, end_hole: start + 8,
  format: lineup.length === 4 ? 'fourball' : 'singles', status: 'scheduled', players: lineup, scores: [], differential: 0, holes_played: 0 });
const row = (n, user_id, hole_number, gross_score) => ({ id: uuid(n), user_id, hole_number, gross_score });
const ok = data => ({ data, error: null });
function fixture(segments = [segment()]) {
  return { segments, reads: [], writes: [], read(actor) {
    return { actor_id: actor, tournament_id: edition, match_id: match, course_id: course, tee_id: tee, match_status: this.matchStatus ?? 'scheduled',
      segments: this.segments.filter(s => s.players.some(p => p.user_id === actor)).map(s => ({ ...s, side: s.players.find(p => p.user_id === actor).side })) };
  } };
}
let chrome;
before(async () => { chrome = await chromium.launch({ channel: 'chrome', args: ['--disable-background-networking'] }); });
after(async () => { await chrome?.close(); });
async function open(t, f, { actor = blue, options = {}, viewport = { width: 360, height: 568 }, hasTouch = true } = {}) {
  const page = await chrome.newPage({ viewport, hasTouch, isMobile: hasTouch, serviceWorkers: 'block' });
  t.after(() => page.close());
  const errors = [], unexpected = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => { assert.deepEqual(errors, []); assert.deepEqual(unexpected, []); });
  await page.context().setOffline(true);
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === origin && route.request().method() === 'GET') {
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/cup-side-card.css"><main id="host"></main>' });
      if (/^\/(src\/(cup-side-card(?:-[a-z-]+)?|scoring)\.js|cup-side-card\.css)$/.test(url.pathname)) {
        try { return await route.fulfill({ contentType: url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript',
          body: await readFile(new URL(`..${url.pathname}`, import.meta.url), 'utf8') }); }
        catch (e) { if (e.code === 'ENOENT') return route.fulfill({ status: 404 }); throw e; }
      }
    }
    unexpected.push(url.href); return route.abort();
  });
  await page.exposeFunction('rpc', async (who, name, args) => {
    if (name === 'get_cup_side_card') {
      f.reads.push({ who, args });
      return (await f.get?.(who, args)) ?? ok(f.read(who));
    }
    if (name === 'submit_cup_side_hole') {
      f.writes.push({ who, args });
      if (f.submit) return f.submit(who, args);
    }
    throw new Error(`Unexpected call: ${name}`);
  });
  await page.goto(origin);
  const mounted = await page.evaluate(async ({ actor, base, options }) => {
    const { mountCupSideCard } = await import('/src/cup-side-card.js').catch(() => ({}));
    if (!mountCupSideCard) return false;
    window.actor = actor; window.selected = true; window.completions = []; window.settlements = [];
    window.pendingRPC = 0;
    const client = { rpc: async (...args) => { window.pendingRPC++; try { return await window.rpc(window.actor, ...args); } finally { window.pendingRPC--; } },
      auth: { getSession: async () => ({ data: { session: { user: { id: window.actor } } } }) } };
    window.mountCard = () => mountCupSideCard(document.querySelector('#host'), { ...base, ...options, userId: actor,
      getClient: async () => { await window.clientGate; return client; }, isCurrent: () => window.selected,
      onSettled: result => { window.settlements.push(result); return window.afterSettlement?.(); },
      onComplete: (...args) => { window.completions.push(args); return window.afterComplete?.(); } });
    window.card = window.mountCard();
    return ['hasDraft', 'isBusy', 'refresh', 'dispose'].every(k => typeof window.card?.[k] === 'function');
  }, { actor, base: { tournamentId: edition, matchId: match, teeId: tee }, options });
  assert.ok(mounted, 'the module must synchronously return its four-method controller');
  return page;
}
const hole = page => page.locator('[data-cup-hole]');
const field = (page, id) => page.locator(`input[data-cup-player="${id}"]`);
const save = page => page.getByRole('button', { name: 'Save hole', exact: true });
const refresh = page => page.evaluate(() => window.card.refresh());

// Chrome clicks and reads go to the deployed SQL functions in PGlite. This is
// independent of the hosted JWT/PostgREST journey; no passwords or real accounts.
test('two phone scorecards settle a four-golfer Best Ball nine using real SQL, not the lower gross or four sign-ins',async t=>{
  const d=await createMixedEntryFixture();t.after(()=>d.db.close());
  await d.db.query("update public.tournaments set slug='hereford-cup-2027',edition_year=2027,starts_on='2027-03-18',ends_on='2027-03-21' where id=$1",[d.tournament]);
  const golfers=d.players.map((p,i)=>({id:p.user_id,handicap:[0,0,9,4][i]}));
  for(const p of golfers)await d.as(d.admin,'select public.set_tournament_member_handicap($1,$2,$3)',[d.tournament,p.id,p.handicap]);
  const plan={name:'Morning group',session:'Saturday',tournament_id:d.tournament,course_id:d.tee.course_id,starts_at:'2027-03-20T12:30Z'};
  const nine={segment_number:1,start_hole:1,end_hole:9,format:'fourball',scoring_mode:'net',handicap_allowance:90,point_value:1,entry_mode:'individual_scores',players:d.players};
  const [{id}]=await d.as(d.admin,'select public.save_cup_side_match_plan($1,$2,$3) id',[JSON.stringify(plan),JSON.stringify([nine]),d.tee.id]);
  const f={reads:[],writes:[],
    get:async(who,a)=>ok((await d.as(who,'select public.get_cup_side_card($1,$2) card',[a.p_tournament_id,a.p_match_id]))[0].card),
    submit:async(who,a)=>ok((await d.as(who,'select public.submit_cup_side_hole($1,$2,$3,$4,$5,$6) receipt',
      [a.p_tournament_id,a.p_match_id,a.p_segment_id,a.p_tee_id,a.p_hole,JSON.stringify(a.p_scores)]))[0].receipt)};
  const options={tournamentId:d.tournament,matchId:id,teeId:d.tee.id}, pages=[];
  for(const p of golfers.slice(0,2))pages.push(await open(t,f,{actor:p.id,options}));
  for(const page of pages)await expect.poll(()=>page.locator('input[data-cup-player]:visible').count(),{message:'Both partner fields are present'}).toBe(2);
  const rows=async(sql,args)=>(await d.db.query(sql,args)).rows;
  assert.equal((await rows('select id from rounds where match_id=$1',[id])).length,0);
  for(const [h,gross] of frontNineGross.entries())for(const [i,page] of pages.entries()){
    await hole(page).selectOption(String(h+1));
    for(const j of [i,i+2])await field(page,golfers[j].id).fill(String(gross[j]));
    await save(page).click();await page.waitForFunction(()=>!window.card.isBusy());
  }
  const owners=golfers.map(p=>p.id), rounds=await rows('select * from rounds where user_id=any($1::uuid[])',[owners]), scores=await rows('select * from scores where user_id=any($1::uuid[])',[owners]);
  verifyNativeLedger({players:golfers,course:{id:d.tee.course_id},tee:d.tee},id,{rounds,scores},[9,9]);
  assert.deepEqual([...new Set(f.writes.map(w=>w.who))],owners.slice(0,2));
  assert.deepEqual(await rows('select s.differential,s.holes_played,s.point_value::int,m.status,(select count(*)::int from match_result_audit a where a.segment_id=s.id and a.action=\'finalized\') awards from match_segments s join matches m on m.id=s.match_id where m.id=$1',[id]),
    [{differential:1,holes_played:9,point_value:1,status:'final',awards:1}]);
  await refresh(pages[0]);await hole(pages[0]).selectOption('1');
  assert.equal(await field(pages[0],golfers[2].id).inputValue(),String(frontNineGross[0][2]));assert.equal(await field(pages[0],golfers[2].id).isEditable(),false);
});

test('opening the assigned Best Ball nine reads once and shows separate named gross fields without saving', async t => {
  const f = fixture(); f.segments[0].scores.push(row(100, blue, 1, 4), row(101, partner, 1, 6));
  const page = await open(t, f), card = page.locator('[data-cup-side-card]');
  await expect(hole(page)).toHaveValue('2');
  await expect(card).toContainText('Best Ball'); await expect(card).toContainText('Casey West'); await expect(card).toContainText('Ari Lane');
  await expect(card.getByRole('spinbutton')).toHaveCount(2);
  await expect(field(page, blue)).toHaveAccessibleName(/Ellis <North>/);
  await expect(field(page, partner)).toHaveAccessibleName(/Robin Vale/);
  await expect(card.getByText('Ellis <North>', { exact: true }).last()).toBeVisible();
  await expect(field(page, blue)).toHaveValue(''); await expect(save(page)).toBeDisabled();
  assert.deepEqual(f.reads, [{ who: blue, args: { p_tournament_id: edition, p_match_id: match } }]);
  assert.deepEqual(f.writes, []); assert.equal(await page.evaluate(() => window.card.hasDraft()), false);
});

test('an invalid shared read never exposes fields or trusts a foreign side, segment, score or result', async t => {
  const f = fixture(), page = await open(t, f); await expect(hole(page)).toBeVisible();
  const s = c => c.segments[0];
  for (const corrupt of [c => c.actor_id = white, c => c.tournament_id = alternate, c => c.match_id = alternate,
    c => c.tee_id = alternate, c => c.course_id = null, c => c.match_status = 'unknown', c => c.segments = [],
    c => s(c).side = 'silver', c => s(c).players[0].user_id = alternate, c => s(c).players.pop(),
    c => s(c).players[1].user_id = blue, c => s(c).players[2].side = 'cardinal', c => s(c).players[0].name = ' ',
    c => s(c).format = 'scramble', c => s(c).start_hole = 0, c => s(c).end_hole = '9',
    c => s(c).holes_played = 10, c => s(c).differential = -20,
    c => c.segments.push({ ...s(c), id: back }), c => c.segments.push({ ...s(c), start_hole: 10, end_hole: 18 }),
    c => s(c).scores.push(row(100, alternate, 1, 5)), c => s(c).scores.push(row(100, blue, 10, 5)),
    c => s(c).scores.push(row(100, blue, 1, '5')), c => s(c).scores.push(row(100, blue, 1, 4), row(100, partner, 1, 5)),
    c => s(c).scores.push(row(100, blue, 1, 4), row(101, blue, 1, 5))]) {
    f.get = () => { const data = structuredClone(f.read(blue)); corrupt(data); return ok(data); };
    await refresh(page); await expect(page.locator('[data-cup-side-card]')).toHaveCount(0, { timeout: 500 });
    await expect(page.locator('#host')).toContainText(/organizer/i); await expect(page.getByRole('spinbutton')).toHaveCount(0);
  }
  f.get = () => ({ data: f.read(blue), error: { code: '42501', message: `Not authorized for ${match}` } });
  await refresh(page); await expect(page.getByRole('spinbutton')).toHaveCount(0);
  assert.ok(!(await page.locator('#host').innerText()).includes(match)); assert.deepEqual(f.writes, []);
});

test('an unconfigured tee asks the organizer without sending even a card read', async t => {
  const f = fixture(), page = await open(t, f, { options: { teeId: null } });
  await expect(page.getByRole('status')).toContainText(/organizer/i);
  await expect(page.getByRole('combobox')).toHaveCount(0); assert.deepEqual(f.reads, []); assert.deepEqual(f.writes, []);
});

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
test('older loads and disposed controllers cannot redraw a newer matchup', async t => {
  const f = fixture(), first = deferred(); f.get = () => first.promise;
  const page = await open(t, f); await expect.poll(() => f.reads.length).toBe(1);
  f.get = () => ok(f.read(blue)); await refresh(page); await expect(hole(page)).toHaveValue('1');
  first.resolve({ error: { message: 'Older read failed' } });
  // Wait for the older browser request to actually finish before judging its effects.
  await page.waitForFunction(() => window.pendingRPC === 0);
  await expect(hole(page)).toBeVisible();
  const later = deferred(); f.get = () => later.promise;
  await page.evaluate(() => { window.late = window.card.refresh(); });
  await expect.poll(() => f.reads.length).toBe(3);
  await page.evaluate(() => { window.card.dispose(); document.querySelector('#host').textContent = 'Other matchup'; });
  later.resolve(ok(f.read(blue))); await page.evaluate(() => window.late);
  await expect(page.locator('#host')).toHaveText('Other matchup'); assert.deepEqual(f.writes, []);
});

test('teammate readback updates locked rows, not a dirty draft or its keyboard focus on a different hole', async t => {
  const f = fixture(), page = await open(t, f, { actor: partner });
  await hole(page).selectOption('2'); const editor = field(page, partner);
  await editor.fill('7'); await expect(editor).toBeFocused();
  assert.equal(await page.evaluate(() => window.card.hasDraft()), true);
  const published = [row(100, blue, 1, 4), row(101, partner, 1, 6), row(102, white, 1, 3)];
  f.segments[0].scores.push(...published); await refresh(page);
  await expect(editor).toBeFocused(); await expect(editor).toHaveValue('7'); await expect(hole(page)).toHaveValue('2');
  await expect(page.locator('[data-cup-progress]')).toContainText('1 of 9 holes saved');
  await hole(page).selectOption('1'); await expect(field(page, blue)).toHaveValue('4');
  await expect(editor).toHaveValue('6'); await expect(editor).not.toBeEditable(); await expect(save(page)).toBeDisabled();
  assert.equal(await page.getByRole('spinbutton').count(), 2);
  published[1].gross_score = 5; await refresh(page); await expect(editor).toHaveValue('5');
  await hole(page).selectOption('2'); await expect(editor).toHaveValue('7'); await expect(editor).toBeEditable();
  f.segments[0].scores.push(row(103, blue, 2, 4), row(104, partner, 2, 8)); await refresh(page);
  await expect(editor).toHaveValue('8'); await expect(editor).not.toBeEditable();
  assert.equal(await page.evaluate(() => window.card.hasDraft()), false); assert.deepEqual(f.writes, []);
});

test('a changed lineup does not inherit strokes typed for the previous matchup; final results are read-only', async t => {
  const s = segment(), f = fixture([s]), page = await open(t, f);
  await field(page, blue).fill('4'); await field(page, partner).fill('6'); await expect(save(page)).toBeEnabled();
  s.players = s.players.map(p => p.user_id === partner ? player(alternate, 'Avery Bay', 'cardinal') : p);
  await refresh(page); await expect(field(page, alternate)).toHaveValue(''); await expect(field(page, blue)).toHaveValue('');
  assert.equal(await page.evaluate(() => window.card.hasDraft()), false);
  s.scores.push(row(110, blue, 1, 3)); // Incomplete imported data must not be overwritten or count as a saved pair.
  await refresh(page); await expect(field(page, blue)).toHaveValue('3'); await expect(field(page, alternate)).not.toBeEditable();
  await expect(save(page)).toBeDisabled(); await expect(page.locator('[data-cup-progress]')).toContainText('0 of 9 holes saved');
  await expect(page.locator('[data-cup-side-card]')).toContainText(/organizer/i);
  f.matchStatus = 'final'; Object.assign(s, { status: 'final', differential: -2, holes_played: 8 });
  await refresh(page); await expect(page.locator('[data-cup-side-card]')).toContainText('White wins 2 & 1');
  await hole(page).selectOption('8'); await expect(field(page, alternate)).not.toBeEditable(); await expect(save(page)).toBeDisabled();
  assert.deepEqual(f.writes, []); assert.deepEqual(await page.evaluate(() => window.completions), []);
});

const waiting = { finalized: false, already_final: false, commentary_eligible: true };
const receipt = ({ actor = blue, segmentId = front, n = 1, side = 'cardinal', scores = [row(100, blue, n, 4), row(101, partner, n, 6)], completion = waiting } = {}) =>
  ({ actor_id: actor, tournament_id: edition, match_id: match, segment_id: segmentId, tee_id: tee, hole_number: n, side, scores, completion });
async function fillPair(page) { await field(page, blue).fill('4'); await field(page, partner).fill('6'); }
const forceSubmit = page => page.locator('#host form').dispatchEvent('submit');

test('one physical double tap submits both real golfers once; the other partner refreshes the same locked scores', async t => {
  const f = fixture(), gate = deferred(); f.submit = () => gate.promise;
  const scorer = await open(t, f), reader = await open(t, f, { actor: partner });
  await field(scorer, blue).fill('4');
  for (const invalid of ['', '0', '16', '1.5', '-2']) {
    await field(scorer, partner).fill(invalid); await expect(save(scorer)).toBeDisabled(); await forceSubmit(scorer);
  }
  assert.deepEqual(f.writes, []);
  await field(scorer, partner).fill('6'); await expect(save(scorer)).toBeEnabled();
  await save(scorer).scrollIntoViewIfNeeded(); const rect = await save(scorer).boundingBox();
  const tap = () => scorer.touchscreen.tap(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await tap(); await tap(); await forceSubmit(scorer); await refresh(scorer);
  await expect.poll(() => f.writes.length, { timeout: 1000 }).toBe(1);
  assert.deepEqual(f.writes, [{ who: blue, args: { p_tournament_id: edition, p_match_id: match, p_segment_id: front, p_tee_id: tee, p_hole: 1,
    p_scores: [{ user_id: blue, gross_score: 4 }, { user_id: partner, gross_score: 6 }] } }]);
  assert.equal(await scorer.evaluate(() => window.card.isBusy()), true); await expect(hole(scorer)).toBeDisabled();
  const saved = receipt(); f.segments[0].scores.push(...saved.scores); saved.scores.reverse(); gate.resolve(ok(saved));
  await expect(hole(scorer)).toHaveValue('2'); await expect(scorer.getByRole('status')).toContainText(/hole 1 saved/i);
  assert.deepEqual(await scorer.evaluate(() => [window.card.isBusy(), window.card.hasDraft(), window.completions.length]), [false, false, 0]);
  await expect(hole(scorer)).toBeFocused(); await expect(save(scorer)).toBeDisabled();
  await reader.getByRole('button', { name: 'Refresh scores' }).click(); await expect(field(reader, partner)).toHaveValue('6');
  await expect(field(reader, blue)).toHaveValue('4'); await expect(field(reader, partner)).not.toBeEditable();
  await forceSubmit(reader); assert.equal(f.writes.length, 1);
});

test('Singles keyboard entry uses just this nine and opponent; a good score never carries across the turn', async t => {
  const otherOpponent = player(alternate, 'Avery Bay', 'silver');
  const f = fixture([segment(back, 10, [players[0], otherOpponent]), segment(front, 1, [players[0], players[2]])]);
  f.submit = () => ok(receipt({ segmentId: back, n: 10, scores: [row(211, blue, 10, 5)] }));
  const page = await open(t, f); await expect(hole(page)).toHaveValue('1');
  await expect(page.locator('[data-cup-matchup]')).toContainText('Casey West'); await field(page, blue).fill('3');
  await hole(page).selectOption('10'); await expect(page.getByRole('heading')).toContainText('Singles');
  await expect(page.locator('[data-cup-matchup]')).toContainText('Avery Bay'); await expect(page.locator('[data-cup-matchup]')).not.toContainText('Casey West');
  await expect(page.getByRole('spinbutton')).toHaveCount(1); await expect(field(page, blue)).toHaveValue('');
  await field(page, blue).fill('5'); await page.keyboard.press('Tab'); await expect(save(page)).toBeFocused(); await page.keyboard.press('Enter');
  await expect(hole(page)).toHaveValue('11', { timeout: 1000 });
  assert.deepEqual(f.writes, [{ who: blue, args: { p_tournament_id: edition, p_match_id: match, p_segment_id: back, p_tee_id: tee, p_hole: 10,
    p_scores: [{ user_id: blue, gross_score: 5 }] } }]);
  await hole(page).selectOption('1'); await expect(field(page, blue)).toHaveValue('3');
});

test('changing to the other assigned partner between view and save does not post under that identity', async t => {
  const f = fixture(), page = await open(t, f); await fillPair(page);
  await page.evaluate(id => { window.actor = id; }, partner); await save(page).click();
  await expect(page.getByRole('status')).toContainText(/sign|player|session/i, { timeout: 1000 });
  await expect(page.getByRole('spinbutton')).toHaveCount(0); assert.deepEqual(f.writes, []);
});

test('malformed write replies never advance or replay: only a scoped read releases that hole', async t => {
  const f = fixture(); f.segments[0].scores.push(row(250, blue, 4, 3), row(251, partner, 4, 4));
  const page = await open(t, f); await fillPair(page);
  for (const corrupt of [r => r.actor_id = partner, r => r.tournament_id = alternate, r => r.match_id = alternate, r => r.tee_id = alternate,
    r => r.segment_id = back, r => r.side = 'silver', r => r.hole_number = 2, r => r.scores.pop(), r => r.scores.push(row(105, white, 1, 5)),
    r => r.scores[1].user_id = blue, r => r.scores[0].id = uuid(250), r => r.scores[1].id = r.scores[0].id, r => r.scores[0].id = '',
    r => r.scores[0].hole_number = 2, r => r.scores[1].gross_score = 4, r => r.scores[0].gross_score = '4', r => r.completion = {},
    r => r.completion = { finalized: false, already_final: true, commentary_eligible: true }]) {
    f.submit = () => { const data = receipt(); corrupt(data); return ok(data); };
    const before = f.writes.length;
    await forceSubmit(page); await expect(page.getByRole('status')).toContainText(/may have saved/i);
    await expect(hole(page)).toHaveValue('1'); await expect(save(page)).toBeDisabled(); await forceSubmit(page);
    await hole(page).selectOption('3'); await hole(page).selectOption('1'); await expect(save(page)).toBeDisabled();
    await refresh(page); await expect(save(page)).toBeEnabled(); await expect(field(page, blue)).toHaveValue('4');
    assert.equal(f.writes.length, before + 1);
  }
  f.submit = () => { f.segments[0].scores.push(row(255, partner, 1, 7), row(256, blue, 1, 3)); throw new Error(`Private transport detail ${match}`); };
  await save(page).click(); await expect(page.getByRole('status')).toContainText(/may have saved/i);
  const count = f.writes.length; f.get = () => ({ error: { message: match } }); await refresh(page);
  await expect(page.getByRole('status')).toContainText(/confirm/i); assert.ok(!(await page.locator('#host').innerText()).includes(match));
  f.get = undefined; await refresh(page); await expect(field(page, blue)).toHaveValue('3'); await expect(field(page, partner)).toHaveValue('7');
  await expect(save(page)).toBeDisabled(); await forceSubmit(page); assert.equal(f.writes.length, count);
  assert.deepEqual(await page.evaluate(() => window.completions), []);
});

test('the verified new final, not a read, replay, doubtful final or failed recap, controls the optional callback', async t => {
  for (const [mode, expectedCalls] of [['new', 1], ['replay', 0], ['disabled', 0], ['not-final', 0], ['foreign-read', 0], ['wrong-score', 0]]) {
    const f = fixture();
    for (let n = 1; n < 9; n++) f.segments[0].scores.push(row(300 + 2 * n, white, n, 4), row(301 + 2 * n, rival, n, 5));
    const page = await open(t, f, { actor: white }); await expect(hole(page)).toHaveValue('9');
    await page.evaluate(() => {
      window.afterSettlement = () => { throw new Error('Standings unavailable'); };
      window.afterComplete = async () => { throw new Error('Optional recap unavailable'); };
    });
    const completion = { finalized: true, already_final: mode === 'replay', commentary_eligible: mode !== 'disabled' };
    f.submit = () => {
      const scores = [row(345, white, 9, 4), row(346, rival, 9, 6)];
      f.segments[0].scores.push(...structuredClone(scores));
      if (mode !== 'not-final') { f.matchStatus = 'final'; Object.assign(f.segments[0], { status: 'final', differential: 0, holes_played: 9 }); }
      if (mode === 'foreign-read') f.get = () => ok({ ...f.read(white), match_id: alternate });
      if (mode === 'wrong-score') f.segments[0].scores.at(-1).id = uuid(349);
      return ok(receipt({ actor: white, n: 9, side: 'silver', scores, completion }));
    };
    await field(page, white).fill('4'); await field(page, rival).fill('6'); await save(page).click();
    await expect.poll(() => page.evaluate(() => window.card.isBusy())).toBe(false);
    await expect(page.getByRole('status')).toContainText(/hole 9 saved/i);
    assert.equal(await page.evaluate(() => window.completions.length), expectedCalls, mode);
    const settled = ['new','replay','disabled'].includes(mode) ? [completion] : [];
    assert.deepEqual(await page.evaluate(() => window.settlements),settled,mode);
    if (mode === 'new') {
      assert.deepEqual(await page.evaluate(() => window.completions[0]), [completion]);
      await expect(page.locator('[data-cup-progress]')).toContainText('Match Halved');
    }
    assert.deepEqual(f.writes[0].args.p_scores, [{ user_id: white, gross_score: 4 }, { user_id: rival, gross_score: 6 }]);
    if (mode !== 'not-final') { await refresh(page); assert.equal(await page.evaluate(() => window.completions.length), expectedCalls); }
    assert.deepEqual(await page.evaluate(() => window.settlements),settled,'GET alone does not publish a save event');
    assert.equal(f.writes.length, 1);
  }
});

test('a late preflight cannot write, and a late final receipt cannot touch a replacement host or request a recap', async t => {
  const f = fixture(), page = await open(t, f); await fillPair(page);
  await page.evaluate(() => { window.clientGate = new Promise(r => { window.releaseClient = r; }); });
  await save(page).click(); assert.equal(await page.evaluate(() => window.card.isBusy()), true);
  await page.evaluate(() => { window.selected = false; window.releaseClient(); });
  await page.waitForFunction(() => !window.card.isBusy()); assert.equal(f.writes.length, 0);
  await page.evaluate(() => { window.selected = true; return window.card.refresh(); }); await expect(save(page)).toBeEnabled();
  const gate = deferred(); f.submit = () => gate.promise; await save(page).click(); await expect.poll(() => f.writes.length).toBe(1);
  await page.evaluate(() => { window.selected = false; document.querySelector('#host').textContent = 'Another member’s matchup'; });
  gate.resolve(ok(receipt({ completion: { finalized: true, already_final: false, commentary_eligible: true } })));
  await page.waitForFunction(() => !window.card.isBusy()); await page.evaluate(() => window.card.dispose());
  await expect(page.locator('#host')).toHaveText('Another member’s matchup'); assert.deepEqual(await page.evaluate(() => window.completions), []);
});

test('a duplicate from a stale teammate cannot overwrite the posted strokes or throw away another hole’s draft', async t => {
  const f = fixture(), page = await open(t, f, { actor: partner });
  await hole(page).selectOption('2'); await field(page, partner).fill('8'); await hole(page).selectOption('1'); await fillPair(page);
  f.segments[0].scores.push(row(601, partner, 1, 5), row(602, blue, 1, 3));
  f.submit = () => ({ error: { code: '23505', message: `Duplicate ${match}` } }); await save(page).click();
  await expect(page.getByRole('status')).toContainText(/already exists.*refresh/i); await forceSubmit(page); await refresh(page);
  await expect(field(page, blue)).toHaveValue('3'); await expect(field(page, partner)).toHaveValue('5');
  await expect(save(page)).toBeDisabled(); await hole(page).selectOption('2'); await expect(field(page, partner)).toHaveValue('8');
  assert.equal(f.writes.length, 1); assert.ok(!(await page.locator('#host').innerText()).includes(match));
});

test('a fast receipt between the two taps cannot submit a second, previously drafted hole', async t => {
  const f = fixture(); f.submit = (_who, a) => ok(receipt({ n: a.p_hole, scores: a.p_scores.map((r, i) => row(700 + 2 * a.p_hole + i, r.user_id, a.p_hole, r.gross_score)) }));
  const page = await open(t, f); await hole(page).selectOption('2'); await fillPair(page); await hole(page).selectOption('1'); await fillPair(page);
  await save(page).scrollIntoViewIfNeeded(); const rect = await save(page).boundingBox();
  const tap = () => page.touchscreen.tap(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await tap(); await page.waitForFunction(() => document.querySelector('[data-cup-hole]').value === '2'); await tap();
  await page.waitForFunction(() => !window.card.isBusy());
  assert.deepEqual(f.writes.map(w => w.args.p_hole), [1]); await expect(field(page, partner)).toHaveValue('6');
});

test('a revoked assignment closes every hole and does not display raw permission details', async t => {
  const f = fixture(), page = await open(t, f); await fillPair(page);
  f.submit = () => ({ error: { code: '42501', message: `Revoked ${blue}` } }); await save(page).click();
  await expect(page.getByRole('spinbutton')).toHaveCount(0, { timeout: 1000 }); await expect(page.getByRole('combobox')).toHaveCount(0);
  await expect(page.getByRole('status')).toContainText(/organizer/i); assert.ok(!(await page.locator('#host').innerText()).includes(blue));
  assert.equal(f.writes.length, 1);
});

test('a detached field cannot change a different rendering of the same hole', async t => {
  const f = fixture(), page = await open(t, f); await field(page, blue).fill('4');
  await field(page, blue).evaluate(input => { window.oldField = input; }); await hole(page).selectOption('2'); await hole(page).selectOption('1');
  await field(page, blue).fill('5');
  await page.evaluate(() => { window.oldField.value = '9'; window.oldField.dispatchEvent(new Event('input')); });
  await refresh(page); await expect(field(page, blue)).toHaveValue('5', { timeout: 1000 }); assert.deepEqual(f.writes, []);
});

test('short phone: names wrap, real touch controls fit, and Save is reachable without horizontal scrolling', async t => {
  const f = fixture(); f.segments[0].players = players.map((p, i) => i === 1 ? { ...p, name: 'Robin Longfamilynamewithnobreaks' } : p);
  const page = await open(t, f, { viewport: { width: 320, height: 480 } }); await fillPair(page);
  for (const [width, height] of [[320, 480], [568, 320]]) {
    await page.setViewportSize({ width, height }); await save(page).scrollIntoViewIfNeeded();
    const metrics = await page.evaluate(() => {
      const box = el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, bottom: r.bottom }; };
      const controls = [...document.querySelectorAll('#host input,#host select,#host button')];
      return { w: innerWidth, h: innerHeight, doc: document.documentElement.scrollWidth, controls: controls.map(box),
        save: box(document.querySelector('#host [type=submit]')) };
    });
    assert.equal(metrics.w, width); assert.equal(metrics.doc, width);
    assert.ok(metrics.controls.every(r => r.h >= 44 && r.w >= 44 && r.x >= 0 && r.x + r.w <= width), 'all controls have at least a 44px touch target and stay within the page');
    assert.ok(metrics.save.y >= 0 && metrics.save.bottom <= height, 'Save is on screen');
    t.diagnostic(`${width}×${height}: scroll width ${metrics.doc}px; smallest control height ${Math.min(...metrics.controls.map(r => r.h))}px`);
    if (process.env.CUP_SIDE_CARD_SCREENSHOTS) await page.screenshot({ path: join(process.env.CUP_SIDE_CARD_SCREENSHOTS, `cup-side-card-${width}x${height}.png`) });
  }
  await expect(page.getByRole('combobox')).toHaveCount(1); assert.deepEqual(f.writes, []);
});
