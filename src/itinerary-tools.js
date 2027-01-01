import { isPinehurst2027 } from './trip-clock.js?v=pinehurst-days-1';
import { formatHomeDate } from './home.js?v=itinerary-1';

function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function icon(d) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}

// Only public dates travel. Never share the portal address, URL parameters,
// member notes, player identity, or a personalized tee assignment.
export function dayTools(date) {
  const label = formatHomeDate(date, { weekday: 'long', month: 'long' });
  const day = label.split(',')[0];
  const url = `https://herefordcup.github.io/?day=${date}#itinerary`;
  const row = node('div', 'day-tools');
  const zone = node('span', 'itinerary-zone', 'Eastern time');
  zone.prepend(icon('M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 6v6l4 2'));
  const button = node('button', 'trip-action', `Share ${day}`);
  button.type = 'button';
  button.setAttribute('aria-label', `Share ${day}’s public itinerary`);
  button.prepend(icon('M12 15V3m-4 4 4-4 4 4M6 10H4v11h16V10h-2'));
  const feedback = node('div', 'day-feedback');
  feedback.setAttribute('role', 'status');
  let timer;
  button.addEventListener('click', async () => {
    if (button.disabled) return;
    button.disabled = true;
    clearTimeout(timer);
    feedback.replaceChildren();
    try {
      if (navigator.share) {
        try {
          await navigator.share({ title: `Hereford Cup · ${label}`, url });
          return;
        } catch (error) {
          if (error.name === 'AbortError') return;
        }
      }
      try {
        await navigator.clipboard.writeText(url);
        feedback.textContent = `${day} link copied`;
        timer = setTimeout(() => feedback.replaceChildren(), 4000);
      } catch {
        const field = node('input');
        field.setAttribute('aria-label', 'Public itinerary link');
        field.readOnly = true;
        field.value = url;
        feedback.append(`Copy this public link for ${day}:`, field);
        field.select();
      }
    } finally {
      button.disabled = false;
    }
  });
  row.append(zone, button, feedback);
  return row;
}

// Arrival points, not course centroids. The Matchbox has its own entrance;
// No. 10 checks in at Sandmines, not at the main clubhouse.
const clubhouse = '1 Carolina Vista Drive, Pinehurst, NC 28374';
const arrivals = new Map([
  ['The Matchbox', '1259 Rocky Fork Church Road, Sanford, NC 27332'],
  ['Tobacco Road', '442 Tobacco Road, Sanford, NC 27332'],
  ['Thistle Dhu putting course', clubhouse],
  ['Dinner at The Deuce', clubhouse],
  ['Pinehurst No. 2', clubhouse],
  ['Pinehurst No. 3', clubhouse],
  ['Pinehurst No. 4', clubhouse],
  ['The Cradle', clubhouse],
  ['Dinner at Pinehurst Brewing Company', '300 Magnolia Road, Pinehurst, NC 28374'],
  ['Pinehurst No. 10', '1075 Sandmines Crossing, Aberdeen, NC 28315'],
]);

export function addDirections(card, title, tournament) {
  if (!isPinehurst2027(tournament)) return;
  const address = arrivals.get(title);
  if (!address) return;
  const link = node('a', 'trip-action event-directions', 'Directions');
  const url = new URL('https://www.google.com/maps/dir/');
  url.searchParams.set('api', '1');
  url.searchParams.set('destination', address);
  link.href = url.href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.setAttribute('aria-label', `Directions to ${title} in Google Maps`);
  link.prepend(icon('M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0ZM15 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z'));
  card.append(link);
}
