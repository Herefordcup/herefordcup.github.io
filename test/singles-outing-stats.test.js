import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, expect } from '@playwright/test';
import * as stats from '../src/stats.js';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';
import { openMixedPage } from './fixtures/cup-mixed-page.mjs';
import { pickupField } from './fixtures/cup-side-pickup.mjs';

// One Sunday, deliberately different halves and a clinch before the ninth hole.
function rotation({ anchors = ['a', 'b'], fixedSide = 'cardinal', times = ['07:30', '07:30'] } = {}) {
  const tournament = { id: 'cup', slug: 'hereford-cup-2027', edition_year: 2027 };
  const movers = ['a', 'b', 'c', 'd'].filter(id => !anchors.includes(id));
  const matches = [], segments = [], statistics = [];
  for (const [i, time] of times.entries()) {
    const match_id = `card-${i}`, slot = i % 2;
    const anchor = anchors[slot], first = movers[slot], last = movers[1 - slot];
    matches.push({ id: match_id, tournament_id: 'cup', course_id: 'course', cup_tee_id: 'tee',
      starts_at: `2027-03-21T${time}-04:00`, session: 'Sunday', status: 'final', format: 'singles' });
    for (const [start_hole, user_id] of [[1, first], [10, last]]) {
      segments.push({ id: `${match_id}-${start_hole}`, match_id, start_hole, end_hole: start_hole + 8,
        status: 'final', format: 'singles', entry_mode: 'individual_scores', holes_played: 5,
        match_segment_players: [{ user_id: anchor, side: fixedSide }, { user_id, side: fixedSide === 'cardinal' ? 'silver' : 'cardinal' }] });
    }
    for (const [user_id, holes_played, gross_total, par_total] of [
      [anchor, 18, 90, 70], [first, 9, slot ? 48 : 40, 34], [last, 9, slot ? 38 : 44, 36],
    ]) {
      statistics.push({ round_id: `${match_id}-${user_id}`, tournament_id: 'cup', match_id, user_id,
        holes_played, gross_total, par_total, to_par: gross_total - par_total });
    }
  }
  return { tournament, matches, segments, statistics };
}

test('equal and staggered Singles combine the right gross and par for all six splits and either anchor side', () => {
  for (const pair of ['ab', 'ac', 'ad', 'bc', 'bd', 'cd']) for (const side of ['cardinal', 'silver']) {
    const data = rotation({ anchors: [...pair], fixedSide: side });
    data.segments.reverse();
    data.statistics.reverse();
    const before = structuredClone(data), outings = stats.statisticsByOuting(data);
    assert.deepEqual(data, before, 'never rewrite the individual ledger or lineup');
    assert.deepEqual(stats.summarizeLeagueStats(outings), { rounds: 4, players: 4, holes: 72, averageToPar: 17.5, bestToPar: 8 });
    const [x, y] = [...'abcd'].filter(id => !pair.includes(id));
    for (const [id, gross, toPar] of [[pair[0], 90, 20], [pair[1], 90, 20], [x, 78, 8], [y, 92, 22]]) {
      assert.deepEqual(stats.summarizePlayerStats(outings, id), {
        rounds: 1, holes: 18, averageGross: gross, averageToPar: toPar, bestToPar: toPar,
      });
      assert.equal(outings.find(row => row.user_id === id).par_total, 70);
    }
    assert.deepEqual(outings.find(r => r.user_id === x).round_ids, [`card-0-${x}`, `card-1-${x}`]);
    assert.deepEqual(stats.statisticsByOuting({ ...data, statistics: outings }), outings, 'a refreshed projection cannot merge twice');
    data.matches[1].starts_at = '2027-03-21T11:40Z';
    data.matches[1].session = 'Another label';
    assert.deepEqual(stats.statisticsByOuting(data), outings, 'staggering and renaming do not change the outing');
  }
});

