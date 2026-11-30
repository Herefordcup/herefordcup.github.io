import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import { at, course, draft, edition, golfer, native, partner, uuid } from './fixtures/weekend-next.mjs';

const origin = 'http://127.0.0.1';
const root = new URL('../', import.meta.url);
let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome' }); });
after(async () => { await browser?.close(); });

function card(kind = 'texas') {
  const assignment = native(kind, 30, at('12')), match = assignment.matches;
  const squad = match.texas_scramble_squads, segment = match.match_segments[0];
  const links = structuredClone(course), tee = links.tees[0];
  tee.holes = Array.from({ length: 6 }, (_, i) => ({ hole_number: i + 1, par: 4, stroke_index: i + 1 }));
  match.status = segment.status = 'live';
  if (squad) {
    segment.end_hole = squad.texas_scramble_sessions.end_hole = 6;
    squad.texas_scramble_hole_scores = [];
  }
  const post = (hole, gross, driver, who = partner) => {
    const row = { id: uuid(400 + hole), squad_id: squad.id, hole_number: hole, gross_score: gross, tee_shot_player_id: driver, submitted_by: who };
    assert.ok(!squad.texas_scramble_hole_scores.some(r => r.hole_number === hole), 'posted holes are insert-only');
    squad.texas_scramble_hole_scores.push(row);
    return row;
  };
  return { assignment, match, squad, segment, links, tee, post, user: golfer, writes: [], dialogs: [] };
}

// Only the session and database transport are substituted. Home still runs its
// lightweight read, then the real exact-card hydration and native score form.
async function openPortal(t, f) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  page.on('dialog', async d => { f.dialogs.push(d.message()); await (f.decline ? d.dismiss() : d.accept()); });
  await page.clock.install({ time: new Date('2027-03-19T13:00:00Z') });
  const tournament = { id: edition, status: 'open', edition_year: 2027, name: 'Test Cup' };
  const data = { tournament, profile: { id: golfer, display_name: 'Golfer', handicap_index: 0, role: 'player' },
    memberships: [{ status: 'active', role: 'player', team: 'cardinal', tournaments: tournament }], courses: [f.links],
    assignments: [], matches: [], segments: [], rounds: [], holeOutcomes: [], scrambleSquads: [],
    events: [], players: [], rules: [], statistics: [], commentaries: [] };
  const ok = data => ({ data, error: null });
  await page.exposeFunction('testUser', () => f.user);
  await page.exposeFunction('testCompletion', () => ({ finalized: Boolean(f.finalized) }));
  await page.exposeFunction('testRpc', name => {
    if (name === 'get_competition_totals') return ok({ blue: 0, white: 0, event_count: 0, pending_count: 0 });
    assert.equal(name, 'get_captain_draft'); return ok(draft);
  });
  await page.exposeFunction('testRead', async (table, filters, full) => {
    if (table === 'tournament_memberships' || table === 'pair_scramble_matches') return ok([]);
    assert.equal(table, 'match_players'); assert.equal(filters.user_id, golfer); assert.equal(filters['matches.tournament_id'], edition);
    if (full) {
      assert.equal(filters.match_id, f.match.id); assert.equal(filters['matches.rounds.user_id'], golfer);
      await f.beforeRead?.();
      return ok(f.assignment);
    }
    const row = structuredClone(f.assignment), m = row.matches;
    if (m.texas_scramble_squads) m.texas_scramble_squads.texas_scramble_hole_scores = [{ count: f.squad.texas_scramble_hole_scores.length }];
    for (const r of m.rounds) r.scores = [{ count: r.scores.length }];
    for (const s of m.match_segments) s.match_hole_outcomes = [{ count: s.match_hole_outcomes.length }];
    return ok([row]);
  });
  await page.exposeFunction('testSave', async (kind, payload) => {
    f.writes.push({ kind, payload });
    if (f.save) return f.save(kind, payload);
    throw new Error('Opening a scorecard must not submit an entry.');
  });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || route.request().method() !== 'GET' || !/^\/(portal\.html|[\w-]+\.css|src\/[\w-]+\.js|assets\/icon\.svg)$/.test(url.pathname)) return route.abort();
    const js = body => route.fulfill({ contentType: 'text/javascript', body });
    if (url.pathname === '/src/config.js') return js("export const hasSupabaseConfig=()=>true, SUPABASE_URL=location.origin, SUPABASE_PUBLISHABLE_KEY='';");
    if (url.pathname === '/src/supabase.js' && url.search !== '?original') return js(`export * from './supabase.js?original';
      const data = ${JSON.stringify(data)};
      export const getCurrentSession = async () => ({user:{id:await window.testUser()}}), requestTournamentMembership = async () => {},
        loadPlayerData = async () => data, loadOwnTournamentMemberships = async () => data.memberships;
      export const getSupabase = async () => ({rpc:window.testRpc,from(table){ const filters={};return {select(){return this},eq(k,v){filters[k]=v;return this},
        in(){return this},contains(){return this},maybeSingle(){return window.testRead(table,filters,true)},then(a,b){return window.testRead(table,filters,false).then(a,b)}}}});
      export const submitTexasScrambleHole = p => window.testSave('texas', p), submitMatchHoleOutcome = p => window.testSave('outcome', p),
        saveRound = p => window.testSave('round', p), completeMatchIfReady = window.testCompletion;`);
    const contentType = { html: 'text/html', css: 'text/css', js: 'text/javascript', svg: 'image/svg+xml' }[url.pathname.split('.').at(-1)];
    return route.fulfill({ contentType, body: await readFile(new URL(url.pathname.slice(1), root)) });
  });
  await page.goto(`${origin}/portal.html`);
  const action = page.locator('#weekendNext').getByRole('button', { name: 'Open scorecard', exact: true });
  const goHome = async () => { await page.locator('#memberNav [data-member-view="home"]').click(); await expect(action).toBeVisible(); };
  const open = async () => { await action.click(); await expect(page.locator('#scoreView')).toBeVisible(); };
  await open();
  const row = n => page.locator('#teamScorecardRows .team-hole-row').filter({ has: page.locator('.hole-id', { hasText: new RegExp(`^${n}$`) }) });
  const edit = async (n, gross, driver) => { if (gross) await row(n).locator('input').fill(gross); if (driver) await row(n).locator('select').selectOption(driver); };
  return { page, action, open, goHome, row, edit };
}

