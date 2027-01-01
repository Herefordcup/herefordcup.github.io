import { isPinehurst2027 } from './trip-clock.js?v=pinehurst-days-1';
import { formatHomeDate, formatItineraryTime } from './home.js?v=itinerary-1';
import { calendarOptions, calendarFile, googleCalendarUrl } from './itinerary-calendar.js?v=itinerary-tools-1';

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

function exportLinks(entry) {
  const google = node('a', 'calendar-google', 'Google Calendar');
  google.href = googleCalendarUrl(entry);
  google.target = '_blank';
  google.rel = 'noopener noreferrer';
  const file = node('a', 'calendar-file', 'Download calendar file (.ics)');
  file.href = `data:text/calendar;charset=utf-8,${encodeURIComponent(calendarFile(entry))}`;
  file.download = `${entry.title.replace(/[^a-zA-Z0-9]+/g, '-').replace(/-$/, '')}.ics`;
  return [google, file];
}

function previewTimes(host, entries) {
  const [first] = entries;
  const links = node('div', 'calendar-links');
  const time = entry => `${formatItineraryTime(entry.start, entry.end, entry.approximate ? 'approximate' : 'exact')} ET`;
  host.replaceChildren(node('p', 'calendar-day', formatHomeDate(first.start, { weekday: 'long', month: 'long' })));
  if (entries.length > 1) {
    const label = node('label', 'calendar-choice', 'Choose a tee time');
    const select = node('select');
    select.append(new Option('Select a time', ''));
    entries.forEach((entry, i) => select.append(new Option(time(entry), String(i))));
    select.addEventListener('change', () => {
      const selection = entries[select.value];
      links.replaceChildren(...(selection ? exportLinks(selection) : []));
    });
    label.append(select);
    host.append(label, node('p', 'calendar-hint', 'This saves a reminder. It doesn’t book a tee time.'));
  } else {
    host.append(node('p', 'calendar-time', time(first)));
    if (first.teeWindow) host.append(node('p', 'calendar-hint', 'This is the group tee window, not your assigned tee time.'));
    links.append(...exportLinks(first));
  }
  if (first.address) host.append(node('p', 'calendar-place', first.address));
  host.append(links, node('p', 'calendar-hint', 'Review and save in your calendar. Changes to the itinerary won’t sync.'));
}

async function openCalendar(button, title, entries, lookup) {
  const dialog = node('dialog', 'trip-calendar');
  dialog.setAttribute('aria-label', button.getAttribute('aria-label'));
  const body = node('div', 'calendar-body');
  const close = node('button', 'calendar-close', '×');
  close.type = 'button';
  close.setAttribute('aria-label', 'Close');
  const content = node('div');
  body.append(close, node('p', 'calendar-kicker', 'Add to Calendar'), node('h2', '', title), content);
  dialog.append(body);
  // Keep the dialog with its source card: a withdrawn schedule removes both.
  button.after(dialog);
  const dismiss = () => {
    dialog.remove();
    if (button.isConnected) button.focus({ preventScroll: true });
  };
  dialog.addEventListener('close', dismiss, { once: true });
  const finish = () => dialog.close ? dialog.close() : dismiss();
  close.addEventListener('click', finish);
  dialog.addEventListener('click', event => { if (event.target === dialog) finish(); });
  if (dialog.showModal) dialog.showModal();
  else {
    dialog.setAttribute('open', '');
    dialog.addEventListener('keydown', event => { if (event.key === 'Escape') finish(); });
  }
  close.focus();
  if (lookup && entries[0].teeWindow) {
    const group = entries[0];
    content.setAttribute('role', 'status');
    content.textContent = 'Checking your tee time…';
    let starts, timeout;
    try {
      // Don't block a public window on the private check if the course signal drops.
      const deadline = new Promise(resolve => { timeout = setTimeout(() => resolve(null), 10_000); });
      starts = await Promise.race([lookup(group.start, group.end), deadline]);
    } catch {
      starts = null;
    } finally {
      clearTimeout(timeout);
    }
    if (!dialog.isConnected || !dialog.open || button.closest('[hidden]')) return;
    if (starts?.length) {
      const personal = calendarOptions({ title: `${title} (tee time)`, teeTimes: starts }, group.address);
      previewTimes(content, personal);
      content.prepend(node('p', 'calendar-hint', starts.length === 1 ? 'Your assigned tee time' : 'Your assigned tee times'));
      return;
    }
    previewTimes(content, entries);
    if (!starts) content.prepend(node('p', 'calendar-hint', 'Couldn’t verify your tee time.'));
    return;
  }
  previewTimes(content, entries);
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

export function addEventTools(card, event, tournament, lookup) {
  const address = isPinehurst2027(tournament) ? arrivals.get(event.title) : null;
  const actions = node('div', 'event-tools');
  if (address) {
    const link = node('a', 'trip-action', 'Directions');
    const url = new URL('https://www.google.com/maps/dir/');
    url.searchParams.set('api', '1');
    url.searchParams.set('destination', address);
    link.href = url.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.setAttribute('aria-label', `Directions to ${event.title} in Google Maps`);
    link.prepend(icon('M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0ZM15 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z'));
    actions.append(link);
  }
  const entries = calendarOptions(event, address);
  if (entries.length) {
    const add = node('button', 'trip-action', 'Add to Calendar');
    add.type = 'button';
    add.setAttribute('aria-label', `Add to Calendar: ${event.title}`);
    add.setAttribute('aria-haspopup', 'dialog');
    add.prepend(icon('M3 5h18v16H3ZM7 3v4m10-4v4M3 10h18m-9 3v5m-2.5-2.5h5'));
    add.addEventListener('click', () => openCalendar(add, event.title, entries, lookup));
    actions.append(add);
  }
  if (actions.childElementCount) card.append(actions);
}
