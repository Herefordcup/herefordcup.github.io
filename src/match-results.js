import { matchStrokesForHole, relativePlayingHandicaps, scoreMatchHole } from './golf.js?v=cup-rules-2027-1';
import { formatMatchStatus, isMatchComplete } from './scoring.js';

const AUTOMATIC_FORMATS = new Set(['singles', 'fourball']);
const WAITING_REASON = 'All assigned players must submit every score for this segment.';

function roundForPlayer(rounds, matchId, userId) {
  const matches = rounds.filter(round => round.match_id === matchId && round.user_id === userId);
  return matches.length === 1 ? matches[0] : null;
}

function scoreForHole(round, holeNumber) {
  return round.scores?.find(score => Number(score.hole_number) === holeNumber) ?? null;
}


export function matchStrokeRule(segment) {
  return segment.match_stroke_cap === 1 && segment.scoring_mode === 'net' && AUTOMATIC_FORMATS.has(segment.format)
    ? 'Match strokes: play off the lowest playing handicap on this nine, using the full 18-hole stroke indexes. Maximum one stroke per hole.' : '';
}

function assignedPlayerRounds(segment, rounds) {
  const assignments = segment.match_segment_players ?? [];
  const perSide = segment.format === 'singles' ? 1 : 2;
  if (assignments.length !== 2 * perSide || new Set(assignments.map(p => p.user_id)).size !== assignments.length
    || ['cardinal','silver'].some(side => assignments.filter(p => p.side === side).length !== perSide)) return null;
  const lineup = assignments.map(assignment => ({ assignment, round: roundForPlayer(rounds, segment.match_id, assignment.user_id) }));
  return lineup.every(p => p.round) ? lineup : null;
}

const finiteNumber = n => (typeof n === 'number' || typeof n === 'string' && n.trim() !== '') && Number.isFinite(Number(n));
const validAllowance = n => finiteNumber(n) && Number(n) >= 0 && Number(n) <= 100;
const validIndex = i => finiteNumber(i) && Number.isInteger(Number(i)) && Number(i) >= 1 && Number(i) <= 18;

// Validate the full segment even if a run of early wins would close the match.
function segmentIndexes(segment, geometry) {
  const indexes = new Map();
  for (let hole = Number(segment.start_hole); hole <= Number(segment.end_hole); hole++) {
    const raw = geometry.map(holes => holes?.find(h => Number(h.hole_number) === hole)?.stroke_index);
    if (!raw.every(validIndex)) return { reason: 'Net results require a valid stroke index from 1 through 18 for every assigned round.' };
    if (new Set(raw.map(Number)).size !== 1) return { reason: 'Net results require matching hole stroke indexes for every submitted round.' };
    indexes.set(hole, Number(raw[0]));
  }
  return { indexes };
}

// Player Play may read the other assigned rounds' frozen handicaps, not their scorecards.
// No player profile, hypothetical tee, or missing opponent is a substitute for that round.
export function playerMatchStrokes(segment, userId, rounds, tees) {
  if (!matchStrokeRule(segment)) return null;
  const lineup = assignedPlayerRounds(segment, rounds);
  if (!lineup || !lineup.every(p => finiteNumber(p.round.course_handicap))) return null;
  const mine = lineup.findIndex(p => p.assignment.user_id === userId);
  if (mine < 0 || !validAllowance(segment.handicap_allowance)) return null;
  const playing = relativePlayingHandicaps(lineup.map(p => p.round.course_handicap), segment.handicap_allowance)[mine];
  const geometry = lineup.map(p => tees.find(t => t.id === p.round.tee_id)?.holes);
  const { indexes } = segmentIndexes(segment, geometry);
  return indexes ? new Map(Array.from(indexes, ([hole, si]) => [hole, matchStrokesForHole(playing, si, segment.match_stroke_cap)])) : null;
}

export function deriveSegmentResult({ segment, rounds }) {
  if (segment.format === 'scramble') {
    if (segment.status !== 'final') {
      return {
        mode: 'waiting',
        reason: 'Waiting for the shared Texas Scramble scorecard and tee-shot requirements.',
      };
    }
    const points = Number(segment.point_value);
    return {
      mode: 'automatic',
      differential: Number(segment.differential),
      holes_played: Number(segment.holes_played),
      label: `${Number(segment.differential) > 0 ? 'Blue' : 'White'} earns ${points} Cup point${points === 1 ? '' : 's'}`,
    };
  }

  if (segment.entry_mode === 'hole_outcomes' || segment.status === 'final' && AUTOMATIC_FORMATS.has(segment.format)) {
    if (segment.status !== 'final') {
      return {
        mode: 'waiting',
        reason: 'Waiting for the assigned players to record the required hole outcomes.',
      };
    }
    const differential = Number(segment.differential);
    const holesPlayed = Number(segment.holes_played);
    const totalHoles = Number(segment.end_hole) - Number(segment.start_hole) + 1;
    return {
      mode: 'automatic',
      differential,
      holes_played: holesPlayed,
      label: formatMatchStatus({ differential, holesPlayed }, totalHoles),
    };
  }

  if (!AUTOMATIC_FORMATS.has(segment.format)) {
    return {
      mode: 'manual',
      reason: 'This team-score format still requires an administrator-entered match-play result.',
    };
  }

  const assignedRounds = assignedPlayerRounds(segment, rounds);
  if (!assignedRounds) {
    return { mode: 'waiting', reason: WAITING_REASON };
  }
  if (segment.scoring_mode === 'net' && assignedRounds.some(({ round }) => !finiteNumber(round.course_handicap))) {
    return {
      mode: 'waiting',
      reason: 'Net results require a finite course handicap for every assigned round.',
    };
  }

  if (segment.scoring_mode === 'net' && !validAllowance(segment.handicap_allowance)) {
    return { mode: 'waiting', reason: 'Net results require a recorded handicap allowance.' };
  }
  for (let holeNumber = Number(segment.start_hole); holeNumber <= Number(segment.end_hole); holeNumber += 1) {
    if (assignedRounds.some(item => !scoreForHole(item.round, holeNumber))) {
      return { mode: 'waiting', reason: WAITING_REASON };
    }
  }

  const totalHoles = Number(segment.end_hole) - Number(segment.start_hole) + 1;
  let differential = 0;
  let holesPlayed = 0;
  const net = segment.scoring_mode === 'net';
  const { indexes, reason } = net ? segmentIndexes(segment, assignedRounds.map(p => p.round.tees?.holes)) : {};
  if (reason) return { mode: 'waiting', reason };
  for (let holeNumber = Number(segment.start_hole); holeNumber <= Number(segment.end_hole); holeNumber += 1) {
    const result = scoreMatchHole({
      format: segment.format,
      scoringMode: segment.scoring_mode,
      strokeIndex: net ? indexes.get(holeNumber) : holeNumber,
      handicapAllowance: segment.handicap_allowance ?? 100,
      matchStrokeCap: segment.match_stroke_cap,
      players: assignedRounds.map(({ assignment, round }) => ({
        team: assignment.side,
        gross: Number(scoreForHole(round, holeNumber).gross_score),
        courseHandicap: Number(round.course_handicap),
      })),
    });
    differential += result.winner === 'cardinal' ? 1 : result.winner === 'silver' ? -1 : 0;
    holesPlayed += 1;
    if (isMatchComplete({ differential, holesPlayed }, totalHoles)) break;
  }

  return {
    mode: 'automatic',
    differential,
    holes_played: holesPlayed,
    label: formatMatchStatus({ differential, holesPlayed }, totalHoles),
  };
}