test('same-day Singles rotations pair their own halves exactly once regardless of card order', () => {
  const data = rotation({ times: ['07:30', '07:40', '15:30', '15:40'] });
  for (const row of data.statistics) {
    row.gross_total = 5 * row.holes_played;
    row.to_par = row.gross_total - row.par_total;
  }
  const [am1, am2, pm1, pm2] = data.matches;
  for (const matches of [data.matches, [pm2, am1, pm1, am2]]) {
    const outings = stats.statisticsByOuting({ ...data, matches });
    for (const id of ['c', 'd']) assert.deepEqual(stats.summarizePlayerStats(outings, id), {
      rounds: 2, holes: 36, averageGross: 90, averageToPar: 20, bestToPar: 20,
    });
    assert.deepEqual(outings.filter(r => r.round_ids).map(r => r.round_ids).sort(), [
      ['card-0-c', 'card-1-c'], ['card-1-d', 'card-0-d'],
      ['card-2-c', 'card-3-c'], ['card-3-d', 'card-2-d'],
    ]);
    assert.deepEqual(outings.flatMap(r => r.round_ids ?? r.round_id).sort(), data.statistics.map(r => r.round_id).sort());
  }
});

test('two separate rotations cannot both claim the same source round', () => {
  const data = rotation({ times: ['07:30', '07:40', '15:30', '15:40'] });
  data.statistics.find(r => r.round_id === 'card-2-c').round_id = 'card-0-c';
  assert.deepEqual(stats.statisticsByOuting(data), data.statistics);
});

test('asymmetric ambiguity blocks the disputed cards but not a later rotation', () => {
  // Both 07:30 and 08:20 have only one option; 07:40 has two, including the 40-minute limit.
  const data = rotation({ times: ['07:30', '07:40', '08:20', '15:40', '15:30'] });
  const outings = stats.statisticsByOuting(data);
  assert.deepEqual(outings.filter(r => r.round_ids).map(r => r.round_ids).sort(), [
    ['card-3-d', 'card-4-d'], ['card-4-c', 'card-3-c'],
  ]);
  assert.deepEqual(outings.filter(r => r.holes_played === 9), data.statistics.filter(r =>
    r.holes_played === 9 && ['card-0', 'card-1', 'card-2'].includes(r.match_id)));
});

test('orphan halves just outside the window stay individual without blocking a pair', () => {
  const data = rotation({ times: ['07:30', '07:40', '08:20:00.001'] });
  data.matches.reverse();
  const outings = stats.statisticsByOuting(data);
  assert.deepEqual(outings.filter(r => r.holes_played === 9),
    data.statistics.filter(r => r.match_id === 'card-2' && r.holes_played === 9));
  assert.deepEqual(outings.filter(r => r.round_ids).map(r => r.round_ids).sort(), [
    ['card-0-c', 'card-1-c'], ['card-1-d', 'card-0-d'],
  ]);
});

test('only nearby tee slots on the same Eastern date can be one Singles outing', () => {
  for (const [first, second, count] of [
    ['2027-03-21T07:30:00-04:00', '2027-03-21T12:10Z', 4], // Entire published 07:30–08:10 window.
    ['2027-03-21T11:30Z', '2027-03-21T12:09:59.999Z', 4],
    ['2027-03-21T11:30Z', '2027-03-21T12:10:00.001Z', 6],
    ['2027-03-21T23:50Z', '2027-03-22T00:05Z', 4], // Crossing midnight UTC is fine.
    ['2027-03-21T03:55Z', '2027-03-21T04:05Z', 6], // Crossing midnight ET is not.
    ['2027-03-21T11:30Z', '2027-03-21T19:30Z', 6], // A different visit even with matching labels.
    ['2027-03-21T11:30Z', '2027-03-21T12:11Z', 6],
    [null, null, 6], ['unknown', 'unknown', 6], ['2027-03-21T07:30', '2027-03-21T07:30', 6],
  ]) {
    const data = rotation();
    data.matches[0].starts_at = first;
    data.matches[1].starts_at = second;
    assert.equal(stats.statisticsByOuting(data).length, count, `${first} and ${second}`);
  }
});

function pickedRotation(indexes, options) {
  const data = rotation(options);
  for (const i of indexes) {
    const s = data.segments[i];
    s.cup_pickup_confirmed = true;
    s.differential = 5;
    data.statistics = data.statistics.filter(r => r.match_id !== s.match_id || !s.match_segment_players.some(p => p.user_id === r.user_id));
  }
  return data;
}

