import test from 'node:test';
import assert from 'node:assert/strict';

const calendar = () => import('../src/itinerary-calendar.js');
const dinner = {
  title: 'Dinner at The Deuce', eventType: 'meal', startsAt: '2027-03-18T20:00:00-04:00',
  notes: 'Private travel note', booking: 'confidential', players: ['Another golfer'],
};

test('one calendar download preserves the Eastern instant across midnight and excludes private data', async () => {
  const { calendarOptions, calendarFile } = await calendar();
  const [entry] = calendarOptions(dinner, '1 Carolina Vista Drive, Pinehurst, NC');
  const file = calendarFile(entry, new Date('2027-01-02T00:01:02Z'));
  assert.match(file, /^BEGIN:VCALENDAR\r\nVERSION:2.0\r\n/);
  assert.match(file, /\r\nDTSTAMP:20270102T000102Z\r\n/);
  assert.match(file, /\r\nDTSTART:20270319T000000Z\r\n/);
  assert.match(file, /SUMMARY:Hereford Cup · Dinner at The Deuce\r\n/);
  assert.match(file, /LOCATION:1 Carolina Vista Drive\\, Pinehurst\\, NC\r\n/);
  assert.match(file, /END:VEVENT\r\nEND:VCALENDAR\r\n$/);
  assert.doesNotMatch(file, /Private travel note|confidential|Another golfer|ATTENDEE|ORGANIZER|DTEND|RRULE/);
  const uid = text => text.match(/^UID:(.+)$/m)[1];
  assert.equal(uid(file),uid(calendarFile(entry)));
});

test('calendar text stays one RFC 5545 event, even with punctuation, non-ASCII and line breaks', async () => {
  const {calendarOptions,calendarFile} = await calendar();
  const title = 'Dinner, quiz; café \\ 🍷'.repeat(6) + '\r\nATTENDEE:fake';
  const file = calendarFile(calendarOptions({ ...dinner, title })[0]);
  const lines = file.split('\r\n');
  assert.ok(lines.every(line => Buffer.byteLength(line) <= 75));
  assert.equal(lines.filter(l => l === 'BEGIN:VEVENT').length, 1);
  assert.ok(!lines.some(l => l.startsWith('ATTENDEE:')));
  const full = file.replaceAll('\r\n ', '');
  assert.ok(full.includes('Dinner\\, quiz\\; café \\\\ 🍷'.repeat(6)));
  assert.doesNotMatch(full,/�/);
});

test('each optional tee time is a separate choice, not the parent timestamp or a booking', async () => {
  const { calendarOptions, calendarFile } = await calendar();
  const teeTimes = ['2027-03-18T18:12:00Z', '2027-03-18T18:24:00Z', '2027-03-18T18:36:00Z'];
  const slots = calendarOptions({title:'Tobacco Road',eventType:'golf',startsAt:'2027-03-18T12:30:00Z',teeTimes});
  assert.deepEqual(slots.map(e => e.start), teeTimes);
  assert.equal(new Set(slots.map(s=>calendarFile(s).match(/^UID:(.+)$/m)[1])).size,3);
  assert.ok(slots.every(s=>!s.end && !/assigned|booked/i.test(s.title)));
  assert.doesNotMatch(calendarFile(slots[1]), /T181200Z|T183600Z|T123000Z/);
});

test('time precision survives export: a window is not an assigned round, approximate stays approximate, TBD has no export', async () => {
  const { calendarOptions, calendarFile } = await calendar();
  const golf = {title:'Pinehurst No. 3',eventType:'golf',startsAt:'2027-03-19T12:00:00Z',endsAt:'2027-03-19T12:32:00Z'};
  const [window] = calendarOptions(golf);
  assert.match(window.title, /tee window/i);
  assert.match(calendarFile(window), /DTSTART:20270319T120000Z\r\nDTEND:20270319T123200Z/);
  assert.match(calendarOptions({...dinner, timePrecision:'approximate'})[0].title, /approx/i);
  for (const event of [{...golf,timePrecision:'tbd'}, {...dinner,startsAt:'TBD'}, {...golf,teeTimes:['not a time']},
    {...dinner, startsAt:'2027-03-18'}, {...dinner, startsAt:'2027-03-18T20:00:00'}, {...dinner,title:''}]) {
    assert.deepEqual(calendarOptions(event), []);
  }
});

test('Google Calendar opens a draft with only the chosen start, published end and location', async () => {
  const { calendarOptions, googleCalendarUrl } = await calendar();
  const [copy] = calendarOptions({ ...dinner, title: 'Dinner & drinks', endsAt: '2027-03-19T01:00:00Z' }, 'Pinehurst, NC');
  const link = new URL(googleCalendarUrl(copy));
  assert.equal(link.origin + link.pathname, 'https://calendar.google.com/calendar/r/eventedit');
  assert.deepEqual(Object.fromEntries(link.searchParams), {
    action: 'TEMPLATE', text: 'Hereford Cup · Dinner & drinks',
    dates: '20270319T000000Z/20270319T010000Z', location: 'Pinehurst, NC',
  });
  const point = new URL(googleCalendarUrl(calendarOptions(dinner)[0]));
  assert.equal(point.searchParams.get('dates'), '20270319T000000Z/20270319T000000Z');
  assert.ok(!point.searchParams.has('location'));
});
