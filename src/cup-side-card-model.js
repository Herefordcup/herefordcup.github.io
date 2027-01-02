// Decode the RPC contracts at the boundary. The browser never derives a
// handicap, net score, winner or Cup point from the gross entries.
export const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
const integer = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const side = value => value === 'cardinal' || value === 'silver';
const status = value => ['scheduled', 'live', 'final', 'cancelled'].includes(value);
const open = value => value === 'scheduled' || value === 'live';
const check = good => { if (!good) throw new Error('Unverified scorecard'); };
const validScore = r => uuid(r?.id) && uuid(r.user_id) && integer(r.hole_number, 1, 18) && integer(r.gross_score, 1, 15);

// Only the server sees both sides' scores. Check the proof against the scope,
// first-clinch bounds and our own persisted prefix, never against a draft.
function checkPickup(p, segment, holes, matchStatus, saving) {
  if (p === undefined) return;
  const { start_hole: start, end_hole: end } = segment;
  check(p && typeof p.confirmed === 'boolean' && typeof p.revision === 'string' && /^[a-f0-9]{64}$/.test(p.revision));
  check([1, 10].includes(start) && end === start + 8 && integer(p.through_hole, start + 4, end - 1));
  check(integer(p.holes_played, 5, p.through_hole - start + 1) && integer(p.differential, -p.holes_played, p.holes_played));
  const left = 9 - p.holes_played;
  check(Math.abs(p.differential) > left && Math.abs(p.differential) <= left + 2);
  if (saving || !p.confirmed) check(!p.confirmed && open(matchStatus) && open(segment.status));
  if (segment.status === 'final') check(p.holes_played === segment.holes_played && p.differential === segment.differential);
  for (let n = start; n <= end; n++) {
    const count = saving === n ? segment.own.length : holes.get(n).posted.size;
    check(count === (n <= p.through_hole ? segment.own.length : 0));
  }
}

export function decodeCard(data, { tournamentId, matchId, teeId, userId }) {
  check(data?.actor_id === userId && data.tournament_id === tournamentId && data.match_id === matchId && data.tee_id === teeId);
  check(uuid(data.course_id) && status(data.match_status) && Array.isArray(data.segments) && data.segments.length);
  const holes = new Map(), segmentIds = new Set(), scoreIds = new Set();
  const segments = data.segments.map(s => {
    check(uuid(s?.id) && !segmentIds.has(s.id) && status(s.status) && side(s.side)); segmentIds.add(s.id);
    check(integer(s.start_hole, 1, 18) && integer(s.end_hole, s.start_hole, 18));
    check(integer(s.holes_played, 0, s.end_hole - s.start_hole + 1) && integer(s.differential, -s.holes_played, s.holes_played));
    const count = s.format === 'fourball' ? 2 : s.format === 'singles' ? 1 : 0;
    check(count && Array.isArray(s.players) && s.players.length === 2 * count && Array.isArray(s.scores));
    const ids = new Set();
    for (const p of s.players) {
      check(uuid(p?.user_id) && !ids.has(p.user_id) && side(p.side) && typeof p.name === 'string' && p.name.trim());
      ids.add(p.user_id);
    }
    const own = s.players.filter(p => p.side === s.side), opponents = s.players.filter(p => p.side !== s.side);
    check(own.length === count && own.some(p => p.user_id === userId));
    const key = [data.course_id, s.id, s.start_hole, s.end_hole, s.format, s.side, ...s.players.map(p => `${p.side}:${p.user_id}`).sort()].join('/');
    const segment = { ...s, own, opponents };
    for (let n = s.start_hole; n <= s.end_hole; n++) {
      check(!holes.has(n)); holes.set(n, { n, segment, key: `${key}/${n}`, posted: new Map() });
    }
    const coordinates = new Set();
    for (const r of s.scores) {
      check(validScore(r) && !scoreIds.has(r.id) && ids.has(r.user_id) && integer(r.hole_number, s.start_hole, s.end_hole));
      const cell = `${r.user_id}/${r.hole_number}`; check(!coordinates.has(cell)); coordinates.add(cell); scoreIds.add(r.id);
      if (own.some(p => p.user_id === r.user_id)) holes.get(r.hole_number).posted.set(r.user_id, r);
    }
    checkPickup(s.pickup, segment, holes, data.match_status);
    return segment;
  }).sort((a, b) => a.start_hole - b.start_hole);
  const order = [...holes.values()].sort((a, b) => a.n - b.n);
  return { courseId: data.course_id, status: data.match_status, holes, segments, order, scoreIds };
}

export function unposted(card, hole) {
  return !!hole && open(card.status) && open(hole.segment.status) && !hole.segment.pickup?.confirmed && !hole.posted.size;
}

function checkReceipt(data, scope, segment) {
  check(data?.actor_id === scope.userId && data.tournament_id === scope.tournamentId && data.match_id === scope.matchId
    && data.tee_id === scope.teeId && data.segment_id === segment.id);
  const done = data.completion;
  check(done && [done.finalized, done.already_final, done.commentary_eligible].every(v => typeof v === 'boolean') && (!done.already_final || done.finalized));
}

export function decodePickupReceipt(data, scope, segment) {
  checkReceipt(data, scope, segment);
  check(segment.pickup?.confirmed === false && data.revision === segment.pickup.revision);
  return data.completion;
}

export function decodeReceipt(data, scope, hole, scores, card) {
  checkReceipt(data, scope, hole.segment);
  check(data.side === hole.segment.side && data.hole_number === hole.n);
  const expected = new Map(scores.map(r => [r.user_id, r.gross_score])), ids = new Set();
  check(Array.isArray(data.scores) && data.scores.length === expected.size);
  for (const r of data.scores) {
    check(validScore(r) && !ids.has(r.id) && !card.scoreIds.has(r.id) && r.hole_number === hole.n && expected.get(r.user_id) === r.gross_score);
    ids.add(r.id); expected.delete(r.user_id);
  }
  checkPickup(data.pickup, hole.segment, card.holes, data.completion.finalized ? 'final' : card.status, hole.n);
  return data;
}