test('a pickup on either nine combines only a switcher’s two complete sources, including across two pickups', () => {
  for (const fixedSide of ['cardinal', 'silver']) {
    for (const [picked, mover, gross, ids] of [
      [[0], 'd', 92, ['card-1-d', 'card-0-d']], [[1], 'c', 78, ['card-0-c', 'card-1-c']],
      [[0, 3], 'd', 92, ['card-1-d', 'card-0-d']], [[1, 2], 'c', 78, ['card-0-c', 'card-1-c']],
    ]) {
      const data = pickedRotation(picked, { fixedSide });
      data.matches.reverse();
      const outings = stats.statisticsByOuting(data);
      assert.deepEqual(outings.filter(r => r.round_ids), [{ user_id: mover, round_ids: ids, tournament_id: 'cup',
        holes_played: 18, gross_total: gross, par_total: 70, to_par: gross - 70 }]);
      assert.deepEqual(outings.filter(r => !r.round_ids), data.statistics.filter(r => r.user_id !== mover));
      assert.deepEqual(stats.statisticsByOuting({ ...data, statistics: outings }), outings);
    }
  }
});

test('missing records, a clinch without confirmation or ambiguous pickup cards never justify a join', () => {
  for (const [reason, change] of [
    ['no marker', d => { delete d.segments[0].cup_pickup_confirmed; }],
    ['not confirmed', d => { d.segments[0].cup_pickup_confirmed = false; }],
    ['wrong nine', d => { d.segments[0].cup_pickup_confirmed = false; d.segments[1].cup_pickup_confirmed = true; }],
    ['extra partial round', d => d.statistics.push(rotation().statistics[0])],
    ['missing unrelated row', d => d.statistics.pop()],
    ['wrong length', d => { d.statistics[0].holes_played = 8; }],
    ['same source twice', d => { d.statistics[0].round_id = d.statistics[2].round_id; }],
    ['unrelated bad total', d => { d.statistics[1].to_par++; }],
  ]) {
    const data = pickedRotation([0]);
    change(data);
    assert.deepEqual(stats.statisticsByOuting(data), data.statistics, reason);
  }
  for (const data of [pickedRotation([0, 2]), pickedRotation([0], { times: ['07:30', '07:40', '07:50'] })]) {
    assert.deepEqual(stats.statisticsByOuting(data), data.statistics);
  }
});

test('a missing or conflicting source round never produces a synthetic 18', () => {
  for (const [label, change] of [
    ['a missing half', rows => rows.pop()],
    ['incomplete scores', rows => { rows[1].holes_played = 8; }],
    ['duplicate result', rows => rows.push({ ...rows[1] })],
    ['wrong scorer', rows => { rows[5].user_id = 'other'; }],
    ['wrong tournament', rows => { rows[5].tournament_id = 'other'; }],
    ['same source twice', rows => { rows[5].round_id = rows[1].round_id; }],
    ['no source id', rows => { delete rows[5].round_id; }],
    ['missing gross', rows => { rows[1].gross_total = null; }],
    ['missing par', rows => { delete rows[5].par_total; }],
    ['inconsistent result', rows => { rows[5].to_par++; }],
  ]) {
    const data = rotation();
    change(data.statistics);
    assert.deepEqual(stats.statisticsByOuting(data), data.statistics, label);
  }
});

