import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome' }); });
after(async () => { await browser?.close(); });

// Exercise the shipped DOM and stylesheet cascade, without starting the portal
// controller, fetching remote fonts or using an account. No fixture outside this repo.
async function openCup(t, width = 390) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, javaScriptEnabled: false, serviceWorkers: 'block' });
  t.after(() => page.close());
  await page.context().setOffline(true);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://127.0.0.1' || !/^\/(portal\.html|[\w-]+\.css|assets\/icon\.svg)$/.test(url.pathname)) return route.abort();
    return route.fulfill({ path: fileURLToPath(new URL(`..${url.pathname}`, import.meta.url)) });
  });
  await page.goto('http://127.0.0.1/portal.html');
  await page.evaluate(() => {
    for (const id of ['authView', 'homeView']) document.getElementById(id).hidden = true;
    for (const id of ['dashboardView', 'cupView']) document.getElementById(id).hidden = false;
  });
  return page;
}

test('Cup puts the empty roster immediately after standings and keeps captain tools hidden and lazy', async t => {
  const page = await openCup(t);
  const card = page.locator('#cupView #cupStandings + section#cupTeamRosters');
  assert.equal(await card.count(), 1, 'expected a separate Team Rosters card immediately after Cup score');
  assert.equal(await page.locator('#cupTeamRosters').count(), 1);
  assert.deepEqual(await card.locator('h2, h3').allTextContents(), ['Team Rosters', 'Team Blue', 'Team White']);
  for (const [side, team] of [['cardinal', 'Team Blue'], ['silver', 'Team White']]) {
    const section = card.locator(`section[data-roster-side="${side}"]`);
    assert.equal(await section.locator('h3').textContent(), team);
    assert.equal(await section.locator('[data-roster-count]').textContent(), '');
    assert.equal(await section.locator('ul').textContent(), '');
  }
  assert.deepEqual(await page.locator('#cupStandingsScore > *').allTextContents(), ['Blue', '—', '—', 'White', '—']);
  assert.equal(await card.locator('[data-roster-status][role="status"]').textContent(), '');
  assert.equal(await card.locator('button[data-roster-retry][type="button"]').count(), 1);
  assert.equal(await card.locator('input, select, fieldset, button:not([data-roster-retry])').count(), 0);
  const draft = page.locator('#cupView details#cupCaptainTools[data-competition-member="draft"]');
  assert.equal(await draft.locator(':scope > [data-competition-slot="draft"]').textContent(), '');
  assert.equal(await draft.evaluate(d => !d.open && !!(document.querySelector('#cupTeamRosters').compareDocumentPosition(d) & Node.DOCUMENT_POSITION_FOLLOWING)), true);
  assert.equal(await page.locator('#cupCaptainTools + details[data-competition-member="skills"] summary strong').textContent(), 'Skills Contests');
  // Check computed display, not just the attribute: the shared disclosure rule sets display:block.
  for (const selector of ['#cupStandings', '#cupTeamRosters', '#cupCaptainTools', 'button[data-roster-retry]']) {
    assert.equal(await page.locator(selector).evaluate(el => el.hidden && getComputedStyle(el).display === 'none'), true, selector);
  }
});

// Synthetic players and measured card-relative geometry from the approved
// 8b372e1dda402dd8d77d65adbaa9fe3bd56d2df7c598f99927bc1a8af1f39bd5 preview.
// The portal's existing shell is wider on desktop; don't pin its viewport gutters.
const names = [
  ['Jordan Reed', 'Alex Morgan', 'Cameron Ellis', 'Noah Bennett'],
  ['Riley Brooks', 'Casey Lee', 'Drew Carter', 'Sam Parker'],
];
const compact = { insetX: 15, insetY: 17, gap: 12, titleGap: 14, scoreGap: 5, scoreH: 92.83, rosterH: 288.19, rows: [58.8, 37, 37, 37] };
const wide = { insetX: 26, insetY: 21, gap: 14, titleGap: 15, scoreGap: 9, scoreH: 105.31, rosterH: 251.64, rows: [35, 36, 36, 36] };