async function texasValues(row) {
  return row.evaluate(r => [r.querySelector('input').value, r.querySelector('select').value,
    r.querySelector('input').disabled, r.querySelector('select').disabled, r.querySelector('button').disabled]);
}

test('an in-place correction refreshes the locked gross, driver and drive counts without submitting a different draft', async t => {
  const f = card(), saved = f.post(1, 5, golfer);
  const { page, row, edit, goHome, open } = await openPortal(t, f);
  assert.deepEqual(await texasValues(row(1)), ['5', golfer, true, true, true]);
  await edit(2, '6', partner); await goHome();
  Object.assign(saved, { gross_score: 4, tee_shot_player_id: partner }); // Same submission ID and submitter.
  await open();
  assert.deepEqual(await texasValues(row(1)), ['4', partner, true, true, true]);
  assert.deepEqual(await texasValues(row(2)), ['6', partner, false, false, false]);
  await expect(page.locator('#teeShotProgress > div')).toHaveText(['Golfer: 0 of 1 required drives used', 'Partner: 1 of 1 required drives used']);
  await expect(page.locator('#grossTotal')).toHaveText('4');
  assert.deepEqual(f.dialogs, []); assert.deepEqual(f.writes, []);
});

test('a partner posting hole 4 does not discard hole 2; only pressing Save hole submits its original gross and driver', async t => {
  const f = card(); f.post(1, 5, golfer);
  const { page, row, edit, goHome, open } = await openPortal(t, f);
  await edit(2, '6', partner); await goHome();
  const partnerRow = f.post(4, 3, golfer);
  await open();
  assert.deepEqual(f.dialogs, [], 'an independent saved hole is not a reason to discard the card');
  assert.deepEqual(await texasValues(row(4)), ['3', golfer, true, true, true]);
  await expect(row(4)).toContainText('Saved by Partner'); // The submitter is not necessarily the driver.
  assert.deepEqual(await texasValues(row(2)), ['6', partner, false, false, false]);
  await expect(page.locator('#teeShotProgress > div')).toHaveText(['Golfer: 2 of 1 required drives used', 'Partner: 0 of 1 required drives used']);
  assert.deepEqual(f.writes, []);
  f.save = (kind, p) => ({ hole: f.post(p.holeNumber, Number(p.grossScore), p.teeShotPlayerId, f.user) });
  await row(2).getByRole('button', { name: 'Save hole' }).click();
  await expect(row(2).getByRole('button', { name: 'Locked' })).toBeDisabled();
  await expect(row(2)).toContainText('Saved by Golfer');
  assert.deepEqual(f.writes, [{ kind: 'texas', payload: { squadId: f.squad.id, holeNumber: 2, grossScore: '6', teeShotPlayerId: partner } }]);
  assert.deepEqual(f.squad.texas_scramble_hole_scores.map(r => [r.hole_number, r.gross_score, r.tee_shot_player_id, r.submitted_by]),
    [[1, 5, golfer, partner], [4, 3, golfer, partner], [2, 6, partner, golfer]]);
  assert.equal(partnerRow.id, f.squad.texas_scramble_hole_scores[1].id);
  await expect(page.locator('#grossTotal')).toHaveText('14');
});

