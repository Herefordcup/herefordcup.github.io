import { isMatchComplete } from './scoring.js';
import { readSheet } from './friday-tee-sheet-model.js?v=cup-rules-2027-1';

// A read-only view for Home and Cup. Never install these rows in the scorecard's
// assignments, rounds or segment bindings; Play verifies those independently.
export function initialCupResults(matches, segments) {
  return new Map(matches.map(m =>
    [m.id, { ...m, match_segments:segments.filter(s => s.match_id === m.id).map(s => ({...s})) }]));
}

const status = s => ['scheduled','live','final','cancelled'].includes(s);
const formats = new Set(['singles','fourball','foursomes','scramble','shamble','chapman']);
const id = value => typeof value === 'string' && value.length > 0;
const inRange = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const sameNine = (a,b) => a.id === b.id && a.match_id === b.match_id && a.start_hole === b.start_hole && a.end_hole === b.end_hole && a.format === b.format;

function validResult(row, edition, previous, receipt, owners) {
  if (!id(row?.id) || row.tournament_id !== edition || !status(row.status) || !Array.isArray(row.match_segments)
      || !formats.has(row.format) || typeof row.name !== 'string' || (row.starts_at !== null && !Number.isFinite(Date.parse(row.starts_at)))) return false;
  const nines = row.match_segments;
  if (!nines.length && (previous?.match_segments.length || receipt)) return false;
  const holes = new Set(), ids = new Set();
  for (const s of nines) {
    if (!id(s?.id) || ids.has(s.id) || s.match_id !== row.id || owners.get(s.id) !== row.id || !formats.has(s.format) || !status(s.status)
        || !inRange(s.start_hole,1,18) || !inRange(s.end_hole,s.start_hole,18)) return false;
    ids.add(s.id);
    for (let h=s.start_hole; h<=s.end_hole; h++) { if (holes.has(h)) return false; holes.add(h); }
    const length = s.end_hole-s.start_hole+1;
    if (!inRange(s.holes_played,0,length) || !inRange(s.differential,-s.holes_played,s.holes_played) || !Number.isFinite(s.point_value) || s.point_value < 0) return false;
    if (row.status === 'final' && s.status !== 'final') return false;
    if (s.status === 'final' && (s.format === 'scramble'
      ? s.holes_played !== length || Math.abs(s.differential) !== 1 // Texas stores the awarded side, not a match-play margin.
      : !isMatchComplete({differential:s.differential, holesPlayed:s.holes_played},length))) return false;
  }
  // Only a receipt or a previously finalized nine pins its identity. An unplayed
  // plan may legitimately be rebuilt (even played to completion) between visits.
  for (const expected of [receipt,previous]) {
    if (!expected) continue;
    const final = expected.status === 'final';
    const pinned = final ? expected.match_segments : expected.match_segments.filter(s => s.status === 'final');
    if (!pinned.length && !final) continue;
    if (expected.id !== row.id || expected.tournament_id !== edition || expected.cup_tee_id !== row.cup_tee_id || expected.course_id !== row.course_id
        || (final && (row.status !== 'final' || nines.length !== pinned.length))) return false;
    if (!pinned.every(s => nines.some(n => sameNine(s,n) && n.status === 'final' && (n.format === 'scramble' || n.point_value === s.point_value)))) return false;
  }
  return true;
}

// Read the edition, not the tee-bound cards (or just the cards present at login).
// Exact count makes a truncated projection unavailable instead of a partial total.
export async function readCupResults(client, edition, previous, receipts) {
  const {data, error, count} = await client.from('matches').select(`id,tournament_id,name,starts_at,format,course_id,cup_tee_id,status,cup_texas_started,
    match_segments(id,match_id,status,start_hole,end_hole,format,scoring_mode,handicap_allowance,match_stroke_cap,differential,holes_played,point_value)`,
    {count:'exact'}).eq('tournament_id',edition);
  if (error || !Array.isArray(data)) throw new Error('Cup results could not be verified.');
  const rows = new Map(previous), unavailable = new Set([...previous.keys(), ...receipts.keys()]);

  // A segment can be replaced, but never moved to another match. Reject both
  // ambiguous new claims, or only the impostor if the parent is already known.
  const counts = new Map(), owners = new Map();
  for (const m of data) {
    if (!id(m?.id)) continue;
    counts.set(m.id,(counts.get(m.id) ?? 0)+1);
    if (m.tournament_id !== edition || !Array.isArray(m.match_segments)) continue;
    for (const s of m.match_segments) if (s?.match_id === m.id) {
      owners.set(s.id,owners.has(s.id) && owners.get(s.id) !== m.id ? null : m.id);
    }
  }
  for (const m of [...previous.values(), ...receipts.values()]) for (const s of m.match_segments) owners.set(s.id,m.id);
  let accepted = 0;
  for (const row of data) {
    const key = row?.id, old = previous.get(key);
    if (counts.get(key) !== 1 || !validResult(row,edition,old,receipts.get(key),owners)) continue;
    const samePlan = old && old.course_id === row.course_id && row.match_segments.length === old.match_segments.length
      && row.match_segments.every(s => old.match_segments.some(n => sameNine(n,s)));
    // Keep known display names only for the same lineup. A new nine isn't an
    // assignment to any of the players in the nine it replaced.
    rows.set(key, { ...row, courses:old?.course_id === row.course_id ? old?.courses : null, match_players:samePlan ? old.match_players : [],
      match_segments:row.match_segments.map(s => ({ ...s, match_segment_players:old?.match_segments.find(n => sameNine(n,s))?.match_segment_players }))
        .sort((a,b) => a.start_hole-b.start_hole) });
    unavailable.delete(key); accepted++;
  }
  return { rows, unavailable, complete:accepted === data.length && accepted === count && !unavailable.size };
}

