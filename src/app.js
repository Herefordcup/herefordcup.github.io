import { formatMatchStatus } from './scoring.js';
import { formatHomeDate, formatHomeDateRange, formatItineraryTime, formatPublicPoints, groupPublicSchedule, hasPublishedPublicPairings } from './home.js?v=itinerary-1';
import { teeTimeColumn, firstItineraryStart } from './itinerary-tee-times.js?v=itinerary-tee-times-1';
import { loadLegacyArchive, loadPublicTournamentPreview } from './supabase.js?v=cup-scoring-1';
import { renderLegacyWinners } from './legacy.js?v=cup-polish-1';
import { firstCompetition, renderInvitation, tick } from './invitation.js?v=cup-day-links-1';
import { addDirections, dayTools } from './itinerary-tools.js?v=cup-day-links-1';
import { itineraryDayLabel } from './trip-clock.js?v=pinehurst-days-1';

const previewStatus = document.querySelector('#previewStatus');
const scoreAge = document.querySelector('#scoreAge');
const scoreRetry = document.querySelector('#scoreRetry');
const tournamentMeta = document.querySelector('#tournamentMeta');
const sessionTabs = document.querySelector('#sessionTabs');
const matchList = document.querySelector('#matchList');
const pairingNotice = document.querySelector('#pairingNotice');
let scheduleGroups = [];
let activeDate = null;

function element(tagName, className = '', text = '') {
  const node = document.createElement(tagName);
  if (className) node.className = className;
  if (text !== '') node.textContent = text;
  return node;
}

function formatName(value = '') {
  return value
    .replace(/_/g, ' ')
    .replace(/\bfourball\b/i, 'Four-Ball')
    .replace(/\bfoursomes\b/i, 'Foursomes')
    .replace(/\bsingles\b/i, 'Singles')
    .replace(/\b\w/g, letter => letter.toUpperCase());
}

function formatTime(value) {
  if (!value) return '';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(value));
}

function pairingNames(pairings = [], team) {
  return pairings
    .filter(pairing => pairing.team === team && pairing.displayName)
    .map(pairing => pairing.displayName)
    .join(' & ') || 'Pairing pending';
}

function segmentResultLabel(segment) {
  if (segment.status !== 'final' || !segment.result) return formatName(segment.status);
  return formatMatchStatus({
    differential: Number(segment.result.differential),
    holesPlayed: Number(segment.result.holesPlayed),
  }, Number(segment.endHole) - Number(segment.startHole) + 1);
}

function pairingBlock(label, names, teamClass = '') {
  const block = element('div', `pairing ${teamClass}`.trim());
  block.append(element('small', '', label), element('strong', '', names));
  return block;
}

function matchCard(match, index) {
  const card = element('article', 'match-card');
  const matchNumber = element('div', 'match-number assistive', String(index + 1).padStart(2, '0'));
  const segments = match.segments ?? [];
  // A paired Scramble keeps the same four golfers for two independent awards.
  // Other multi-segment cards can change partners or opponents at the turn.
  const pairs = segments.length === 2 && segments.every(s => s.format === 'pair_scramble');
  const lineup = segments.length === 1 || pairs ? segments[0] : null;
  const pendingLabel = segments.length > 1 ? 'See segment lineups' : 'Pairing pending';
  const bluePairing = pairingBlock('TEAM BLUE', lineup ? pairingNames(lineup.pairings, 'cardinal') : pendingLabel);
  const whitePairing = pairingBlock('TEAM WHITE', lineup ? pairingNames(lineup.pairings, 'silver') : pendingLabel, 'silver');
  const status = element('div', 'match-status');
  status.append(element('strong', '', match.name));
  const context = [formatTime(match.startsAt), match.course, pairs && match.tee && `${match.tee} tees`, formatName(match.status)]
    .filter(Boolean)
    .join(' · ');
  status.append(element('small', '', context));
  const segmentResults = element('div', 'segment-results');
  for (const segment of segments) {
    if (pairs) {
      const nine = segment.segmentNumber === 1 ? 'Front 9' : 'Back 9';
      segmentResults.append(element('span', '', `${nine} · ${segmentResultLabel(segment)}`));
      continue;
    }
    const details = [
      segments.length > 1 ? `Segment ${segment.segmentNumber}` : '',
      formatName(segment.format),
      segments.length > 1 ? `Blue: ${pairingNames(segment.pairings, 'cardinal')}` : '',
      segments.length > 1 ? `White: ${pairingNames(segment.pairings, 'silver')}` : '',
      segmentResultLabel(segment),
    ].filter(Boolean).join(' · ');
    segmentResults.append(element('span', '', details));
  }
  status.append(segmentResults);
  card.append(matchNumber, bluePairing, status, whitePairing);
  return card;
}

