import { countdownTo, isPinehurst2027, tripClock } from './trip-clock.js?v=pinehurst-days-1';
import { formatHomeDate, formatHomeDateRange, formatItineraryTime } from './home.js?v=itinerary-1';

const byId = (id) => document.getElementById(id);
const clock = document.querySelector('.countdown');
const caption = byId('teeCaption');
const digits = [...clock.querySelectorAll('b')];
const set = (element, value) => {
  if (element.textContent !== value) element.textContent = value;
};
let countdownTarget = null;

function headline(element, name, italic) {
  const words = italic ? `${name} ${italic}` : name;
  if (element.textContent === words) return;
  element.replaceChildren(name);
  if (italic) {
    const emphasis = document.createElement('em');
    emphasis.textContent = italic;
    element.append(' ', emphasis);
  }
}

export function firstCompetition(groups) {
  return groups.flatMap(group => group.items).find(item => item.kind === 'event' && item.data.isCompetitive)?.data;
}

export function tick(now) {
  const values = countdownTo(countdownTarget, now);
  clock.hidden = !values;
  if (!values) caption.hidden = true;
  values?.forEach((n, i) => set(digits[i], String(n).padStart(2, '0')));
}

export function renderInvitation(tournament, groups, now) {
  const state = tournament ? tripClock(tournament, groups, now) : null;
  const destination = isPinehurst2027(tournament);
  const today = state?.inTrip && state.day === state.today;
  document.body.classList.toggle('day', Boolean(today));
  byId('intro').hidden = Boolean(today);
  byId('nextTee').hidden = !today;
  // `next` includes every timed activity; `tee` may be a later golf start.
  const earlier = today && state.tee && state.next?.event !== state.tee.event ? state.next : null;
  const activity = byId('nextActivity');
  activity.hidden = !earlier;
  set(activity.querySelector('strong'), earlier?.event.title ?? '');
  const activityTime = activity.querySelector('time');
  set(activityTime, earlier ? `${earlier.time} ET` : '');
  if (earlier) activityTime.dateTime = new Date(earlier.start).toISOString();
  else activityTime.removeAttribute('datetime');
  countdownTarget = state?.countdown ? state.first : null;
  caption.hidden = !destination || !countdownTarget;
  if (!caption.hidden) {
    const teeDate = formatHomeDate(countdownTarget, { weekday: 'long', month: 'long' });
    const competition = firstCompetition(groups);
    const weekday = competition && formatHomeDate(competition.startsAt, { weekday: 'long', month: undefined, day: undefined });
    set(caption.querySelector('strong'), `First tee · ${teeDate}`);
    set(caption.querySelector('span'), weekday ? `Official Cup competition begins ${weekday}.` : '');
  } else {
    set(caption.querySelector('strong'), '');
    set(caption.querySelector('span'), '');
  }
  tick(now);
  if (countdownTarget) {
    clock.title = `First tee: ${formatHomeDate(countdownTarget)} at ${formatItineraryTime(countdownTarget)} ET`;
  } else {
    clock.removeAttribute('title');
  }
  if (!today) {
    set(byId('editionLabel'), destination ? 'The 5th Hereford Cup' : 'Annual match play');
    const dateRange = formatHomeDateRange(tournament?.startsOn, tournament?.endsOn);
    const year = tournament?.editionYear;
    const title = destination ? 'Pinehurst' : tournament?.name || 'Hereford Cup';
    headline(byId('heroTitle'), title, destination ? String(year) : '');
    byId('heroTitle').classList.toggle('longTitle', !destination);
    set(byId('tripRange'), destination ? dateRange.replace(/, 2027$/, '') : dateRange);
    set(byId('tripRegion'), destination ? 'North Carolina' : '');
    byId('tripRegion').parentElement.hidden = !destination;
    document.querySelector('.meta').hidden = !dateRange;
    return state;
  }

  const label = formatHomeDate(state.today, { weekday: 'long', month: 'long', year: 'numeric' });
  set(document.querySelector('#nextTee .overline'), label.replace(/, (\d{4})$/, ' · $1'));
  const next = state.tee ?? state.next;
  const course = next?.event.title || (destination ? 'Pinehurst' : tournament.name);
  const split = /^(Pinehurst) (No\. \d+)$|^(The) (Cradle|Matchbox)$/.exec(course);
  headline(byId('course'), split ? split[1] || split[3] : course, split ? split[2] || split[4] : '');
  byId('course').classList.toggle('longTitle', course.length > 19);
  document.querySelector('.teetime').hidden = !next;
  if (next) {
    const range = next.end > next.start;
    const active = range && now >= next.start;
    const description = range ? (active ? 'Tee window' : 'Next tee window') : 'Next tee time';
    set(byId('nextLabel'), state.tee ? description : 'Up next');
    set(byId('nextWindow'), `${next.time} ET`);
    document.querySelector('.teetime use').setAttribute('href', state.tee ? '#flag' : '#clock');
  }
  const note = next?.event.publicDetails;
  set(byId('courseNote'), note && note !== 'Confirmed.' ? note : '');
  return state;
}
