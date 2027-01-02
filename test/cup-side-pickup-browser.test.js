import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import { openMixedPage } from './fixtures/cup-mixed-page.mjs';
import { pickupField } from './fixtures/cup-side-pickup.mjs';

let chrome;
before(async () => { chrome = await chromium.launch({ channel: 'chrome', args: ['--disable-background-networking'] }); });
after(async () => { await chrome?.close(); });
const phone = async (t, f, s, who, writes) => {
  const page = await openMixedPage(t, chrome, f, who, 'portal.html', writes);
  await page.locator('#memberNav').getByRole('button', { name: 'Play', exact: true }).click();
  await page.locator(`[data-cup-match-id="${s.match_id}"]`).click();
  await expect(page.locator('[data-cup-side-card]')).toBeVisible();
  return page;
};
const select = page => page.locator('[data-cup-hole]');
const field = (page, id) => page.locator(`input[data-cup-player="${id}"]`);
const action = page => page.getByRole('button', { name: 'Pick up remaining holes', exact: true });
const save = page => page.locator('.cup-side-card').getByRole('button', { name: 'Save hole', exact: true });
const refresh = page => page.getByRole('button', { name: 'Refresh scores', exact: true });
const status = page => page.locator('[data-cup-status]');
async function enter(page, n, score) {
  await expect(select(page)).toHaveValue(String(n));
  for (const input of await page.locator('input[data-cup-player]').all()) await input.fill(String(score));
  await save(page).click();
  await expect(status(page)).toContainText(`Hole ${n} saved.`);
}
async function decide(page, accept) {
  const dialog = page.waitForEvent('dialog').then(async prompt => {
    const message = prompt.message();
    if (accept) await prompt.accept(); else await prompt.dismiss();
    return message;
  });
  const [message] = await Promise.all([dialog, action(page).click()]);
  return message;
}

test('Play: two phones can keep scoring, cancel, or confirm a front pickup and play the back for two points', async t => {
  const f = await pickupField(t), writes = [];
  const [front] = await f.plan(f.nine(1), f.nine(10));
  for (let h = 1; h <= 4; h++) await f.play(front, h, 3, 8);
  const blue = await phone(t, f, front, f.blue, writes), white = await phone(t, f, front, f.whitePartner, writes);
  await enter(blue, 5, 3);
  await expect(action(blue)).toHaveCount(0); // Not decided by Blue's entries alone.
  await enter(white, 5, 8);
  await expect(action(white)).toBeVisible();
  await expect(select(white)).toHaveValue('6');
  await expect(field(white, f.white)).toBeEditable();
  const message = await decide(white, false);
  assert.match(message, /Blue wins 5 & 4/);
  assert.match(message, /6–9/);
  assert.match(message, /both sides/i);
  assert.match(message, /stats/i);
  assert.deepEqual(writes.map(w => w.name), ['submit_cup_side_hole', 'submit_cup_side_hole']);
  await expect(field(white, f.whitePartner)).toBeEditable();
  await refresh(blue).click();
  await expect(action(blue)).toBeEnabled();
  await field(blue, f.blue).fill('5');
  await expect(action(blue)).toBeDisabled();
  await field(blue, f.blue).clear();
  await select(blue).selectOption('10');
  await field(blue, f.bluePartner).fill('3');
  await select(blue).selectOption('6');
  await blue.setViewportSize({ width: 320, height: 480 });
  await action(blue).scrollIntoViewIfNeeded();
  if (process.env.CUP_SIDE_CARD_SCREENSHOTS) await blue.screenshot({ path: `${process.env.CUP_SIDE_CARD_SCREENSHOTS}/cup-pickup.png` });
  assert.ok(await action(blue).evaluate(b => {
    const box = b.getBoundingClientRect();
    return document.documentElement.scrollWidth <= innerWidth && box.height >= 44 && box.x >= 0 && box.right <= innerWidth;
  }));
  await decide(blue, true);
  await expect(select(blue)).toHaveValue('10');
  await expect(field(blue, f.bluePartner)).toHaveValue('3');
  await expect(status(blue)).toContainText(/6–9.*picked up/i);
  await refresh(white).click();
  await expect(select(white).locator('option[value="6"]')).toContainText(/picked up/i);
  await expect(action(white)).toHaveCount(0);
  await expect(white.locator('input[data-cup-player]:visible')).toHaveCount(0);
  await select(white).selectOption('10');
  for (let h = 10; h <= 18; h++) {
    await enter(blue, h, 3);
    await enter(white, h, 8);
  }
  await expect(status(white)).toContainText(/Match complete/);
  for (const page of [white, blue]) {
    await page.locator('#memberNav').getByRole('button', { name: 'Cup', exact: true }).click();
    await expect(page.locator('#cupStandingsScore:visible strong')).toHaveText(['2', '0']);
    await expect(page.locator('#cupMatchList')).toContainText('Blue wins 5 & 4');
  }
  const pickups = writes.filter(w => w.name === 'finish_cup_side_nine');
  assert.deepEqual(pickups.map(w => [w.user, w.args.p_segment_id]), [[f.blue, front.id]]);
  assert.deepEqual(await f.rows(`select count(*)::int scores,count(*) filter (where hole_number between 6 and 9)::int skipped,
    (select count(*)::int from match_result_audit where action='finalized') awards,
    (select count(*)::int from official_round_statistics) stats from scores`), [{ scores: 56, skipped: 0, awards: 2, stats: 0 }]);
});