test('a partner winning the same hole shows the saved entry and explains the conflict while keeping partial edits elsewhere', async t => {
  const f = card(); f.post(1, 5, golfer);
  const { page, row, edit, goHome, open } = await openPortal(t, f);
  await edit(2, '6', partner); await edit(3, '', partner); await edit(5, '7', ''); await goHome();
  f.post(2, 4, golfer);
  await open();
  assert.deepEqual(await texasValues(row(2)), ['4', golfer, true, true, true]);
  await expect(page.locator('#assignmentSummary')).toContainText(/hole 2.*(?:saved|locked).*not submitted/i);
  assert.deepEqual(await texasValues(row(3)), ['', partner, false, false, false]);
  assert.deepEqual(await texasValues(row(5)), ['7', '', false, false, false]);
  assert.deepEqual(f.writes, []); assert.deepEqual(f.dialogs, []);
});

test('opening waits for a pending Save hole and its completion does not erase the next unsaved hole', async t => {
  const f = card(); f.post(1, 5, golfer);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  f.save = async (kind, p) => {
    started.resolve(); await release.promise;
    return { hole: f.post(p.holeNumber, Number(p.grossScore), p.teeShotPlayerId, f.user) };
  };
  const { page, action, open, goHome, row, edit } = await openPortal(t, f);
  await edit(3, '4', golfer); await row(3).getByRole('button', { name: 'Save hole' }).click();
  await started.promise;
  try {
    await edit(2, '6', partner); await goHome(); await action.click();
    await expect(page.locator('#weekendNextDetail')).toContainText(/finish saving/i);
    await expect(page.locator('#homeView')).toBeVisible();
    f.post(4, 3, partner);
  } finally { release.resolve(); }
  await expect(row(3).locator('button')).toHaveText('Locked');
  await open();
  assert.deepEqual(await texasValues(row(2)), ['6', partner, false, false, false]);
  assert.deepEqual(await texasValues(row(3)), ['4', golfer, true, true, true]);
  assert.deepEqual(await texasValues(row(4)), ['3', partner, true, true, true]);
  assert.deepEqual(f.writes, [{ kind: 'texas', payload: { squadId: f.squad.id, holeNumber: 3, grossScore: '4', teeShotPlayerId: golfer } }]);
  assert.deepEqual(f.dialogs, []);
});

