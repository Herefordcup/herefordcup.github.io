import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveSegmentResult } from '../src/match-results.js';
import { scoreMatchHole, scoreIndividualHoleForSegment } from '../src/golf.js';

const segment = (first, last, blue, white) => ({
  match_id: 'card', start_hole: first, end_hole: last, format: 'singles', scoring_mode: 'net',
  handicap_allowance: 100, match_stroke_cap: 1,
  match_segment_players: [{ side: 'cardinal', user_id: blue }, { side: 'silver', user_id: white }],
});
// Back-nine SIs are 2,4,...,18, not a second run from 1 to 9.
const holes = Array.from({ length: 18 }, (_, i) => ({ hole_number: i + 1, stroke_index: i < 9 ? 2 * i + 1 : 2 * (i - 8) }));
const round = (user_id, course_handicap, gross_score) => ({ user_id, match_id: 'card', course_handicap,
  tees: { holes }, scores: holes.map(({ hole_number }) => ({ hole_number, gross_score })) });

test('the actual segment scorer caps only received match strokes and changes baseline at the turn', () => {
  const rounds = [round('higher', 38, 5), round('plus', -2, 4), round('second', 34, 5)];
  const front = segment(1, 9, 'higher', 'plus');
  const back = segment(10, 18, 'higher', 'second');
  const score = segment => deriveSegmentResult({ segment, rounds });
  assert.deepEqual(score(front), { mode: 'automatic', differential: 0, holes_played: 9, label: 'Match Halved' });
  assert.deepEqual(score(back), { mode: 'automatic', differential: 2, holes_played: 8, label: 'Blue wins 2 & 1' });
  assert.equal(score({ ...front, match_stroke_cap: null }).label, 'Blue wins 5 & 4');
  assert.equal(score({ ...front, scoring_mode: 'gross' }).label, 'White wins 5 & 4');
  assert.equal(scoreIndividualHoleForSegment({ grossScore: 5, courseHandicap: 38, strokeIndex: 1, segment: front }), 2);
});

test('Best Ball rounds the four 90% handicaps before subtracting the low player and taking the side minimum', () => {
  const players = [
    { team: 'cardinal', gross: 8, courseHandicap: -5 }, { team: 'cardinal', gross: 6, courseHandicap: 41 },
    { team: 'silver', gross: 5, courseHandicap: 0 }, { team: 'silver', gross: 8, courseHandicap: 12 },
  ];
  const score = strokeIndex => scoreMatchHole({ players, strokeIndex, format: 'fourball', scoringMode: 'net', handicapAllowance: 90, matchStrokeCap: 1 });
  assert.deepEqual(score(4), { winner: 'silver', cardinal: 5, silver: 4 });
  assert.deepEqual(score(5), { winner: 'halve', cardinal: 5, silver: 5 });
});

test('a saved result wins over a different recomputation; an unplayed preview needs the entire nine’s handicap facts', () => {
  const front = segment(1,9,'plus','low');
  const rounds = [round('plus',-2,3), round('low',2,6)];
  const result = s => deriveSegmentResult({segment:s, rounds});
  assert.equal(result({...front,status:'final',differential:0,holes_played:9}).label, 'Match Halved');
  assert.equal(result({...front,handicap_allowance:null}).mode, 'waiting');
  // The missing SI is after an apparent early win. The authoritative scorer still needs it.
  rounds[1].tees = { holes: structuredClone(holes) };
  rounds[1].tees.holes[8].stroke_index = null;
  assert.equal(result(front).mode,'waiting');
});

test('low vs plus Singles uses the difference, not personal plus give-backs, on the full SI scale', () => {
  const players = [{team:'cardinal',courseHandicap:-2,gross:4},{team:'silver',courseHandicap:2,gross:4}];
  const score = strokeIndex => scoreMatchHole({format:'singles',scoringMode:'net',matchStrokeCap:1,players,strokeIndex});
  assert.equal(score(4).silver,3); assert.equal(score(5).silver,4);
  assert.equal(score(18).cardinal,4);
  assert.equal(scoreIndividualHoleForSegment({grossScore:4,strokeIndex:18,courseHandicap:-2,segment:segment(10,18,'plus','low')}),5);
});