test('a back-only Singles pickup settles on the phone; a stale opponent must refresh, not post hole 18', async t => {
  const f = await pickupField(t), writes = [];
  const [s] = await f.plan(f.nine(10, [0, 1]));
  await f.rows('update commentary_settings set enabled=false where tournament_id=$1', [f.cup]);
  for (let h = 10; h <= 17; h++) await f.play(s, h, h < 16 ? 4 : 5, 4);
  const blue = await phone(t, f, s, f.blue, writes), white = await phone(t, f, s, f.white, writes);
  for (const page of [blue, white]) {
    await expect(select(page)).toHaveValue('18');
    await expect(action(page)).toBeEnabled();
    await expect(page.locator('[data-cup-progress]')).toContainText('White wins 2 & 1');
  }
  const original = await white.evaluateHandle(() => document);
  const message = await decide(white, true);
  assert.match(message, /Hole 18 will lock for both sides/);
  await expect(status(white)).toContainText('Hole 18 picked up. Match complete.');
  await expect(white.locator('#cupScorePreview strong')).toHaveText(['0', '1']); // Without navigating or reloading.
  await expect(action(white)).toHaveCount(0);
  assert.equal(await white.evaluate(d => document === d, original), true);
  await field(blue, f.blue).fill('4');
  await save(blue).click();
  await expect(status(blue)).toContainText(/not accepted.*refresh/i);
  await refresh(blue).click();
  await expect(select(blue).locator('option[value="18"]')).toContainText(/picked up/i);
  await expect(status(blue)).toContainText('This hole was picked up for both sides.');
  await expect(action(blue)).toHaveCount(0);
  await expect(save(blue)).not.toBeVisible();
  await select(blue).selectOption('17');
  await expect(field(blue, f.blue)).toHaveValue('5');
  await expect(field(blue, f.blue)).not.toBeEditable();
  assert.deepEqual(writes.map(w => w.name), ['finish_cup_side_nine', 'submit_cup_side_hole']);
  assert.deepEqual(await f.rows(`select (select count(*)::int from scores) scores,(select count(*)::int from private.cup_side_pickups) picks,
    (select count(*)::int from match_result_audit) awards`), [{ scores: 16, picks: 1, awards: 1 }]);
});

// Supply only the missing Edge transport on this page's offline SDK client.
// The portal must request a recap itself; the real SQL composer persists it.
async function decidingPhone(t, { enabled = true, playOut = false } = {}) {
  const f = await pickupField(t), writes = [];
  const [s] = await f.plan(f.nine(1, [0, 1]));
  await f.rows(`insert into commentary_settings(tournament_id,enabled,tone) values($1,$2,'clean')
    on conflict (tournament_id) do update set enabled=excluded.enabled,tone=excluded.tone`, [f.cup, enabled]);
  for (let h = 1; h <= (playOut ? 8 : 5); h++) await f.play(s, h, 4, 5);
  if (playOut) await f.post(s, 9, 'cardinal', 4);
  const page = await phone(t, f, s, f.white, writes);
  const requests = [];
  await page.exposeFunction('invokeRecap', async (name, { body }) => {
    requests.push({ name, body });
    const [commentary] = await f.as(f.white,
      "select * from public.create_commentary_draft($1,null,'post_match','clean_steady','offline-fixture',$2)", [body.matchId, body.regenerate]);
    return { data: { commentary } };
  });
  await page.evaluate(async () => {
    const module = performance.getEntriesByType('resource').find(r => new URL(r.name).pathname === '/src/supabase.js');
    window.phoneClient = await (await import(module.name)).getSupabase();
    window.phoneClient.functions = { invoke: window.invokeRecap };
    const read = window.testRows;
    window.cupReads = [];
    window.testRows = async (query, one) => {
      const reply = await read(query, one);
      if (query.table === 'matches' && query.options?.count === 'exact') window.cupReads.push(reply.data[0].status);
      return reply;
    };
  });
  return { f, s, page, writes, requests };
}

