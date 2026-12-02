import { formatItineraryTime } from './home.js?v=itinerary-1';

// The database supplies ordered instants. An absent or unusable list leaves the
// existing exact, approximate, range or TBD renderer in control.
function hasTeeTimes(value) {
  return Array.isArray(value) && value.length > 0 && value.every(start =>
    typeof start === 'string' && Number.isFinite(Date.parse(start)));
}

export function firstItineraryStart(teeTimes, fallback) {
  return hasTeeTimes(teeTimes) ? teeTimes[0] : fallback;
}

export function teeTimeColumn(title, teeTimes) {
  if (!hasTeeTimes(teeTimes)) return null;
  const column = document.createElement('div');
  column.className = 'itinerary-time grouped-time';
  const label = document.createElement('span');
  label.className = 'tee-label';
  label.textContent = 'Tee times';
  const list = document.createElement('ul');
  list.className = 'tee-list';
  list.setAttribute('aria-label', `${title} tee times`);
  for (const start of teeTimes) {
    const item = document.createElement('li');
    const clock = document.createElement('time');
    clock.dateTime = start;
    clock.textContent = formatItineraryTime(start);
    item.append(clock);
    list.append(item);
  }
  column.append(label, list);
  return column;
}
