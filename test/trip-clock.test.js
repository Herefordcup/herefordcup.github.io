import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupPublicSchedule } from '../src/home.js';

const tournament = { name: 'Hereford Cup 2027', editionYear: 2027, startsOn: '2027-03-18', endsOn: '2027-03-21' };
const events = [
  {
    title: 'The Matchbox',
    eventType: 'golf',
    startsAt: '2027-03-18T15:52:00Z',
    teeTimes: ['2027-03-18T15:52:00Z', '2027-03-18T20:32:00Z'],
  },
  {
    title: 'Tobacco Road',
    eventType: 'golf',
    startsAt: '2027-03-18T18:12:00Z',
    teeTimes: ['2027-03-18T18:12:00Z', '2027-03-18T18:24:00Z', '2027-03-18T18:36:00Z'],
  },
  {
    title: 'Pinehurst No. 3',
    eventType: 'golf',
    startsAt: '2027-03-19T12:00:00Z',
    endsAt: '2027-03-19T12:32:00Z',
    isCompetitive: true,
  },
  {
    title: 'Pinehurst No. 2',
    eventType: 'golf',
    startsAt: '2027-03-20T14:12:00Z',
    endsAt: '2027-03-20T14:48:00Z',
    isCompetitive: true,
  },
  { title: 'Long drive', eventType: 'activity', startsAt: '2027-03-20T19:30:00Z' },
  { title: 'The Cradle', eventType: 'golf', startsAt: '2027-03-20T21:20:00Z', endsAt: '2027-03-20T22:00:00Z' },
  { title: 'Dinner', eventType: 'meal', startsAt: '2027-03-21T00:00:00Z' },
  {
    title: 'Airport shuttle pickup',
    eventType: 'travel',
    timePrecision: 'approximate',
    startsAt: '2027-03-21T17:30:00Z',
  },
];
const groups = groupPublicSchedule({ events });

test('the published weekend opens on Pinehurst time, including across UTC midnight', async () => {
  const { tripClock } = await import('../src/trip-clock.js');
  const at = (date) => tripClock(tournament, groups, Date.parse(date));
  const before = at('2027-03-17T14:50:59Z');
  assert.equal(before.day, '2027-03-18');
  assert.equal(before.inTrip, false);
  assert.deepEqual(before.countdown, [1, 1, 1, 1]);
  const morning = at('2027-03-20T14:00:00Z');
  assert.equal(morning.day, '2027-03-20');
  assert.equal(morning.inTrip, true);
  assert.equal(morning.tee.event.title, 'Pinehurst No. 2');
  assert.equal(morning.tee.time, '10:12–10:48 AM');
  assert.equal(morning.next.event, events[3]);
  assert.equal(at('2027-03-20T14:22:00Z').tee.event.title, 'Pinehurst No. 2');
  assert.equal(at('2027-03-20T14:49:00Z').tee.event.title, 'The Cradle');
  assert.equal(at('2027-03-20T14:49:00Z').next.event.title, 'Long drive');
  assert.equal(at('2027-03-20T23:58:00Z').next.event.title, 'Dinner');
  assert.equal(at('2027-03-21T03:59:00Z').day, '2027-03-20');
  assert.equal(at('2027-03-21T04:00:00Z').day, '2027-03-21');
  assert.equal(at('2027-03-21T04:00:00Z').next.time, 'Around 1:30 PM');
  assert.equal(at('2027-03-21T04:00:00Z').tee, null);
});

test('discrete starts interleave; expired, TBD and non-golf starts do not become tee times', async () => {
  const { tripClock } = await import('../src/trip-clock.js');
  for (const [now, label] of [
    ['18:14', '2:24 PM'],
    ['18:25', '2:36 PM'],
    ['19:33', '4:32 PM'],
    ['21:00', null],
  ]) {
    const state = tripClock(tournament, groups, Date.parse(`2027-03-18T${now}:00Z`));
    assert.equal(state.tee?.time ?? null, label);
  }
  const tbd = groupPublicSchedule({ events: [{ ...events[3], timePrecision: 'tbd' }] });
  assert.equal(tripClock(tournament, tbd, Date.parse('2027-03-20T11:00:00Z')).tee, null);
  assert.equal(tripClock(tournament, tbd, Date.parse('2027-02-01T00:00:00Z')).countdown, null);
  assert.equal(tripClock(tournament, [], Date.now()).day, null);
});
