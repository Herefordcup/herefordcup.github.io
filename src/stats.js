import { isCup2027 } from './cup-2027-rules.js?v=cup-rules-2027-1';

const easternDay = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York' });
const singlesWindowMs = 40 * 60_000; // Full 07:30–08:10 spread on the 2027 itinerary (040).

// A two-nine Singles card follows one golfer for 18 holes. Identify the two
// opponents from the saved sides, not from today's roster or the match name.
function singlesRotation(nines, rows) {
  if (nines.length !== 2) return;
  const [front, back] = [1, 10].map(start => nines.find(s => s.start_hole === start && s.end_hole === start + 8));
  if (!front?.id || !back?.id || front.id === back.id) return;
  if ([front, back].some(s => s.status !== 'final' || s.format !== 'singles'
    || s.entry_mode !== 'individual_scores' || s.match_segment_players?.length !== 2)) return;

  const player = (nine, side) => nine.match_segment_players.find(p => p.side === side)?.user_id;
  const fixedSide = ['cardinal', 'silver'].find(side => player(front, side) === player(back, side));
  if (!fixedSide) return;
  const other = fixedSide === 'cardinal' ? 'silver' : 'cardinal';
  const anchor = player(front, fixedSide), first = player(front, other), last = player(back, other);
  if (!anchor || !first || !last || new Set([anchor, first, last]).size !== 3) return;

  // A confirmed pickup excludes both participants' rounds on this card. Only
  // the opponent on the other nine can still have an official score here.
  const round = (id, holes) => rows.find(row => row.user_id === id && row.holes_played === holes);
  const frontRound = round(first, 9), backRound = round(last, 9);
  const pickups = nines.filter(s => s.cup_pickup_confirmed === true);
  if (pickups.length) {
    if (pickups.length !== 1 || rows.length !== 1 || !(pickups[0] === front ? backRound : frontRound)) return;
  } else if (rows.length !== 3 || !round(anchor, 18) || !frontRound || !backRound) return;
  return { fixedSide, anchor, first, last, frontRound, backRound };
}

// Display only. The official view remains one row per player and match, with
// complete individual scores, even if a nine was clinched before its last hole.
export function statisticsByOuting({ tournament, matches = [], segments = [], statistics = [] }) {
  if (!isCup2027(tournament) || !tournament.id) return statistics;
  const rotations = new Map(), roundUses = new Map();
  for (const match of matches) {
    // Only bound cards guarantee the actual round tee equals the match tee.
    if (!match.id || match.tournament_id !== tournament.id || match.status !== 'final' || match.format !== 'singles'
      || !match.course_id || !match.cup_tee_id) continue;
    const instant = match.starts_at;
    if (!(instant instanceof Date) && !/(Z|[+-]\d{2}:\d{2})$/i.test(instant)) continue;
    const start = new Date(instant).getTime();
    if (!Number.isFinite(start)) continue;
    const rows = statistics.filter(r => r.match_id === match.id && r.tournament_id === tournament.id);
    const card = singlesRotation(segments.filter(s => s.match_id === match.id), rows);
    if (!card) continue;
    // A source ID shared across visits disqualifies both, regardless of input order.
    for (const { round_id } of rows) roundUses.set(round_id, (roundUses.get(round_id) ?? 0) + 1);
    // Both cards must exchange the exact same pair. Tee slots and labels can differ.
    const key = JSON.stringify([match.course_id, match.cup_tee_id, easternDay.format(start),
      card.fixedSide, ...[card.first, card.last].sort()]);
    if (!rotations.has(key)) rotations.set(key, []);
    rotations.get(key).push({ ...card, start, rows });
  }

  // Check both directions before consuming any rows: one card's only option may have two.
  const partners = new Map();
  for (const cards of rotations.values()) {
    for (const a of cards) {
      const candidates = cards.filter(b => Math.abs(a.start - b.start) <= singlesWindowMs
        && a.anchor !== b.anchor && a.first === b.last && a.last === b.first);
      if (candidates.length === 1) partners.set(a, candidates[0]);
    }
  }

  const paired = new Set(), outings = [];
  for (const [a, b] of partners) {
    // Each direction represents one golfer. Never borrow the other golfer's
    // good half or manufacture a row for a picked-up nine.
    const front = a.frontRound, back = b.backRound;
    if (partners.get(b) !== a || !front || !back || paired.has(front) || paired.has(back)) continue;
    if ([...a.rows, ...b.rows].some(r => !r.round_id || roundUses.get(r.round_id) !== 1
      || !Number.isInteger(r.gross_total) || !Number.isInteger(r.par_total)
      || r.gross_total < r.holes_played || r.par_total < r.holes_played || r.to_par !== r.gross_total - r.par_total)) continue;
    paired.add(front);
    paired.add(back);
    outings.push({
      user_id: front.user_id, tournament_id: tournament.id, round_ids: [front.round_id, back.round_id],
      holes_played: front.holes_played + back.holes_played, gross_total: front.gross_total + back.gross_total,
      par_total: front.par_total + back.par_total, to_par: front.to_par + back.to_par,
    });
  }
  return [...statistics.filter(row => !paired.has(row)), ...outings];
}

function average(values) {
  if (!values.length) return null;
  return values.reduce((sum, value) => sum + Number(value), 0) / values.length;
}

function rounded(value) {
  return value === null ? null : Math.round(value * 10) / 10;
}

export function summarizeLeagueStats(rows = []) {
  const toPar = rows.map(row => Number(row.to_par));
  return {
    rounds: rows.length,
    players: new Set(rows.map(row => row.user_id)).size,
    holes: rows.reduce((sum, row) => sum + Number(row.holes_played), 0),
    averageToPar: rounded(average(toPar)),
    bestToPar: toPar.length ? Math.min(...toPar) : null,
  };
}

export function summarizePlayerStats(rows = [], userId) {
  const playerRows = rows.filter(row => row.user_id === userId);
  const gross = playerRows.map(row => Number(row.gross_total));
  const toPar = playerRows.map(row => Number(row.to_par));
  return {
    rounds: playerRows.length,
    holes: playerRows.reduce((sum, row) => sum + Number(row.holes_played), 0),
    averageGross: rounded(average(gross)),
    averageToPar: rounded(average(toPar)),
    bestToPar: toPar.length ? Math.min(...toPar) : null,
  };
}
