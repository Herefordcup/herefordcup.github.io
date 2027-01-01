// A calendar entry is a copy, not a reservation or a subscription. Keep its
// fields separate from the authenticated rows and never serialize a whole event.
const stamp = instant => new Date(instant).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
const escapeText = text => text.replace(/\\/g, '\\\\').replace(/\r\n?|\n/g, '\\n').replace(/[,;]/g, '\\$&');

// Date-only values and browser-local times are not scheduled instants.
function validInstant(value) {
  return typeof value === 'string' && /T\d\d:\d\d.*(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value));
}

export function calendarOptions(event, address) {
  // Member rows keep their original reminder anchor even when exact starts are published.
  const slots = event.teeTimes;
  if (!event.title?.trim() || (!slots?.length && event.timePrecision === 'tbd')) return [];
  if (slots != null && !Array.isArray(slots)) return [];
  const starts = slots?.length ? slots : [event.startsAt];
  if (!starts.every(validInstant)) return [];
  const approximate = !slots?.length && event.timePrecision === 'approximate';
  const end = !slots?.length && !approximate && validInstant(event.endsAt) && Date.parse(event.endsAt) > Date.parse(event.startsAt)
    ? event.endsAt : null;
  const teeWindow = Boolean(end && event.eventType === 'golf');
  const suffix = teeWindow ? ' (tee window)' : approximate ? ' (approximate)' : '';
  const title = `Hereford Cup · ${event.title}${suffix}`;
  return starts.map(start => ({ title, start, end, address, teeWindow, approximate }));
}

// iCalendar lines are limited by octets, not JavaScript string length.
function fold(line) {
  const encoder = new TextEncoder();
  let output = '', width = 0;
  for (const char of line) {
    const bytes = encoder.encode(char).length;
    if (width + bytes > 75) {
      output += '\r\n ';
      width = 1;
    }
    output += char;
    width += bytes;
  }
  return output;
}

export function calendarFile(entry, now = new Date()) {
  const start = stamp(entry.start);
  const key = entry.title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Hereford Cup//Itinerary//EN',
    'BEGIN:VEVENT', `UID:${start}-${key}@herefordcup.github.io`, `DTSTAMP:${stamp(now)}`,
    `DTSTART:${start}`,
  ];
  if (entry.end) lines.push(`DTEND:${stamp(entry.end)}`);
  lines.push(`SUMMARY:${escapeText(entry.title)}`);
  if (entry.address) lines.push(`LOCATION:${escapeText(entry.address)}`);
  lines.push('END:VEVENT', 'END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}

// This opens the user's editor. No invites, access grant or automatic save.
export function googleCalendarUrl(entry) {
  const url = new URL('https://calendar.google.com/calendar/r/eventedit');
  url.searchParams.set('action', 'TEMPLATE');
  url.searchParams.set('text', entry.title);
  url.searchParams.set('dates', `${stamp(entry.start)}/${stamp(entry.end ?? entry.start)}`);
  if (entry.address) url.searchParams.set('location', entry.address);
  return url.href;
}