function itineraryCard(event, upcoming) {
  const card = element('article', 'row itinerary-card');
  card.dataset.upcoming = String(upcoming);
  const time = teeTimeColumn(event.title, event.teeTimes)
    ?? element('div', 'itinerary-time', formatItineraryTime(event.startsAt, event.endsAt, event.timePrecision));
  const column = element('div', 'times');
  if (upcoming) column.append(element('span', 'nextMark', 'Up next'));
  else if (event.isCompetitive) column.append(element('small', '', 'Cup round'));
  column.append(time);
  const details = element('div', 'eventBody itinerary-details');
  details.append(element('strong', '', event.title));
  if (event.course && event.course !== event.title) {
    details.append(element('p', '', [formatName(event.eventType), event.course].filter(Boolean).join(' · ')));
  }
  if (event.publicDetails && event.publicDetails !== 'Confirmed.') details.append(element('p', '', event.publicDetails));
  details.append(element('span', 'event-badge assistive', event.isCompetitive ? 'Cup event' : 'Itinerary'));
  const icon = element('span', 'eventIcon');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'ic');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(svg.namespaceURI,'use');
  use.setAttribute('href', event.eventType === 'meal' ? '#dinner' : event.eventType === 'travel' ? '#travel' : '#flag');
  svg.append(use);
  icon.append(svg);
  card.append(column, details, icon);
  addDirections(card, event.title, feed.tournament);
  return card;
}

let feed = null;
let selection = null;
let clockState = null;
let inFlight = null;
let refreshAfter = 0;
let lastSuccessfulRead = null;
let lastRender = '';

function renderActiveDay() {
  const group = scheduleGroups.find(item => item.date === activeDate);
  const isToday = clockState.inTrip && activeDate === clockState.today;
  document.querySelector('#itTitle').textContent = isToday ? 'Today’s itinerary' : 'Trip itinerary';
  for (const tab of sessionTabs.children) {
    const selected = tab.dataset.date === activeDate;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    if (selected) matchList.setAttribute('aria-labelledby', tab.id);
  }
  if (!group) {
    matchList.removeAttribute('aria-labelledby');
    matchList.replaceChildren(element('p', 'preview-message', 'Tournament schedule has not been published yet.'));
    return;
  }
  let matchIndex = 0;
  matchList.replaceChildren(dayTools(group.date), ...group.items.map(item => {
    if (item.kind === 'event') return itineraryCard(item.data, isToday && clockState.next?.event === item.data);
    return matchCard(item.data, matchIndex++);
  }));
}

// Only select a day that the server actually published. Undated links follow
// the current Eastern day, including after midnight on an open page.
function dayFromAddress() {
  const dates = new URLSearchParams(location.search).getAll('day');
  return dates.length === 1 && scheduleGroups.some(group => group.date === dates[0]) ? dates[0] : null;
}

function chooseDay(date, remember = true) {
  if (remember) {
    const url = new URL(location.href);
    if (date) url.searchParams.set('day', date);
    else url.searchParams.delete('day');
    url.hash = 'itinerary';
    // A restricted browser may disable history updates. Tabs must still work.
    try { history.replaceState(history.state, '', url); } catch { /* The Share control still builds a clean link. */ }
  }
  selection = date;
  activeDate = selection ?? clockState.day;
  renderActiveDay();
}

function renderTabs(tournament) {
  const focused = document.activeElement?.dataset.date;
  const tabs = scheduleGroups.map(({ date }, index) => {
    const tab = element('button');
    tab.type = 'button';
    tab.role = 'tab';
    tab.id = `date-${date}`;
    tab.dataset.date = date;
    tab.setAttribute('aria-controls', 'matchList');
    const today = clockState.inTrip && date === clockState.today;
    const label = itineraryDayLabel(tournament, date, index, today);
    tab.append(element('span', 'day-label', label), document.createTextNode(formatHomeDate(date, {weekday:'short'})));
    tab.addEventListener('click', () => chooseDay(date));
    return tab;
  });
  sessionTabs.classList.toggle('four-days', tabs.length === 4);
  sessionTabs.replaceChildren(...tabs);
  renderActiveDay();
  if (focused) tabs.find(tab => tab.dataset.date === focused)?.focus({preventScroll:true});
}