for (const { label, holdReply, enabled = true, playOut } of [
  { label: 'pickup before commit' }, { label: 'pickup after commit but before the reply', holdReply: true },
  { label: 'pickup with recaps disabled', enabled: false }, { label: 'ordinary final hole before commit', playOut: true },
]) test(`switching to Cup during scoring: ${label} refreshes the original phone and requests only an eligible recap`, async t => {
  const { f, s, page, writes, requests } = await decidingPhone(t, { enabled, playOut });
  const original = await page.evaluateHandle(() => document);
  const write = playOut ? 'submit_cup_side_hole' : 'finish_cup_side_nine';
  const as = f.as, gate = Promise.withResolvers();
  let paused = false, completion, readbacks = 0;
  const pause = () => { paused = true; return gate.promise; };
  f.as = async (actor, sql, args) => {
    if (sql.includes(write) && !holdReply) await pause();
    const rows = await as(actor, sql, args);
    if (sql.includes(write)) {
      completion = rows[0].result.completion;
      if (holdReply) await pause();
    }
    if (sql.includes('get_cup_side_card') && rows[0].result.match_status === 'final') readbacks++;
    return rows;
  };
  const score = page.locator('#cupStandingsScore:visible strong');
  const first = holdReply ? 'final' : 'scheduled';
  try {
    if (playOut) { await field(page, f.white).fill('5'); await save(page).click(); }
    else await decide(page, true);
    await expect.poll(() => paused).toBe(true);
    assert.equal((await f.read(f.blue, s)).match_status, first, 'independent read at the pause');
    await page.locator('#memberNav').getByRole('button', { name: 'Cup', exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.cupReads)).toEqual([first]);
    await expect(score).toHaveText(holdReply ? ['1', '0'] : ['0', '0']);
    assert.deepEqual(requests, []);
  } finally { gate.resolve(); }
  await expect(status(page)).toContainText('Match complete.');
  assert.deepEqual(completion, { finalized: true, already_final: false, commentary_eligible: enabled });
  assert.equal(readbacks, 1);
  await expect.poll(async () => ({ reads: await page.evaluate(() => window.cupReads), points: await score.allTextContents(),
    requests: requests.length })).toEqual({ reads: [first, 'final'], points: ['1', '0'], requests: Number(enabled) });
  await expect(page.locator('#cupMatchList')).toContainText('Blue wins 5 & 4');
  await expect(page.locator('#cupScorePreview strong')).toHaveText(['1', '0']);
  if (enabled) await expect(page.locator('#recentResults .result-commentary')).toContainText('Golfer 1 wins 5 & 4');
  assert.deepEqual(requests, enabled ? [{ name: 'generate-match-commentary',
    body: { matchId: s.match_id, commentaryType: 'post_match', regenerate: false } }] : []);
  assert.deepEqual(await f.rows('select match_id,status from match_commentaries'), enabled ? [{ match_id: s.match_id, status: 'approved' }] : []);
  assert.deepEqual(writes.map(w => [w.name, w.args.p_segment_id]), [[write, s.id]]);
  assert.ok(await page.evaluate(doc => doc === document, original));
});

test('cancelled, hidden or disposed pickups and a changed account cannot submit or request a recap', async t => {
  const { f, s, page, writes, requests } = await decidingPhone(t);
  await decide(page, false);
  const old = await action(page).elementHandle();
  const probe = () => old.evaluate(button => {
    let prompted = false;
    const confirm = window.confirm;
    window.confirm = () => { prompted = true; return false; };
    try { button.click(); return [button.isConnected, prompted]; } finally { window.confirm = confirm; }
  });
  await page.locator('#memberNav').getByRole('button', { name: 'Cup', exact: true }).click();
  assert.deepEqual(await probe(), [true, false]);
  await page.locator('#memberNav').getByRole('button', { name: 'Play', exact: true }).click();
  await page.locator(`[data-cup-match-id="${s.match_id}"]`).click();
  await expect(action(page)).toBeEnabled();
  assert.deepEqual(await probe(), [false, false]);
  await page.evaluate(id => { window.phoneClient.auth.getSession = async () => ({ data: { session: { user: { id } } } }); }, f.blue);
  await decide(page, true);
  await expect(page.locator('[data-cup-list-status]')).toContainText('account or tournament changed');
  assert.deepEqual([writes, requests, await f.rows('select * from private.cup_side_pickups')], [[], [], []]);
});

