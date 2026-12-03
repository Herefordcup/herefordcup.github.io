import { expect } from '@playwright/test';

// Only booleans reach the reporter; never attach a signed-in DOM or a roster diff.
const wait = (label, fn) => expect.poll(fn, {message:label, timeout:15_000}).toBe(true);
const sides = {cardinal:'Team Blue', silver:'Team White'};

// Read through the SDK already used by this signed-in phone, not another auth client.
function readDraft(page, edition) {
  return page.evaluate(async edition => {
    const sdk = performance.getEntriesByType('resource').map(e => new URL(e.name))
      .find(u => u.origin === location.origin && u.pathname === '/src/supabase.js');
    if (!sdk) throw new Error('No signed-in portal client for the roster readback.');
    const {getSupabase} = await import(sdk.href);
    const {data,error} = await (await getSupabase()).rpc('get_captain_draft', {target_tournament_id:edition});
    if (error) throw new Error('Member roster readback failed.');
    return data;
  }, edition);
}

export function observerRostersVisible(page, board, requireScore = false) {
  const teams = Object.entries(sides).map(([side,title]) => ({side,title,
    players:board.roster.filter(p => p.team === side).map(p => ({name:p.name,
      captain:board.entries.some(e => e.id === p.id && e.side === side && e.is_captain === true)}))}));
  return page.evaluate(({teams, requireScore}) => {
    const cup = document.querySelector('#cupView'), card = cup?.querySelector('#cupStandings + #cupTeamRosters');
    const shown = n => n?.checkVisibility({visibilityProperty:true});
    const heading = (root,text) => [...root.querySelectorAll('h2,h3')].some(n => shown(n) && n.innerText === text);
    const tools = cup?.querySelector('details#cupCaptainTools[data-competition-member="draft"]');
    if (!shown(card) || !heading(card,'Team Rosters') || !tools || shown(card.querySelector('[data-roster-retry]'))
      || [...cup.querySelectorAll('details[data-competition-member="draft"],[data-competition-slot="draft"],.draft-turn,.draft-pick')].some(shown)
      || [...cup.querySelectorAll('button')].some(n => shown(n) && n.innerText === 'Confirm pick')
      || [...cup.querySelectorAll('select')].some(n => shown(n) && [...n.labels].some(l => l.textContent.startsWith('Choose player')))
      || card.querySelectorAll('[data-roster-side]').length !== teams.length) return false;
    if (requireScore) {
      const score = cup.querySelector('#cupStandingsScore'), labels = score?.querySelectorAll('span'), points = score?.querySelectorAll('strong');
      if (!shown(score) || labels.length !== 2 || points.length !== 2 || score.getBoundingClientRect().bottom > card.getBoundingClientRect().top + 1) return false;
      for (const [i,{side,title}] of teams.entries()) {
        const label = labels[i], value = points[i], team = card.querySelector(`[data-roster-side="${side}"] h3`);
        if (!shown(team) || !shown(label) || !shown(value) || 'Team ' + label.textContent.trim() !== title || !/\d/.test(value.textContent)
          || Math.abs(label.getBoundingClientRect().left - team.getBoundingClientRect().left) > 1) return false;
      }
    }
    return teams.every(({side,title,players}) => {
      const panel = card.querySelector(`[data-roster-side="${side}"]`), count = panel?.querySelector('[data-roster-count]'), list = panel?.querySelector('ul');
      if (!shown(count) || !heading(panel,title) || count.innerText.trim() !== `${players.length} player${players.length===1?'':'s'}` || !shown(list)) return false;
      const missing = [...players];
      for (const row of list.querySelectorAll('li')) {
        const name = row.querySelector('.cup-roster-name'), badges = row.querySelectorAll('.cup-roster-captain');
        if (!players.length && !name && !badges.length && row.matches('.cup-roster-empty')) continue;
        if (!shown(name) || badges.length > 1 || (badges.length && (!shown(badges[0]) || badges[0].innerText.trim() !== 'Captain'))) return false;
        const index = missing.findIndex(p => p.name === name.innerText.trim() && p.captain === Boolean(badges.length));
        if (index < 0) return false;
        missing.splice(index,1); // Equal counts cannot excuse a duplicate or a missing golfer.
      }
      return !missing.length;
    });
  }, {teams, requireScore});
}

export async function verifyObserverRosters(page, f, {status,cardinal=[],silver=[]}) {
  // The final save can retire the captain disclosure. Verify the commit independently,
  // not by waiting for text in a now-hidden tool.
  let board;
  await wait(`member read reached the ${status} draft`, async () => {
    board = await readDraft(page,f.tournament.id);
    return board?.tournament_id === f.tournament.id && board.status === status;
  });
  expect(board.can_pick === false && board.can_start === false && board.can_close === false, 'no draft permissions for this observer').toBe(true);
  for (const [side,golfers] of Object.entries({cardinal,silver})) {
    const assigned = board.roster.filter(p => p.team === side);
    const captainId = status === 'not_started' ? null : f.captains[side === 'cardinal' ? 'blue' : 'white'].id;
    const matches = p => assigned.some(r => r.id === p.id && r.name === p.name)
      && board.entries.some(e => e.id === p.id && e.side === side && e.is_captain === true) === (p.id === captainId);
    expect(assigned.length === golfers.length && golfers.every(matches), 'active members and captains agree with the real selections').toBe(true);
  }
  await wait('ordinary Cup shows both current rosters, counts and captains without pick controls', () => observerRostersVisible(page,board,f.rulesLane === true));
  return board;
}

export async function revisitCup(page) {
  await page.bringToFront();
  await page.locator('#memberNav').getByRole('button',{name:'Cup',exact:true}).click();
}

export async function openCaptainTools(page) {
  await revisitCup(page);
  const detail = page.locator('#cupView details#cupCaptainTools[data-competition-member="draft"]');
  await wait('authorized member can reach the separate captain disclosure', () => detail.isVisible());
  if (!await detail.evaluate(el => el.open)) await detail.locator(':scope > summary').click();
  return detail.locator('[data-competition-slot="draft"]');
}

export async function submitCaptainPick(box, player) {
  await box.getByLabel('Choose player',{exact:true}).selectOption(player.id);
  await box.getByRole('button',{name:'Confirm pick',exact:true}).click();
}