sessionTabs.addEventListener('keydown', event => {
  if (event.ctrlKey || event.altKey || event.metaKey) return;
  const tabs = [...sessionTabs.children];
  const i = tabs.indexOf(event.target);
  if (i < 0) return;
  const next = {ArrowRight:(i+1)%tabs.length,ArrowLeft:(i+tabs.length-1)%tabs.length,Home:0,End:tabs.length-1}[event.key];
  if (!Number.isInteger(next)) return;
  event.preventDefault();
  tabs[next].click();
  tabs[next].focus();
});
document.querySelector('#showToday').addEventListener('click', () => chooseDay(null));
window.addEventListener('popstate', () => {
  if (feed) chooseDay(dayFromAddress(), false);
});
const scoreToggle = document.querySelector('#scoreToggle');
scoreToggle.addEventListener('click', () => {
  const details = document.querySelector('#scoreDetail');
  details.hidden = !details.hidden;
  scoreToggle.setAttribute('aria-expanded', String(!details.hidden));
});

function renderTotals(totals = {}) {
  for (const [id, value] of [['cardinalTotal',totals?.blue],['silverTotal',totals?.white]]) {
    const node = document.getElementById(id);
    const points = formatPublicPoints(value);
    if (node.textContent === points) continue;
    if (points.endsWith('½')) node.replaceChildren(points.slice(0,-1),element('span','','½'));
    else node.textContent = points;
  }
  const wide = ['cardinalTotal','silverTotal'].some(id => document.getElementById(id).textContent.length >= 3);
  document.querySelector('.matchup').classList.toggle('wide', wide);
}

function renderUnknownTotals() {
  renderTotals({});
}

function renderPreviewMessage(message, state) {
  feed = null;
  lastSuccessfulRead = null;
  scoreAge.hidden = true;
  scoreAge.removeAttribute('datetime');
  scoreAge.removeAttribute('title');
  delete scoreAge.dataset.freshness;
  scoreAge.textContent = '';
  selection = null;
  lastRender = '';
  previewStatus.textContent = message;
  previewStatus.dataset.state = state;
  tournamentMeta.textContent = '';
  document.querySelector('#scoreSummary').textContent = message;
  document.querySelector('#itTitle').textContent = 'Trip itinerary';
  sessionTabs.replaceChildren();
  matchList.removeAttribute('aria-labelledby');
  matchList.replaceChildren(element('p', 'preview-message', message));
  pairingNotice.hidden = true;
  renderUnknownTotals();
  renderInvitation(null, [], Date.now());
}

function updateSchedule(now, changed = false) {
  if (!feed) return;
  const previous = clockState;
  clockState = renderInvitation(feed.tournament, scheduleGroups, now);
  if (!scheduleGroups.some(group => group.date === selection)) selection = null;
  activeDate = selection ?? clockState.day;
  if (changed || previous?.today !== clockState.today) renderTabs(feed.tournament);
  else if (previous?.next?.start !== clockState.next?.start) renderActiveDay();
}

// A successful public read, not a change in points, starts the freshness clock.
function showScoreAge(now) {
  if (!lastSuccessfulRead) return;
  const minutes = Math.max(0, Math.floor((now - lastSuccessfulRead.at) / 60_000));
  const stale = previewStatus.dataset.state === 'stale';
  const freshness = stale ? 'stale' : minutes ? 'aging' : 'fresh';
  let label = stale ? `Last updated ${lastSuccessfulRead.time}` : 'Updated just now';
  if (minutes) {
    const amount = minutes < 60 ? minutes : Math.floor(minutes / 60);
    const unit = minutes < 60 ? 'minute' : 'hour';
    label = `Last updated ${amount} ${unit}${amount === 1 ? '' : 's'} ago`;
  }
  if (scoreAge.textContent !== label) scoreAge.textContent = label;
  if (scoreAge.dataset.freshness !== freshness) scoreAge.dataset.freshness = freshness;
}

