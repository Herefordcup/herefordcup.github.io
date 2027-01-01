import { loadLegacyArchive } from './supabase.js?v=pinehurst-weekend-1';
import {
  initialEdition,
  tripRecord,
  verifiedGroups,
  legacyOutcome,
  winningSide,
  pointPair,
} from './legacy.js?v=pinehurst-weekend-1';
import { formatPublicPoints } from './home.js?v=itinerary-1';

const panel = document.querySelector('#panel');
const tabs = document.querySelector('#archiveTabs');
const target = document.querySelector('#edition');
let revision = 0;

function node(tag, name, text) {
  const el = document.createElement(tag);
  if (name) el.className = name;
  if (text != null) el.textContent = text;
  return el;
}

function teamResult(name, points) {
  const team = node('div');
  team.append(node('span', '', name), node('strong', '', formatPublicPoints(points)));
  return team;
}

function resultPanel(edition) {
  const outcome = legacyOutcome(edition);
  const side = winningSide(edition);
  const [blue, white] = pointPair(edition);
  const result = node('div', 'finalPoints');
  const trophy = document.querySelector('.trophy').cloneNode(true);
  const decision = node('div', 'outcome');
  const label = side === 'Tie' ? 'Match tied' : side ? `Team ${side} won` : outcome?.title || 'Result not recorded';
  decision.append(trophy, node('b', '', label));
  if (blue == null || white == null) {
    result.classList.add('firstWin');
    result.append(decision);
  } else result.append(teamResult('Team Blue', blue), decision, teamResult('Team White', white));
  return result;
}

function breakdown(groups) {
  const table = node('table');
  table.setAttribute('aria-label', 'Cup points by event');
  const header = table.createTHead().insertRow();
  for (const label of ['Event', 'Blue', 'White']) {
    const th = node('th', '', label);
    th.scope = 'col';
    header.append(th);
  }
  const body = table.createTBody();
  for (const group of groups) {
    const row = body.insertRow();
    const th = node('th', '', group.name);
    th.scope = 'row';
    row.append(
      th,
      node('td', '', formatPublicPoints(group.bluePoints)),
      node('td', '', formatPublicPoints(group.whitePoints))
    );
  }
  return table;
}

function recordLine(editions) {
  const { blue, white, ties } = tripRecord(editions);
  const note = node('div', 'recordNote');
  note.append(
    node('span', '', 'All-time record'),
    node('strong', '', `Blue ${blue} · White ${white} · ${ties} ${ties === 1 ? 'tie' : 'ties'}`)
  );
  return note;
}

async function show(edition, editions) {
  const year = edition.edition_year;
  const ticket = ++revision;
  for (const tab of tabs.children) {
    const active = Number(tab.dataset.year) === year;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    if (active) target.setAttribute('aria-labelledby', tab.id);
  }
  const location = node('div', 'location');
  location.append(
    node('h2', '', edition.venue),
    node('p', '', [edition.destination, year].filter(Boolean).join(' · '))
  );
  const link = node('a', 'quiet', 'Open full trip →');
  link.href = `past-trips.html?year=${year}`;
  const body = node('div');
  body.append(recordLine(editions));
  target.replaceChildren(location, resultPanel(edition), body, link);
  try {
    const entries = await loadLegacyArchive({ year });
    if (ticket !== revision || !panel.open) return;
    const match = entries.find(
      (row) => row.edition_year === year && row.status === 'completed' && row.published !== false
    );
    if (!match) {
      target.replaceChildren(node('p', 'legacy-pending', 'This trip is no longer available.'));
      return;
    }
    const groups = verifiedGroups(match);
    location.firstChild.textContent = match.venue;
    location.lastChild.textContent = [match.destination, year].filter(Boolean).join(' · ');
    target.children[1].replaceWith(resultPanel(match));
    if (groups.length) body.replaceChildren(breakdown(groups));
  } catch {
    if (ticket === revision && panel.open)
      body.replaceChildren(node('p', 'legacy-pending', 'Round details are temporarily unavailable.'));
  }
}

export function openPastTrips(editions, requestedYear) {
  const items = editions
    .filter((row) => row.status === 'completed' && row.published !== false)
    .sort((a, b) => b.edition_year - a.edition_year);
  const selected = initialEdition(items, requestedYear);
  if (!selected || !panel.showModal) return false;
  tabs.replaceChildren(
    ...items.map((edition) => {
      const tab = node('button', '', edition.edition_year);
      tab.type = 'button';
      tab.dataset.year = edition.edition_year;
      tab.id = `trip-${edition.edition_year}`;
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-controls', 'edition');
      tab.addEventListener('click', () => show(edition, items));
      return tab;
    })
  );
  panel.showModal();
  panel.scrollTop = 0;
  void show(selected, items);
  return true;
}

tabs.addEventListener('keydown', (event) => {
  if (event.ctrlKey || event.altKey || event.metaKey) return;
  const children = [...tabs.children];
  const i = children.indexOf(event.target),
    n = children.length;
  const next = { ArrowRight: (i + 1) % n, ArrowLeft: (i + n - 1) % n, Home: 0, End: n - 1 }[event.key];
  if (!Number.isInteger(next)) return;
  event.preventDefault();
  children[next].focus();
  children[next].click();
});
panel.querySelector('.dismiss').addEventListener('click', () => panel.close());
panel.addEventListener('click', (event) => {
  if (event.target === panel) panel.close();
});
panel.addEventListener('close', () => {
  ++revision;
});