test('only two finalized bound Singles cards with a unique reciprocal rotation qualify', () => {
  for (const [label, change] of [
    ['historical edition', d => { d.tournament.edition_year = 2026; }],
    ['other 2027 event', d => { d.tournament.slug = 'other'; }],
    ['foreign match', d => { d.matches[1].tournament_id = 'other'; }],
    ['other course', d => { d.matches[1].course_id = 'other'; }],
    ['other tee', d => { d.matches[1].cup_tee_id = 'other'; }],
    ['legacy cards', d => d.matches.forEach(m => { m.cup_tee_id = null; })],
    ['unfinished match', d => { d.matches[1].status = 'live'; }],
    ['unfinished nine', d => { d.segments[3].status = 'live'; }],
    ['outcomes only', d => { d.segments[3].entry_mode = 'hole_outcomes'; }],
    ['different format', d => { d.segments[3].format = 'fourball'; }],
    ['overlapping ranges', d => { d.segments[1].start_hole = 9; }],
    ['incomplete lineup', d => d.segments[2].match_segment_players.pop()],
    ['side changed', d => d.segments[3].match_segment_players.forEach(p => { p.side = p.side === 'silver' ? 'cardinal' : 'silver'; })],
    ['same opponent both times', d => {
      for (const nine of d.segments.slice(2)) nine.match_segment_players[0].user_id = 'a';
      d.statistics[3].user_id = 'a';
    }],
    ['one mover but no reciprocal swap', d => {
      d.segments[2].match_segment_players[1].user_id = 'e';
      d.statistics[4].user_id = 'e';
    }],
    ['opponents do not swap', d => {
      const [, , front, back] = d.segments;
      [front.match_segment_players, back.match_segment_players] = [back.match_segment_players, front.match_segment_players];
    }],
    ['multiple possible partners', d => {
      d.matches.push({ ...d.matches[1], id: 'third' });
      d.segments.push(...d.segments.slice(2).map(s => ({ ...s, id: `third-${s.id}`, match_id: 'third' })));
      d.statistics.push(...d.statistics.slice(3).map(r => ({ ...r, round_id: `third-${r.user_id}`, match_id: 'third' })));
    }],
    ['repeated segment identity', d => { d.segments[1].id = d.segments[0].id; }],
  ]) {
    const data = rotation();
    change(data);
    assert.equal(stats.statisticsByOuting(data).length, data.statistics.length, label);
  }
});

test('separate nine-hole visits stay separate even for the same player, day, course and tee', () => {
  const data = rotation();
  // First card plays just the front, second just the back. No returning 18-hole opponent.
  data.segments = [data.segments[0], data.segments[3]];
  data.statistics = data.segments.flatMap(s => s.match_segment_players.map(({ user_id }) => ({
    match_id: s.match_id, tournament_id: 'cup', user_id, round_id: `${s.id}-${user_id}`,
    holes_played: 9, gross_total: 45, par_total: 35, to_par: 10,
  })));
  const outings = stats.statisticsByOuting(data);
  assert.deepEqual(outings, data.statistics);
  assert.equal(stats.summarizePlayerStats(outings, 'c').rounds, 2);
});

// Use the real tee geometry: No. 2 is par 72; No. 10 is par 70 (35 + 35).
async function weekend(t, { whiteAnchors = false, secondSlot = '2027-03-21T11:40Z' } = {}) {
  const f = await createMixedEntryFixture();
  t.after(() => f.db.close());
  const { tournament: cup, players, admin, as } = f;
  const rows = async (sql, args = []) => (await f.db.query(sql, args)).rows;
  await rows(`update tournaments set slug='hereford-cup-2027',edition_year=2027,status='live',
    starts_on='2027-03-18',ends_on='2027-03-21' where id=$1`, [cup]);
  for (const [i, player] of players.entries()) {
    const name = `Test golfer ${i + 1}`;
    await rows('update profiles set display_name=$2,handicap_index=0 where id=$1', [player.user_id, name]);
  }
  const card = async (course, session, starts_at, groups) => {
    const [tee] = await rows(`select t.id,t.course_id from tees t join courses c on c.id=t.course_id
      where c.name=$1 and t.name='White' and t.rating_category='M'`, [`Pinehurst No. ${course}`]);
    const plan = groups.map((group, i) => ({
      segment_number: i + 1, start_hole: i ? 10 : 1, end_hole: i ? 18 : 9,
      format: group.length === 2 ? 'singles' : 'fourball', entry_mode: 'individual_scores',
      scoring_mode: 'net', handicap_allowance: group.length === 2 ? 100 : 90, point_value: 1,
      players: group.map((index, j) => ({ ...players[index], playing_order: j + 1 })),
    }));
    const [{ id }] = await as(admin, 'select public.save_cup_side_match_plan($1,$2,$3) id', [
      JSON.stringify({ tournament_id: cup, course_id: tee.course_id, name: session, session, starts_at }), JSON.stringify(plan), tee.id,
    ]);
    const segments = await rows('select id from match_segments where match_id=$1 order by start_hole', [id]);
    for (const [i, nine] of plan.entries()) {
      for (let hole = nine.start_hole; hole <= nine.end_hole; hole++) {
        for (const side of ['cardinal', 'silver']) {
          const scores = nine.players.filter(p => p.side === side).map(p => ({ user_id: p.user_id, gross_score: 5 }));
          const [{ receipt }] = await as(scores[0].user_id, 'select public.submit_cup_side_hole($1,$2,$3,$4,$5,$6) receipt',
            [cup, id, segments[i].id, tee.id, hole, JSON.stringify(scores)]);
          assert.equal(receipt.completion.finalized, hole === 18 && side === 'silver');
        }
      }
    }
    return id;
  };
  await card(2, 'No. 2 Best Ball', '2027-03-20T14:12Z', [[0, 1, 2, 3], [0, 1, 2, 3]]);
  await card(10, 'No. 10 Singles 1', '2027-03-21T11:30Z', [[0, 1], whiteAnchors ? [2, 1] : [0, 3]]);
  const second = await card(10, 'No. 10 Singles 2', secondSlot, [[2, 3], whiteAnchors ? [0, 3] : [2, 1]]);
  const raw = () => as(f.white, 'select * from official_round_statistics where tournament_id=$1 order by round_id', [cup]);
  return { ...f, cup, rows, second, raw };
}