async function showFixture(page) {
  await page.evaluate(names => {
    document.querySelector('#cupStandings').hidden = document.querySelector('#cupTeamRosters').hidden = false;
    for (const score of document.querySelectorAll('#cupStandingsScore strong')) score.textContent = '0';
    const sides = document.querySelectorAll('#cupTeamRosters [data-roster-side]');
    for (const [i, players] of names.entries()) {
      sides[i].querySelector('[data-roster-count]').textContent = `${players.length} players`;
      for (const [j, player] of players.entries()) {
        const li = document.createElement('li'), name = document.createElement('span');
        name.className = 'cup-roster-name'; name.textContent = player; li.append(name);
        if (j === 0) {
          const badge = document.createElement('small'); badge.className = 'cup-roster-captain'; badge.textContent = 'Captain'; li.append(badge);
        }
        sides[i].querySelector('ul').append(li);
      }
    }
  }, names);
}

// Measure real text fragments as well as element boxes: an element can fit its
// column even while an unbroken name inside it bleeds through the divider.
function layout(page) {
  return page.evaluate(() => {
    const $ = sel => document.querySelector(sel);
    const box = el => el.getBoundingClientRect().toJSON();
    const text = el => { const r = document.createRange(); r.selectNodeContents(el); return [...r.getClientRects()].map(b => b.toJSON()); };
    const type = el => { const c = getComputedStyle(el); return [c.fontFamily, c.fontSize, c.fontWeight, c.lineHeight, c.color]; };
    const title = document.getElementById($('#cupTeamRosters').getAttribute('aria-labelledby'));
    const sides = [...document.querySelectorAll('#cupTeamRosters [data-roster-side]')];
    const divider = getComputedStyle(sides[0].parentElement, '::before');
    return {
      score: box($('#cupStandings')), roster: box($('#cupTeamRosters')), title: box(title), titleType: type(title),
      skills: type($('[data-competition-member="skills"] summary strong')), next: box($('[data-competition-member="skills"]')),
      labels: [...document.querySelectorAll('#cupStandingsScore span')].map(box), dash: box($('#cupStandingsScore b')),
      points: [...document.querySelectorAll('#cupStandingsScore strong')].map(el => ({ cell: box(el), text: text(el)[0] })),
      divider: [divider.content, divider.width, divider.backgroundColor],
      teams: sides.map(el => {
        const h = el.querySelector('h3'), count = el.querySelector('[data-roster-count]'), name = el.querySelector('li > .cup-roster-name');
        const badge = el.querySelector('li > small.cup-roster-captain'), dot = getComputedStyle(h, '::after');
        return {
          side: box(el), heading: box(h), count: box(count), name: box(name), badge: box(badge), rows: [...el.querySelectorAll('li')].map(box),
          headingType: type(h), countType: type(count), nameType: type(name), badgeType: type(badge), nameText: text(name),
          dot: [dot.content, dot.width, dot.height, dot.borderRadius, dot.backgroundColor, dot.borderTopColor, dot.borderTopWidth],
        };
      }),
    };
  });
}