test('a changed Texas lineup cannot absorb a draft: cancel keeps the old card, consent opens the new one empty', async t => {
  const f = card(); f.post(1, 5, golfer);
  const { page, action, open, goHome, row, edit } = await openPortal(t, f);
  await edit(2, '6', partner);
  const [captain, priorPartner] = f.squad.texas_scramble_squad_players;
  f.squad.texas_scramble_squad_players = [captain, { ...priorPartner, user_id: uuid(55), profiles: { display_name: 'Replacement' } }];
  f.decline = true; await goHome(); await action.click();
  await expect.poll(() => f.dialogs.length).toBe(1);
  assert.match(f.dialogs[0], /unsaved/i); await expect(page.locator('#homeView')).toBeVisible();
  await page.locator('#memberNav [data-member-view="score"]').click();
  assert.deepEqual(await texasValues(row(2)), ['6', partner, false, false, false]);
  await goHome(); f.decline = false; await open();
  assert.equal(f.dialogs.length, 2);
  await expect(page.locator('#assignmentSummary')).toContainText('Replacement');
  assert.deepEqual(await texasValues(row(2)), ['', '', false, false, false]);
  assert.deepEqual(f.writes, []);
});

test('a mixed card reconciles a corrected personal score and newly live shared winners; Save round sends only the pending gross', async t => {
  const f = card('ordinary'); f.segment.end_hole = 3;
  const round = { id: uuid(70), user_id: golfer, match_id: f.match.id, course_id: f.links.id, tee_id: f.tee.id, scores: [] };
  const saved = { id: uuid(71), round_id: round.id, user_id: golfer, hole_number: 1, gross_score: 5 };
  round.scores.push(saved); f.match.rounds.push(round);
  const back = { ...f.segment, id: uuid(72), segment_number: 2, start_hole: 4, end_hole: 6, status: 'scheduled', entry_mode: 'hole_outcomes', match_hole_outcomes: [] };
  f.match.match_segments.push(back);
  const { page, open, goHome } = await openPortal(t, f);
  const gross = h => page.getByLabel(`Hole ${h} gross score`, { exact: true });
  const winner = h => page.locator('#holeOutcomeRows select').nth(h - 4);
  await gross(2).fill('6'); await winner(4).selectOption('halved'); await winner(5).selectOption('cardinal'); await goHome();
  saved.gross_score = 4; back.status = 'live';
  back.match_hole_outcomes.push({ id: uuid(74), segment_id: back.id, hole_number: 4, winner: 'silver', submitted_by: partner });
  await open();
  assert.deepEqual(f.dialogs, [], 'playing the first shared hole did not change the assignment');
  await expect(gross(1)).toHaveValue('4'); await expect(gross(1)).toHaveJSProperty('readOnly', true);
  await expect(gross(2)).toHaveValue('6'); await expect(gross(2)).toBeEditable();
  await expect(page.locator('#grossTotal')).toHaveText('10');
  await expect(winner(4)).toHaveValue('silver'); await expect(winner(4)).toBeDisabled();
  await expect(page.locator('#holeOutcomeRows .outcome-hole-row').first()).toContainText('Saved by Partner');
  await expect(page.locator('#assignmentSummary')).toContainText(/hole 4.*not submitted/i);
  await expect(winner(5)).toHaveValue('cardinal'); await expect(winner(5)).toBeEnabled();
  assert.deepEqual(f.writes, []);
  f.save = (kind, p) => {
    assert.equal(kind, 'round'); assert.deepEqual([p.userId, p.matchId, p.existingRound.id], [golfer, f.match.id, round.id]);
    assert.deepEqual(p.scores, [{ hole_number: 2, gross_score: 6 }]);
    round.scores.push({ ...p.scores[0], id: uuid(75), round_id: round.id, user_id: golfer }); return round;
  };
  await page.getByRole('button', { name: 'Save round' }).click();
  await expect(gross(2)).toHaveJSProperty('readOnly', true); await expect(winner(5)).toHaveValue('cardinal');
  assert.equal(f.writes.length, 1);
});