test('a final pickup with a foreign readback stays unannounced even after a good manual refresh', async t => {
  const { f, s, page, writes, requests } = await decidingPhone(t);
  const as = f.as;
  f.as = async (actor, sql, args) => {
    const rows = await as(actor, sql, args);
    if (sql.includes('get_cup_side_card')) { f.as = as; rows[0].result.tee_id = f.alternate.id; }
    return rows;
  };
  await decide(page, true);
  await expect(status(page)).toContainText('Pickup saved. Refresh scores to check the result.');
  assert.equal((await f.read(f.blue, s)).match_status, 'final');
  await refresh(page).click();
  await expect(page.locator('[data-cup-progress]')).toContainText('Blue wins 5 & 4');
  assert.deepEqual(writes.map(w => w.name), ['finish_cup_side_nine']);
  assert.deepEqual([requests, await page.evaluate(() => window.cupReads)], [[], []]);
});

test('a lost pickup reply blocks replay until a scoped read and preserves the other nine’s draft', async t => {
  const f = await pickupField(t), writes = [];
  const [front] = await f.plan(f.nine(1), f.nine(10));
  for (let h = 1; h <= 5; h++) await f.play(front, h, 3, 6);
  const original = f.as, release = Promise.withResolvers();
  let committed = false;
  f.as = async (who, sql, args) => {
    const rows = await original(who, sql, args);
    if (sql.includes('finish_cup_side_nine')) {
      committed = true;
      await release.promise;
      throw new Error('Synthetic connection loss');
    }
    return rows;
  };
  const page = await phone(t, f, front, f.blue, writes);
  await select(page).selectOption('10');
  await field(page, f.bluePartner).fill('4');
  await select(page).selectOption('6');
  try {
    await decide(page, true);
    await expect.poll(() => committed).toBe(true);
    assert.equal((await f.read(f.white, front)).segments[0].pickup.confirmed, true);
    await expect(action(page)).toBeDisabled();
    await expect(refresh(page)).toBeDisabled();
    await action(page).dispatchEvent('click');
  } finally { release.resolve(); }
  await expect(status(page)).toContainText(/not confirmed.*refresh/i);
  await expect(action(page)).not.toBeVisible();
  await expect(save(page)).not.toBeVisible();
  await refresh(page).click();
  await expect(select(page).locator('option[value="6"]')).toContainText('picked up');
  await select(page).selectOption('10');
  await expect(field(page, f.bluePartner)).toHaveValue('4');
  assert.deepEqual(writes.map(w => w.name), ['finish_cup_side_nine']);
  assert.deepEqual(await f.rows('select confirmed_by,through_hole from private.cup_side_pickups'), [{ confirmed_by: f.blue, through_hole: 5 }]);
});

test('playing past a clinch on a phone still completes every assigned round for Stats', async t => {
  const f = await pickupField(t), writes = [];
  const [s] = await f.plan(f.nine(1));
  for (let h = 1; h <= 8; h++) await f.play(s, h, 4, 5);
  const blue = await phone(t, f, s, f.blue, writes), white = await phone(t, f, s, f.white, writes);
  await expect(action(blue)).toBeEnabled();
  await enter(blue, 9, 4);
  await expect(action(blue)).toHaveCount(0);
  await enter(white, 9, 5);
  await expect(status(white)).toContainText(/Match complete/);
  await expect(white.locator('[data-cup-progress]')).toContainText('9 of 9 holes saved for White. Blue wins 5 & 4.');
  assert.deepEqual(writes.map(w => w.name), ['submit_cup_side_hole', 'submit_cup_side_hole']);
  assert.deepEqual(await f.rows('select holes_played,gross_total from official_round_statistics order by gross_total'),
    [36, 36, 45, 45].map(gross_total => ({ holes_played: 9, gross_total })));
});
