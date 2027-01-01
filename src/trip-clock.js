import { formatItineraryTime } from './home.js?v=itinerary-1';

const localDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function isPinehurst2027(tournament) {
  return (tournament?.editionYear ?? tournament?.edition_year) === 2027 && tournament.name === 'Hereford Cup 2027';
}

// Number the Cup dates, not the visible tabs: one feed may be missing a day.
const pinehurstCupDays = ['2027-03-19', '2027-03-20', '2027-03-21'];

export function itineraryDayLabel(tournament, date, index, today = false) {
  if (isPinehurst2027(tournament)) {
    if (date === '2027-03-18') return 'OPTIONAL';
    const day = pinehurstCupDays.indexOf(date) + 1;
    if (day) return `DAY ${day}${today ? ' · TODAY' : ''}`;
  }
  return today ? 'TODAY' : `DAY ${index + 1}`;
}

// Work with the same Eastern day keys that groupPublicSchedule uses. A deliberate
// tab selection is handled by the view, not by the clock or a background update.
export function itineraryDay(groups, now = Date.now()) {
  const today = localDate.format(now);
  return groups.find((group) => group.date === today)?.date ?? groups[0]?.date ?? null;
}

function startsFor(event) {
  if (event.timePrecision === 'tbd') return [];
  const times = event.teeTimes;
  if (Array.isArray(times) && times.length && times.every((t) => Number.isFinite(Date.parse(t)))) {
    return times.map((t) => ({ event, start: Date.parse(t), end: Date.parse(t), time: formatItineraryTime(t) }));
  }
  const start = Date.parse(event.startsAt);
  if (!Number.isFinite(start)) return [];
  const end = Date.parse(event.endsAt);
  return [
    {
      event,
      start,
      end: end > start ? end : start,
      time: formatItineraryTime(event.startsAt, end > start ? event.endsAt : null, event.timePrecision),
    },
  ];
}

export function countdownTo(target, now) {
  if (!Number.isFinite(target) || target <= now) return null;
  const left = Math.ceil((target - now) / 1000);
  return [Math.floor(left / 86400), Math.floor(left / 3600) % 24, Math.floor(left / 60) % 60, left % 60];
}

export function tripClock(tournament, groups, now = Date.now()) {
  const today = localDate.format(now);
  const day = itineraryDay(groups, now);
  const inTrip = today >= tournament.startsOn && today <= tournament.endsOn;
  const slots = groups
    .flatMap((group) => group.items.filter((item) => item.kind === 'event').flatMap((item) => startsFor(item.data)))
    .sort((a, b) => a.start - b.start);
  const golf = (slot) => slot.event.eventType === 'golf';
  const first = slots.find(golf)?.start;
  // A range denotes a tee window. Keep it visible through its last published
  // minute. A list of individual starts, on the other hand, advances one by one.
  const upcoming = inTrip ? slots.filter((s) => localDate.format(s.start) === today && s.end + 60_000 > now) : [];
  return {
    today,
    day,
    inTrip,
    first,
    countdown: today < tournament.startsOn ? countdownTo(first, now) : null,
    tee: upcoming.find(golf) ?? null,
    next: upcoming[0] ?? null,
  };
}