function scoreInfo(preview) {
  const {tournament, totals} = preview;
  const named = tournament.status === 'live' ? 'In play' : clockState.inTrip ? 'Cup weekend' : tournament.status === 'setup' ? 'Preseason' : 'Upcoming';
  const blue = totals?.blue, white = totals?.white;
  const competition = firstCompetition(scheduleGroups);
  let summary = 'Official schedule and finalized results';
  if (clockState.today < tournament.startsOn && competition) {
    summary = `Cup play begins ${formatHomeDate(competition.startsAt, {weekday:'long',month:'long'})} at ${competition.title}.`;
  } else if (Number.isFinite(blue) && Number.isFinite(white)) {
    const lead = Math.abs(blue-white);
    summary = lead ? `Team ${blue > white ? 'Blue' : 'White'} leads by ${formatPublicPoints(lead)} ${lead === 1 ? 'point' : 'points'}.` : 'All square.';
  }
  document.querySelector('#scoreSummary').textContent = summary;
  const at = Date.now();
  const updated = `${formatItineraryTime(at)} ET`;
  lastSuccessfulRead = { at, time: updated };
  tournamentMeta.textContent = `${tournament.name} · ${formatHomeDateRange(tournament.startsOn,tournament.endsOn)} · Updated ${updated}`;
  scoreAge.dateTime = new Date(at).toISOString();
  scoreAge.title = `Last updated ${formatHomeDate(at)} at ${updated}`;
  scoreAge.hidden = false;
  previewStatus.textContent = named;
  previewStatus.dataset.state = 'ready';
  showScoreAge(at);
}

function showReadFailure(offline = false) {
  if (!feed || !lastRender) {
    renderPreviewMessage('Tournament preview is temporarily unavailable.', 'unavailable');
  } else {
    previewStatus.dataset.state = 'stale';
    previewStatus.textContent = 'Last update unavailable';
  }
  if (offline) previewStatus.textContent = 'Connection lost';
  scoreRetry.hidden = false;
  showScoreAge(Date.now());
}

async function startPublicPreview() {
  if (inFlight || document.hidden) return;
  const read = loadPublicTournamentPreview();
  inFlight = read;
  const retryFocused = document.activeElement === scoreRetry;
  scoreRetry.disabled = true;
  const retryHistory = historyFailed;
  // Phones can stay "online" with no usable signal. Don't let a stalled read
  // lock out Retry, or apply its response after the next refresh.
  let deadline;
  try {
    const timeout = new Promise((_, reject) => { deadline = setTimeout(reject, 15_000); });
    const preview = await Promise.race([read, timeout]);
    if (inFlight !== read) return;
    const tournament = preview?.tournament;
    const previous = feed?.tournament;
    const editionChanged = previous && (
      !tournament || previous.editionYear !== tournament.editionYear || previous.name !== tournament.name
    );
    if (editionChanged || retryHistory) void startLegacyWinners();
    if (!tournament) {
      renderPreviewMessage('Tournament preview has not been published yet.', 'empty');
      return;
    }
    if (editionChanged) selection = null;
    const signature = JSON.stringify([tournament, preview.events, preview.matches]);
    const changed = signature !== lastRender;
    if (changed) {
      const events = (preview.events ?? []).map(event => ({...event, startsAt:firstItineraryStart(event.teeTimes, event.startsAt)}));
      scheduleGroups = groupPublicSchedule({events, matches:preview.matches});
    }
    if (!previous) selection = dayFromAddress();
    feed = preview;
    updateSchedule(Date.now(), changed);
    renderTotals(preview.totals);
    scoreInfo(preview);
    pairingNotice.textContent = 'Pairings will appear after they are published.';
    pairingNotice.hidden = hasPublishedPublicPairings(preview.matches ?? []);
    lastRender = signature;
  } catch {
    if (inFlight === read) showReadFailure(!navigator.onLine);
  } finally {
    clearTimeout(deadline);
    if (inFlight === read) {
      inFlight = null;
      const failed = ['stale', 'unavailable'].includes(previewStatus.dataset.state);
      scoreRetry.hidden = !failed;
      scoreRetry.disabled = false;
      if (retryFocused && document.activeElement === document.body) {
        (scoreRetry.hidden ? document.querySelector('#scoreToggle') : scoreRetry).focus({preventScroll:true});
      }
      refreshAfter = Date.now() + (!feed || failed || clockState?.inTrip || feed.tournament.status === 'live' ? 60_000 : 300_000);
    }
  }
}