// Match the Cup roster's privacy fallback even for frozen pairing names.
export function cupPlayerName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  return name && !/@|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/i.test(name) ? name : 'Player';
}

// These are display rows, never match_segments. The immutable sheet supplies
// the tee times and identities; the native cards supply names and results.
export async function readCupFriday(client, edition) {
  const receipt = await client.rpc('get_friday_tee_sheet', {target_tournament_id:edition});
  if (receipt.error) throw new Error('Friday sheet unavailable');
  const sheet = readSheet(receipt.data,edition);
  if (!sheet) return;
  const texas = new Map(sheet.groups.filter(g => g.kind === 'texas').map(g => [g.card_id,g]));
  const slots = sheet.groups.filter(g => g.kind === 'pairs');
  return { texas, readPairs:() => readPairResults(client,edition,slots) };
}

async function readPairResults(client, edition, slots) {
  // The opening hole tells us a side has posted even before both scores are
  // in. No gross scores, reporters or full scorecards are needed for the list.
  const {data,error} = await client.from('pair_scramble_matches').select(`id,tournament_id,course_id,tee_id,roster,
    pair_scramble_nines(match_id,nine,played,lead,settled),pair_scramble_scores(hole)`)
    .eq('tournament_id',edition).in('id',slots.map(g => g.card_id)).in('pair_scramble_scores.hole',[1,10]);
  if (error || !Array.isArray(data) || data.length !== slots.length) throw new Error('Friday results incomplete');
  const cards = new Map(data.map(m => [m.id,m]));
  return slots.map(slot => {
    const m = cards.get(slot.card_id), roster = m?.roster;
    if (m?.tournament_id !== edition || m.course_id !== slot.course_id || m.tee_id !== slot.tee_id
      || !Array.isArray(roster) || roster.length !== 4 || ![...slot.blue,...slot.white].every((id,i) =>
        roster[i]?.user_id === id && roster[i].side === (i < 2 ? 'cardinal' : 'silver'))
      || !Array.isArray(m.pair_scramble_nines) || m.pair_scramble_nines.length !== 2 || !Array.isArray(m.pair_scramble_scores)) {
      throw new Error('Friday assignment changed');
    }
    const nines = [1,2].map(number => {
      const n = m.pair_scramble_nines.find(row => row.nine === number);
      const started = m.pair_scramble_scores.some(h => h.hole === (number === 1 ? 1 : 10));
      if (n?.match_id !== m.id || !inRange(n.played,0,9) || !inRange(n.lead,-n.played,n.played) || (n.played && !started)
          || n.settled !== isMatchComplete({differential:n.lead,holesPlayed:n.played},9)) throw new Error('Friday result unavailable');
      return { number, started, settled:n.settled, differential:n.lead, holesPlayed:n.played };
    });
    const names = side => roster.filter(p => p.side === side).map(p => cupPlayerName(p.name)).join(' & ');
    return { format:'pair_scramble', name:'2v2 Scramble', starts_at:slot.starts_at, course:slot.course_name, tee:slot.tee_name,
      blue:names('cardinal'), white:names('silver'), nines,
      status:nines.every(n => n.settled) ? 'final' : nines.some(n => n.started) ? 'live' : 'scheduled' };
  });
}

// As in the official public totals, consume the stored final award. For Texas
// this is already the squad's net-stroke-play award, not a head-to-head result.
// Pair/skills awards still come exclusively from get_competition_totals.
export function nativeCupPoints(matches) {
  const total = {cardinal:0,silver:0};
  for (const match of matches) {
    if (match.status === 'cancelled') continue;
    for (const s of match.match_segments) if (s.status === 'final') {
      if (s.differential > 0) total.cardinal += s.point_value;
      else if (s.differential < 0) total.silver += s.point_value;
      else { total.cardinal += s.point_value/2; total.silver += s.point_value/2; }
    }
  }
  return total;
}
