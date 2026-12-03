import { nextAssignedCard, readWeekendCards, readWeekendSheet } from './weekend-next-cards.js?v=cup-play-1';
import { isEditionOrganizer } from './admin-helpers.js?v=competition-2027-1';

// Reads describe a destination. They never start a draft, claim a slot or enter a score.
export async function readWeekendNext(client, scope, now = Date.now(), current = () => true) {
  const { userId, member } = scope;
  let edition = scope.edition;
  if (!member && scope.globalOrganizer) {
    // A global profile does not make an old/pending membership this year's
    // edition. Do not select a convenient first row when two are current.
    const statuses = ['setup', 'open', 'live'];
    const { data: rows, error } = await client.from('tournaments').select('id,edition_year,status')
      .eq('edition_year', 2027).in('status', statuses).limit(2);
    if (error || !Array.isArray(rows)) throw new Error('Current edition unavailable');
    edition = rows.length === 1 && rows[0].edition_year === 2027 && statuses.includes(rows[0].status) ? rows[0].id : null;
  }
  if (!edition || (!member && !scope.globalOrganizer)) return { detail: 'No single current tournament is available for this account.' };
  if (!current()) return null;
  const { data: draft, error } = await client.rpc('get_captain_draft', { target_tournament_id: edition });
  if (!current()) return null;
  if (error || draft?.tournament_id !== edition || !Array.isArray(draft.entries) || !Array.isArray(draft.roster)
    || !['not_started', 'open', 'closed', 'complete'].includes(draft.status) || typeof draft.writable !== 'boolean') throw new Error('Draft unavailable');
  if (draft.writable !== true) return { detail: 'This edition is closed to play.' };
  const setup = draft.status === 'not_started' && draft.can_start === true && scope.organizer
    ? { route: 'setup', edition, label: 'Set up draft', detail: 'Choose captains and the players in the draft.', watch: true } : null;
  const playing = member && draft.roster.some(p => p.id === userId);
  const finished = ['complete', 'closed'].includes(draft.status);
  const noMember = { detail: 'No current playing membership.' };
  if (!playing && !(finished && scope.organizer)) return setup ?? noMember;
  let draftAction = setup;
  if (draft.status === 'open') {
    const side = draft.roster.find(p => p.id === userId)?.team;
    const captain = ['cardinal','silver'].includes(side) && draft.entries.some(p => p.is_captain === true && p.side === side && p.id === userId);
    const pick = captain && draft.can_pick === true && draft.roster_conflict === false && side === draft.next_side;
    draftAction = captain
      ? { route: 'draft', edition, label: pick ? 'Make your pick' : 'Follow the draft', watch: true,
          detail: draft.roster_conflict ? 'Picks are paused while the roster is reviewed.' : pick ? 'Your team is on the clock.' : 'See the current turn and the players still available.' }
      : { route: 'cup', edition, label: 'View team rosters', watch: true, detail: 'See who is on Team Blue and Team White.' };
    if (pick) return draftAction;
  }
  const fallback = scope.hasItinerary ? { route: 'itinerary', label: 'View itinerary' } : { route: 'cup', label: 'View match center' };
  const cards = playing ? await readWeekendCards(client, edition, userId, finished) : { sheet: await readWeekendSheet(client, edition) };
  if (!current()) return null;
  const next = playing && nextAssignedCard(cards, { edition, userId, pointsOnly:scope.pointsOnly, people: new Map(draft.roster.map(p => [p.id, p])) }, now);
  // A posted hole or today's due tee is actionable now; a distant booking is not a reason to miss draft day.
  if (draftAction && !next?.underway && !next?.due) return draftAction;
  if (next) return next;
  if (finished && scope.organizer && cards.sheet === null) {
    // A cached admin role can go stale. Only promote the shortcut on a positive, exact-edition read.
    if (await isEditionOrganizer(client, edition).catch(() => false)) return { route: 'friday', edition, label: 'Build Friday pairings',
      detail: 'The Friday tee sheet has not been posted. Set tee times and playing groups for both rounds.', watch: playing };
  }
  if (!playing) return noMember;
  if (draft.status === 'not_started') return { ...fallback, edition, detail: 'The captain draft has not started. No upcoming scorecard is assigned to you.', watch: true };
  return { ...fallback, edition, detail: cards.sheet ? 'No upcoming scorecard is assigned to you.' : 'The Friday tee sheet has not been posted.', watch: true };
}