// Routine score polls keep the reader's selected day and don't reload the archive.
let previousMinute;
function heartbeat() {
  if (document.hidden) return;
  const now = Date.now();
  if (now >= refreshAfter) void startPublicPreview();
  showScoreAge(now);
  const minute = Math.floor(now / 60_000);
  if (previousMinute !== minute) {
    updateSchedule(now);
    previousMinute = minute;
  } else tick(now);
}
scoreRetry.addEventListener('click', startPublicPreview);
setInterval(heartbeat, 1000);
document.addEventListener('visibilitychange', heartbeat);
window.addEventListener('pageshow', heartbeat);
window.addEventListener('offline', () => {
  // A response from before the disconnect must not replace a newer reading.
  inFlight = null;
  scoreRetry.disabled = false;
  refreshAfter = Infinity;
  showReadFailure(true);
});
window.addEventListener('online', () => { refreshAfter = 0; heartbeat(); });

let historyYears = [];
let historyRevision = 0;
let historyFailed = false;
async function startLegacyWinners() {
  // A transition can overtake the initial summary read. Only the newest request may publish.
  const revision = ++historyRevision;
  historyFailed = false;
  const container = document.querySelector('#legacyWinners');
  const record = document.querySelector('#recordStats');
  if (historyYears.length) {
    // The open sheet's tabs and pending detail read belong to the old summary.
    historyYears = [];
    const panel = document.querySelector('#panel');
    if (panel?.open) panel.close();
    renderLegacyWinners({ container, record, editions: [], emptyMessage: 'Updating Cup history…' });
  }
  try {
    const editions = await loadLegacyArchive({ summaryOnly: true });
    if (revision !== historyRevision) return;
    renderLegacyWinners({ container, record, editions });
    historyYears = editions;
  } catch {
    if (revision !== historyRevision) return;
    historyFailed = true;
    renderLegacyWinners({ container, record, editions: [], emptyMessage: 'Cup history is temporarily unavailable.' });
  }
}

// Enhance the ordinary portal and archive links without replacing either page.
// Keep modifier-click, open-in-new-tab and browser fallback behavior intact.
let opening = false;
document.addEventListener('click', async event => {
  const link = event.target.closest('a[data-player], a[data-past]');
  if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (!window.HTMLDialogElement || (link.hasAttribute('data-past') && !historyYears.length)) return;
  event.preventDefault();
  if (opening) return;
  opening = true;
  link.setAttribute('aria-busy','true');
  try {
    if (link.hasAttribute('data-player')) {
      const {openPlayerAccess} = await import('./player-access.js?v=cup-scoring-1');
      if (await openPlayerAccess(document.querySelector('#signInPanel'))) return;
    } else {
      const {openPastTrips} = await import('./trip-results.js?v=cup-scoring-1');
      if (openPastTrips(historyYears,link.dataset.year)) return;
    }
  } catch { /* Use the full page if the optional sheet cannot load. */ }
  finally {
    opening = false;
    link.removeAttribute('aria-busy');
  }
  window.location.assign(link.href);
});

// Decorative course contours from the invitation.
const contours = document.querySelector('.contours');
for (const side of [0, 1]) {
  for (let i = 0; i < 23; i++) {
    const at = i * 18;
    const path = document.createElementNS(contours.namespaceURI, 'path');
    if (side) path.setAttribute('transform', 'translate(1600 140) scale(-1 -1)');
    path.setAttribute('fill','none');
    path.setAttribute('stroke','currentColor');
    path.setAttribute('d', `M ${at - 80} -5 C ${at - 106} 52,${at - 10} ${52+i},${at-57} 89 S ${at-45} ${141-i},${at-20} 161`);
    contours.append(path);
  }
}

heartbeat();
startLegacyWinners();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.getRegistrations().then(registrations => {
    registrations.forEach(registration => registration.unregister());
  });
}
if ('caches' in window) {
  caches.keys().then(keys => keys.filter(key => key.startsWith('hereford-cup-')).forEach(key => caches.delete(key)));
}