import { isCup2027 } from './cup-2027-rules.js?v=cup-rules-2027-1';

const allowances = new Map([['singles', 100], ['fourball', 90]]);
export const cupPlanHelp = 'One point per nine; tied nines split ½–½. Remove a nine for a nine-hole card. In Singles (100%), keep one player and change their opponent at the turn. Best Ball (Four-Ball) uses 90%. Play off the lowest playing handicap in each matchup using the 18-hole stroke indexes, with at most one stroke per hole.';

// A saved legacy plan must open as played, even in this edition.
export function cupPlanApplies(tournament, match) {
  return isCup2027(tournament) && (!match || match.match_segments.some(s => s.match_stroke_cap === 1));
}

export function newCupNine(startHole) {
  return { start_hole: startHole, end_hole: startHole + 8, format: 'singles', point_value: 1, handicap_allowance: 100 };
}

export function singleNineBounds(tournament, segments) {
  if (!isCup2027(tournament) || segments.length !== 1) return undefined;
  const { startHole, endHole } = segments[0];
  return isRegulationNine(startHole, endHole) ? { startHole, endHole } : undefined;
}

function isRegulationNine(start, end) {
  return (start === 1 || start === 10) && end === start + 8;
}

// Change only this segment's rule-controlled fields. Keep custom Foursomes settings,
// lineups and every other form control intact when moving between formats.
export function bindCupNine(card, suggestedStart) {
  const fields = card.elements;
  fields.format.querySelector('[value="fourball"]').textContent = 'Best Ball (Four-Ball)';
  const start = [1, 10].includes(Number(fields.startHole.value)) ? Number(fields.startHole.value) : suggestedStart;
  for (const [field, value] of [[fields.startHole, start], [fields.endHole, start + 8], [fields.pointValue, 1]]) {
    field.value = value;
    field.readOnly = true;
  }
  let custom;
  function sync() {
    const allowance = allowances.get(fields.format.value);
    if (allowance !== undefined) {
      custom ??= [fields.scoringMode.value, fields.handicapAllowance.value];
      fields.scoringMode.value = 'net';
      fields.handicapAllowance.value = allowance;
    } else if (custom) {
      [fields.scoringMode.value, fields.handicapAllowance.value] = custom;
      custom = null;
    }
    fields.scoringMode.disabled = fields.handicapAllowance.readOnly = allowance !== undefined;
  }
  fields.format.addEventListener('change', sync);
  sync();
}

export function cupNineError(segments) {
  for (const s of segments) {
    const allowance = allowances.get(s.format);
    if (!isRegulationNine(s.startHole, s.endHole)) return 'Use a separate regulation nine (1–9 or 10–18) for each match.';
    if (s.pointValue !== 1) return 'Each head-to-head nine is worth one Cup point.';
    if (allowance !== undefined && (s.scoringMode !== 'net' || s.handicapAllowance !== allowance)) {
      return `Use net scoring and a ${allowance}% handicap allowance for ${s.format === 'singles' ? 'Singles' : 'Best Ball'}.`;
    }
  }
  const front = segments.find(s => s.format === 'singles' && s.startHole === 1);
  const back = segments.find(s => s.format === 'singles' && s.startHole === 10);
  if (front?.players.length === 2 && back?.players.length === 2) {
    const returning = front.players.filter(p => back.players.some(other => other.userId === p.userId));
    if (returning.length !== 1 || !back.players.some(p => p.userId === returning[0].userId && p.side === returning[0].side)) {
      return 'Keep one returning player on the same side and choose a different opponent for back-nine Singles.';
    }
  }
  return '';
}