test('an unstarted personal round keeps its tee, sibling outcome choice and next gross through a pending save', async t => {
  const f = card('ordinary');
  const back = { ...f.segment, id: uuid(83), segment_number: 2, start_hole: 4, end_hole: 6, entry_mode: 'hole_outcomes', match_hole_outcomes: [] };
  f.match.match_segments.push(back);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  f.save = async (kind, p) => {
    if (kind === 'outcome') {
      const saved = { id: uuid(84), segment_id: back.id, hole_number: 4, winner: p.winner, submitted_by: golfer };
      back.match_hole_outcomes.push(saved); return { outcome: saved };
    }
    assert.equal(kind, 'round'); assert.deepEqual(p.scores, [{ hole_number: 1, gross_score: 3 }]);
    started.resolve(); await release.promise;
    const round = { id: uuid(85), user_id: golfer, match_id: f.match.id, course_id: f.links.id, tee_id: f.tee.id,
      scores: [{ id: uuid(86), hole_number: 1, gross_score: 3, round_id: uuid(85), user_id: golfer }] };
    f.match.rounds.push(round); return round;
  };
  const { page, open, goHome, action } = await openPortal(t, f);
  const gross = h => page.getByLabel(`Hole ${h} gross score`, { exact: true });
  const winner = h => page.locator('#holeOutcomeRows .outcome-hole-row').nth(h - 4);
  await page.locator('#teeSelect').selectOption(f.tee.id); await gross(1).fill('3'); await winner(5).locator('select').selectOption('halved');
  await goHome(); await open(); await expect(page.locator('#teeSelect')).toHaveValue(f.tee.id); assert.deepEqual(f.writes, []);
  await winner(4).locator('select').selectOption('silver'); await winner(4).getByRole('button', { name: 'Save hole' }).click();
  await expect(winner(4).locator('select')).toBeDisabled(); await expect(winner(5).locator('select')).toHaveValue('halved');
  await page.locator('#saveRound').click(); await started.promise;
  try {
    await gross(2).fill('7'); await goHome(); await action.click(); await expect(page.locator('#weekendNextDetail')).toContainText(/finish saving/i);
  } finally { release.resolve(); }
  await expect(gross(1)).toHaveJSProperty('readOnly', true); await open();
  await expect(gross(2)).toHaveValue('7'); await expect(page.locator('#grossTotal')).toHaveText('10');
  await expect(winner(5).locator('select')).toHaveValue('halved'); await expect(page.locator('#saveRound')).toBeEnabled();
  assert.deepEqual(f.dialogs, []); assert.deepEqual(f.writes.map(w => w.kind), ['outcome', 'round']);
});

test('a closing mixed card leaves a never-submitted winner visible but locked, not mistaken for a shared score', async t => {
  const f = card('ordinary');
  const back = { ...f.segment, id: uuid(87), segment_number: 2, start_hole: 4, end_hole: 6, entry_mode: 'hole_outcomes', match_hole_outcomes: [] };
  f.match.match_segments.push(back);
  f.finalized = true; // Another tab closed the back early; this score finishes the match.
  f.save = (kind, p) => ({ id: uuid(88), user_id: golfer, match_id: f.match.id, course_id: f.links.id, tee_id: f.tee.id, scores: p.scores });
  const { page } = await openPortal(t, f);
  await page.locator('#teeSelect').selectOption(f.tee.id);
  const winner = page.locator('#holeOutcomeRows select').last(); await winner.selectOption('halved');
  await page.getByLabel('Hole 1 gross score', { exact: true }).fill('3'); await page.getByLabel('Hole 2 gross score', { exact: true }).fill('4');
  await page.locator('#saveRound').click(); await expect(page.locator('#saveMessage')).toContainText('Match complete.');
  await expect(winner).toHaveValue('halved'); await expect(winner).toBeDisabled();
  await expect(page.locator('#holeOutcomeRows button').last()).toHaveText('Segment complete');
  assert.deepEqual(f.writes.map(w => w.kind), ['round']);
});

for (const change of ['session identity', 'edition']) test(`a different ${change} during the exact-card read leaves the original draft alone`, async t => {
  const f = card(); f.post(1, 5, golfer);
  const { page, action, goHome, row, edit } = await openPortal(t, f);
  await edit(2, '6', partner); await goHome();
  f.beforeRead = () => { if (change === 'edition') f.match.tournament_id = uuid(99); else f.user = partner; };
  await action.click(); await expect(page.locator('#weekendNext')).toContainText('could not be verified');
  await expect(page.locator('#homeView')).toBeVisible();
  f.user = golfer; f.match.tournament_id = edition;
  await page.locator('#memberNav [data-member-view="score"]').click();
  assert.deepEqual(await texasValues(row(2)), ['6', partner, false, false, false]);
  assert.deepEqual(f.dialogs, []); assert.deepEqual(f.writes, []);
});