function near(actual, expected, message, tolerance = 0.6) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message}: ${actual} (expected ${expected} ±${tolerance}px)`);
}
function columns(m, g) {
  near(m.teams[0].side.top, m.teams[1].side.top, 'teams stay side by side');
  near(m.dash.left - m.teams[0].side.right, g.scoreGap, 'gap before separator');
  near(m.teams[1].side.left - m.dash.right, g.scoreGap, 'gap after separator');
  for (const [i, team] of m.teams.entries()) {
    near(team.heading.left, m.labels[i].left, `team ${i} starts under its score label`);
    near(team.side.right, m.points[i].cell.right, `team ${i} ends with its score column`);
    const score = m.points[i];
    assert.ok(score.text.left >= score.cell.left - 1 && score.text.right <= score.cell.right + 1, 'score fits its own column');
    for (const fragment of team.nameText) {
      assert.ok(fragment.left >= team.side.left - 1 && fragment.right <= team.side.right + 1 && fragment.bottom <= team.rows[0].bottom + 1,
        'the complete name stays in its own row and column');
    }
  }
}

for (const width of [320, 390, 841, 1280]) {
  test(`approved under-score roster, including long names and changing points, at ${width}px`, async t => {
    const page = await openCup(t, width), phone = width <= 390, g = phone ? compact : wide;
    await showFixture(page);
    const m = await layout(page);
    near(m.roster.top - m.score.bottom, g.gap, 'gap between the separate cards');
    near(m.roster.left, m.score.left, 'card left edges'); near(m.roster.right, m.score.right, 'card right edges');
    assert.ok(m.roster.left >= 0 && m.roster.right <= width, 'cards stay in viewport');
    near(m.next.top - m.roster.bottom, 14, 'gap before Skills Contests');
    near(m.title.left - m.roster.left, g.insetX, 'side padding'); near(m.roster.right - m.teams[1].side.right, g.insetX, 'opposite padding');
    near(m.title.top - m.roster.top, g.insetY, 'top padding'); near(m.roster.bottom - m.teams[0].side.bottom, g.insetY, 'bottom padding');
    near(m.teams[0].side.top - m.title.bottom, g.titleGap, 'space below Team Rosters');
    near(m.score.height, g.scoreH, 'score card height'); near(m.roster.height, g.rosterH, 'roster card height', 3);
    columns(m, g);

    const heading = '"Libre Franklin", Arial, sans-serif', body = '"DM Sans", Arial, sans-serif';
    const blue = 'rgb(0, 40, 150)', ink = 'rgb(23, 25, 28)', line = 'rgb(215, 211, 204)';
    assert.deepEqual(m.titleType, [heading, '15px', '900', '20.25px', 'rgb(117, 0, 20)']);
    assert.deepEqual(m.titleType, m.skills, 'Team Rosters matches the actual Skills Contests title');
    assert.deepEqual(m.divider, ['""', '1px', line]);
    for (const [i, team] of m.teams.entries()) {
      assert.deepEqual(team.headingType, [heading, '15px', '700', '20.25px', i ? ink : blue]);
      assert.deepEqual(team.nameType, [body, '15px', '400', '21px', ink]);
      assert.deepEqual(team.countType, [body, '12px', '400', '17.4px', 'rgb(86, 94, 100)']);
      assert.deepEqual(team.badgeType, [heading, '12px', '700', '16.8px', 'rgb(79, 86, 94)']);
      assert.deepEqual(team.dot, ['""', '10px', '10px', '50%', i ? 'rgb(255, 255, 255)' : blue, i ? 'rgb(131, 139, 145)' : blue, '1px']);
      team.rows.forEach((row, j) => near(row.height, g.rows[j], `player row ${j}`));
      if (phone) {
        near(team.count.left, team.heading.left, 'count under team name');
        assert.ok(team.count.top >= team.heading.bottom);
        near(team.badge.left, team.name.left, 'captain under player name'); near(team.badge.top - team.name.bottom, 3, 'captain gap');
      } else {
        near(team.count.left - team.heading.right, 12, 'count alongside team name');
        near(team.badge.right, team.side.right, 'captain at right edge'); near(team.badge.top, team.name.top, 'captain alongside player name', 1);
      }
    }

    await page.locator('li:first-child > .cup-roster-name').evaluateAll(els => {
      els.forEach((el, i) => { el.textContent = i ? 'Long Unbroken Familyname'.repeat(3) : 'W'.repeat(60); });
    });
    for (const points of [['12.5', '100'], ['100', '0.5'], ['—', '—']]) {
      await page.locator('#cupStandingsScore strong').evaluateAll((els, points) => els.forEach((el, i) => { el.textContent = points[i]; }), points);
      const changed = await layout(page);
      columns(changed, g);
      assert.ok(changed.teams[0].nameText.length > 1, 'long unbroken name wraps instead of truncating');
      for (const team of changed.teams) {
        assert.ok(team.badge.left >= team.name.right || team.badge.top >= team.name.bottom, 'badge never overlaps a long name');
        assert.ok(team.badge.right <= team.side.right + 1 && team.badge.bottom <= team.rows[0].bottom + 1, 'badge stays in the same row');
      }
    }
  });
}