// Only this small Home section is refreshed. Leaving a view invalidates every
// pending read (including a click), even when Home is reopened before it returns.
export function installWeekendNext(root, { context, getClient, getSession, open, onDisplay }) {
  const button = root.querySelector('#weekendNextAction'), detail = root.querySelector('[role=status]'), list = root.querySelector('#weekendNextChoices');
  let epoch = 0, timer, shown;
  const visible = () => !document.hidden && !root.closest('[hidden]') && !document.querySelector('dialog[open]');
  const sameTarget = (a, b) => a?.route && b?.route && ['route','edition','cardId','squadId','kind','name','label','detail'].every(key => a[key] === b[key]);
  function choiceRow(choice) {
    const row = document.createElement('li'), action = document.createElement('button');
    const title = document.createElement('strong'), description = document.createElement('span');
    action.type = 'button'; title.textContent = `Open ${choice.name || choice.title}`; description.textContent = choice.detail;
    action.append(title, description); row.append(action);
    action.addEventListener('click', () => { if (list.contains(action) && visible()) void refresh(choice, true); });
    return row;
  }
  function display(next) {
    const options = next.choices || [], prior = shown?.choices || [];
    const hadFocus = root.contains(document.activeElement);
    if (detail.textContent !== next.detail) detail.textContent = next.detail;
    button.hidden = !next.label;
    button.textContent = next.label || '';
    list.hidden = !options.length;
    if (options.length !== prior.length || options.some((choice, i) => !sameTarget(choice, prior[i]))) {
      list.replaceChildren(...options.map(choiceRow));
    }
    shown = next;
    if (hadFocus && (!root.contains(document.activeElement) || document.activeElement.hidden) && visible()) detail.focus();
    onDisplay(next);
  }
  function suspend() {
    clearTimeout(timer); ++epoch;
    display({ detail: 'Checking your next step…' });
  }
  async function refresh(wanted, fromList = false) {
    clearTimeout(timer);
    const ticket = ++epoch, scope = context();
    if (!scope || !visible()) return;
    const current = () => {
      const s = context();
      return ticket === epoch && visible() && s?.userId === scope.userId && s.edition === scope.edition
        && s.member === scope.member && s.organizer === scope.organizer && s.snapshot === scope.snapshot;
    };
    try {
      const [client, auth] = await Promise.all([getClient(), getSession()]);
      if (!current()) return;
      if (auth?.user?.id !== scope.userId) throw new Error('Session changed');
      const next = await readWeekendNext(client, scope, Date.now(), current);
      if (!current()) return;
      if ((await getSession())?.user?.id !== scope.userId) throw new Error('Session changed');
      if (!current()) return;
      display(next);
      const eligible = fromList && next.choices ? next.choices : [next];
      const target = eligible.find(candidate => sameTarget(wanted, candidate));
      if (target) {
        const note = await open(target, current);
        if (note && current()) detail.textContent = note;
      } else if (wanted?.cardId) detail.textContent = `Your scorecard choices changed. ${next.detail}`;
      if (current() && next.watch) timer = setTimeout(() => refresh(), 30_000);
    } catch {
      if (current()) display({ label: 'Try again', detail: 'Your next step could not be verified. Check again before playing.' });
    }
  }
  const visit = () => { suspend(); if (visible()) void refresh(); };
  button.addEventListener('click', () => { if (!button.hidden && visible()) void refresh(shown); });
  window.addEventListener('focus', visit);
  window.addEventListener('pageshow', visit);
  document.addEventListener('visibilitychange', visit);
  document.addEventListener('close', () => { if (visible()) visit(); }, true);
  document.addEventListener('captain-draft:changed', event => {
    if (visible() && event.detail?.tournamentId === context()?.edition) visit();
  });
  window.addEventListener('pagehide', suspend);
  return { visit, suspend };
}