async function displayed(page, playerLabel = 'Test golfer') {
  const values = async id => (await page.locator(`#${id} .stat-item strong`).allTextContents()).map(Number);
  await expect(page.locator('#homeView')).toBeVisible();
  const rounds = Number(await page.locator('#homeRounds').textContent()), home = await values('homePlayerStats');
  await page.locator('#memberNav [data-member-view="stats"]').click();
  await expect(page.locator('#statsView')).toBeVisible();
  const mine = await values('playerStats'), league = await values('leagueStats');
  await page.locator('#memberNav [data-member-view="more"]').click();
  await expect(page.locator('#playersList')).toBeVisible();
  const golfers = page.locator('#playersList article').filter({ hasText: playerLabel });
  const directory = (await golfers.locator('.player-directory-metrics span:last-child strong').allTextContents()).map(Number);
  return { rounds, home, mine, league, directory };
}

test('a confirmed Singles pickup leaves the other switcher one 18-hole outing on Home, Stats and Players', async t => {
  const f = await pickupField(t);
  // A plays C then D, B plays D then C. Only A and C pick up on the front.
  const [ac, ad] = await f.plan(f.nine(1, [0, 1]), f.nine(10, [0, 3]));
  const [bd, bc] = await f.plan(f.nine(1, [2, 3]), f.nine(10, [2, 1]));
  for (let h = 1; h <= 5; h++) await f.play(ac, h, 3, 4);
  const { pickup } = (await f.read(f.blue, ac)).segments[0];
  assert.deepEqual([pickup.differential, pickup.holes_played], [5, 5]);
  assert.equal((await f.pickup(f.blue, ac, pickup.revision)).completion.finalized, false);
  for (const nine of [ad, bd, bc]) {
    for (let h = nine.start_hole; h <= nine.end_hole; h++) await f.play(nine, h, 4, 4);
  }

  const official = () => f.as(f.whitePartner, 'select * from official_round_statistics where tournament_id=$1 order by round_id', [f.cup]);
  const before = await official();
  assert.deepEqual(before.filter(r => r.match_id === ac.match_id).map(r => [r.user_id, r.holes_played, r.gross_total]),
    [[f.whitePartner, 9, 36]], 'neither incomplete round qualifies');
  assert.deepEqual(before.filter(r => r.match_id === bd.match_id).map(r => [r.user_id, r.holes_played, r.gross_total]).sort(),
    [[f.bluePartner, 18, 72], [f.white, 9, 36], [f.whitePartner, 9, 36]].sort());
  const browser = await chromium.launch({ channel: 'chrome', args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const writes = [], page = await openMixedPage(t, browser, f, f.whitePartner, 'portal.html', writes);
  assert.deepEqual(await displayed(page, 'Golfer'), {
    rounds: 1, home: [1, 18, 0], mine: [1, 18, 72, 0], league: [3, 3, 45, 0], directory: [0, 1, 1, 1],
  });
  assert.deepEqual(writes, []);
  assert.deepEqual(await official(), before);
  assert.deepEqual(await f.rows('select count(*)::int scores, (select count(*)::int from match_result_audit) awards from scores'),
    [{ scores: 64, awards: 4 }]);
});

test('staggered Singles cards count once on Home, Stats and Players for both the switcher and anchor', async t => {
  const f = await weekend(t);
  const official = await f.raw();
  assert.equal(official.length, 10, 'keep the ten match-specific records');
  assert.deepEqual(official.filter(r => r.user_id === f.white).map(r => r.holes_played).sort((a, b) => a - b), [9, 9, 18]);
  const browser = await chromium.launch({ channel: 'chrome', args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const writes = [];
  for (const actor of [f.white, f.blue]) {
    const page = await openMixedPage(t, browser, f, actor, 'portal.html', writes);
    assert.deepEqual(await displayed(page), {
      rounds: 2, home: [2, 36, 18], mine: [2, 36, 90, 18], league: [8, 4, 144, 19], directory: [2, 2, 2, 2],
    });
  }
  assert.deepEqual(writes, []);
  assert.deepEqual(await f.raw(), official);
});

test('equal-time White anchors: correcting the switched Blue back nine refreshes stats but keeps each native award', async t => {
  const f = await weekend(t, { whiteAnchors: true, secondSlot: '2027-03-21T11:30Z' });
  const browser = await chromium.launch({ channel: 'chrome', args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const writes = [], page = await openMixedPage(t, browser, f, f.blue, 'portal.html', writes);
  assert.deepEqual((await displayed(page)).mine, [2, 36, 90, 18]);
  const before = await f.raw();
  const nine = before.find(r => r.match_id === f.second && r.user_id === f.blue);
  assert.deepEqual([nine.holes_played, nine.gross_total, nine.par_total], [9, 45, 35]);
  const [{ id }] = await f.rows('select id from scores where round_id=$1 and hole_number=18', [nine.round_id]);
  const correction = actor => f.as(actor, "select public.correct_hole_score($1,18,'Verified the back nine',2,false,$2)", [nine.round_id, id]);
  await assert.rejects(correction(f.blue), /administrator/i);
  await correction(f.admin);
  assert.deepEqual(await f.raw(), before.map(r => r === nine ? { ...r, gross_total: 42, to_par: 7 } : r));
  assert.deepEqual(await f.rows('select score_id,round_id,old_gross_score,new_gross_score,corrected_by from score_correction_audit'),
    [{ score_id: id, round_id: nine.round_id, old_gross_score: 5, new_gross_score: 2, corrected_by: f.admin }]);

  await page.reload();
  assert.deepEqual(await displayed(page), {
    rounds: 2, home: [2, 36, 17], mine: [2, 36, 88.5, 17], league: [8, 4, 144, 18.6], directory: [2, 2, 2, 2],
  });
  assert.deepEqual(writes, []);
  await page.close();
  const segments = await f.rows('select id,match_id,start_hole from match_segments order by id');
  assert.equal(segments.length, 6);
  const [{ edition }] = await f.as(f.admin, 'select to_jsonb(public.complete_tournament_archive($1)) edition', [f.cup]);
  assert.deepEqual([edition.cardinal_total, edition.silver_total], [3.5, 2.5]);
  const archived = await f.rows(`select source_segment_id,source_match_id,cardinal_points::float8 blue,silver_points::float8 white
    from legacy_results where edition_id=$1 order by source_segment_id`, [edition.id]);
  assert.deepEqual(archived.map(r => Object.values(r)), segments.map(s => [s.id, s.match_id,
    ...(s.match_id === f.second && s.start_hole === 10 ? [1, 0] : [0.5, 0.5])]));
});
