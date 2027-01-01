import { formatHomeDate, formatItineraryTime, groupPublicSchedule } from './home.js?v=itinerary-1';
import { firstItineraryStart, teeTimeColumn } from './itinerary-tee-times.js?v=itinerary-tee-times-1';
import { addEventTools, dayTools } from './itinerary-tools.js?v=itinerary-tools-1';
import { itineraryDay, itineraryDayLabel } from './trip-clock.js?v=pinehurst-days-1';

function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function eventCard(event, tournament, calendarStarts) {
  const card = node('article', 'itinerary-card');
  const timed = event.time_precision !== 'tbd';
  const teeColumn = teeTimeColumn(event.title, event.tee_times);
  const time = teeColumn ?? node(timed ? 'time' : 'span', 'itinerary-time',
    formatItineraryTime(event.starts_at, event.ends_at, event.time_precision));
  if (!teeColumn && timed) time.dateTime = event.starts_at;

  const details = node('div', 'itinerary-details');
  details.append(node('strong', '', event.title));
  const type = event.event_type?.replace(/^./, first => first.toUpperCase());
  const course = (teeColumn && event.tee_course_label) || event.courses?.name;
  const context = [type, course].filter(Boolean).join(' · ');
  if (context) details.append(node('span', '', context));
  if (event.public_details) details.append(node('span', '', event.public_details));
  // Booking notes are not part of a player's published tee sheet.
  if (!teeColumn && event.notes && event.notes !== event.public_details) details.append(node('span', '', event.notes));

  card.append(time, details, node('span', event.is_competitive ? 'event-badge competitive' : 'event-badge',
    event.is_competitive ? 'Cup event' : 'Itinerary'));
  // The tools get no member notes, profile, group names or booking data.
  if (!event.status || event.status === 'scheduled') {
    const lookup = calendarStarts && event.course_id && event.tournament_id === tournament?.id
      ? (start, end) => calendarStarts(event.course_id, start, end) : null;
    addEventTools(card, {
      title: event.title, eventType: event.event_type, startsAt: event.starts_at, endsAt: event.ends_at,
      timePrecision: event.time_precision, teeTimes: event.tee_times,
    }, tournament, lookup);
  }
  return card;
}

export function renderMemberItinerary(container, events, tournament, calendarStarts) {
  // Reuse the public schedule's tournament-timezone grouping, not its data feed.
  const days = groupPublicSchedule({ events: events.map(event => ({ ...event,
    startsAt: firstItineraryStart(event.tee_times, event.starts_at),
  })) });
  if (!days.length) {
    container.replaceChildren(node('p', 'empty-panel', 'The itinerary has not been published yet.'));
    return;
  }

  const tablist = node('div', 'session-tabs');
  tablist.setAttribute('role', 'tablist');
  tablist.setAttribute('aria-label', 'Itinerary days');
  const panels = days.map(({ date, items }, index) => {
    const tab = node('button');
    tab.type = 'button';
    tab.id = `member-day-${date}`;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', `${tab.id}-panel`);
    const label = itineraryDayLabel(tournament, date, index);
    tab.append(node('span', '', label), document.createTextNode(formatHomeDate(date, { weekday: 'short' })));
    tab.addEventListener('click', () => select(index));
    tab.addEventListener('keydown', event => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      let next;
      switch (event.key) {
        case 'ArrowRight': next = (index + 1) % days.length; break;
        case 'ArrowLeft': next = (index + days.length - 1) % days.length; break;
        case 'Home': next = 0; break;
        case 'End': next = days.length - 1; break;
        default: return;
      }
      event.preventDefault();
      select(next);
      tablist.children[next].focus();
    });
    tablist.append(tab);

    const panel = node('div');
    panel.id = `${tab.id}-panel`;
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', tab.id);
    panel.tabIndex = 0;
    const cards = node('div', 'match-list');
    cards.append(...items.map(({ data }) => eventCard(data, tournament, calendarStarts)));
    panel.append(dayTools(date), cards);
    return panel;
  });

  function select(index) {
    panels.forEach((panel, i) => {
      const tab = tablist.children[i];
      tab.setAttribute('aria-selected', String(i === index));
      tab.tabIndex = i === index ? 0 : -1;
      panel.hidden = i !== index;
    });
  }
  const landing = itineraryDay(days);
  select(days.findIndex(group => group.date === landing));
  container.replaceChildren(tablist, ...panels);
}
