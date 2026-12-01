import { formatHomeDate } from './home.js?v=itinerary-1';
import { individualEntryBlockReason } from './formats.js?v=cup-rules-2027-1';

const playable = status => status === 'live' || status === 'scheduled';
const sideKey = { cardinal: 'blue', silver: 'white' };
const validSide = side => side === 'cardinal' || side === 'silver';
const posted = rows => rows?.some(row => row.count > 0);
const projection = forPlay => `user_id,team,matches!inner(id,tournament_id,name,starts_at,status,format,scoring_mode,course_id,${forPlay ? 'cup_tee_id,' : ''}courses(name),
  match_players(user_id,team),rounds(${forPlay ? 'user_id,course_id,tee_id,' : ''}scores!scores_round_id_fkey(count)),
  match_segments(status,start_hole,end_hole,format,scoring_mode,handicap_allowance,match_stroke_cap,point_value,entry_mode,match_segment_players(user_id,side,profiles(display_name)),match_hole_outcomes(count)),
  texas_scramble_squads!texas_scramble_squads_match_id_fkey(id,match_id,session_id,side,status,texas_scramble_sessions(id,tournament_id,course_id,tee_id,status${forPlay ? ',start_hole,end_hole' : ''}),
    texas_scramble_squad_players!texas_scramble_squad_players_squad_id_fkey(squad_id,user_id),texas_scramble_hole_scores(count)))`;

export async function readWeekendSheet(client, edition) {
  const { data, error } = await client.rpc('get_friday_tee_sheet', { target_tournament_id: edition });
  if (error || data?.tournament_id !== edition || (data.sheet !== null && !Array.isArray(data.sheet?.groups))) throw new Error('Sheet unavailable');
  return data.sheet;
}

// Neither the full pair RPC (18 scored holes per card) nor a directory-wide
// score read belongs on Home. These projections are restricted to my own cards.
export async function readWeekendCards(client, edition, userId, readSheet, { forPlay = false } = {}) {
  const matchFields = projection(forPlay);
  const ownMatches = client.from('match_players').select(matchFields).eq('user_id', userId).eq('matches.tournament_id', edition).in('matches.status', ['scheduled', 'live']);
  const [m, p, sheet] = await Promise.all([
    forPlay ? ownMatches.eq('matches.rounds.user_id', userId) : ownMatches,
    client.from('pair_scramble_matches').select(`id,tournament_id,name,course_id,tee_id,course_name,tee_name,started_at,${forPlay ? 'plan_version,' : ''}roster,pair_scramble_nines(nine,settled)`)
      .eq('tournament_id', edition).contains('roster', JSON.stringify([{ user_id: userId }])),
    readSheet ? readWeekendSheet(client, edition) : null,
  ]);
  if (m.error || !Array.isArray(m.data) || p.error || !Array.isArray(p.data)) throw new Error('Assigned scorecards unavailable');
  return { matches: m.data, pairs: p.data, sheet };
}

// Hydrate one player's one physical card, only in response to opening it.
// A sheet can be published after the portal's initial match options were built.
export async function readWeekendMatch(client, target, userId, { forPlay = false } = {}) {
  const { cardId, edition, kind } = target;
  const { data: row, error } = await client.from('match_players').select(`user_id,team,matches!inner(*,courses(name),
    match_players(user_id,team,profiles(display_name)),rounds(*,scores!scores_round_id_fkey(*)),match_handicaps:rounds(match_id,user_id,tee_id,course_handicap),
    match_segments(*,match_segment_players(*,profiles(display_name)),match_hole_outcomes(*)),
    texas_scramble_squads!texas_scramble_squads_match_id_fkey(*,texas_scramble_sessions(*),
      texas_scramble_squad_players!texas_scramble_squad_players_squad_id_fkey(*,profiles(display_name)),texas_scramble_hole_scores(*)))`)
    .eq('user_id', userId).eq('match_id', cardId).eq('matches.tournament_id', edition).eq('matches.rounds.user_id', userId).maybeSingle();
  const m = row?.matches;
  if (error || row?.user_id !== userId || m?.id !== cardId || m.tournament_id !== edition || !playable(m.status)) throw new Error('Assigned match changed');
  const { match_segments: segments, texas_scramble_squads: squad, rounds, ...match } = m;
  if (!Array.isArray(segments) || !Array.isArray(rounds) || rounds.some(r => r.user_id !== userId || r.match_id !== cardId)
    || segments.some(s => s.match_id !== cardId) || (!squad && !enterableSegments(m, userId, forPlay))
    || (kind === 'texas') !== Boolean(squad) || (squad && (squad.id !== target.squadId || !assignedTexasSquad(squad, cardId, edition, userId)))) throw new Error('Assigned scorecard changed');
  return { assignment: { user_id: userId, team: row.team, matches: match }, segments, squad, rounds, outcomes: segments.flatMap(s => s.match_hole_outcomes || []) };
}

const samePlayers = (ids, expected) => Array.isArray(ids) && ids.length === expected.length && new Set(ids).size === ids.length && expected.every(id => ids.includes(id));
function matchesSlot(slot, kind, sides, courseId, teeId) {
  return slot.kind === kind && slot.course_id === courseId && slot.tee_id === teeId && Number.isFinite(Date.parse(slot.starts_at))
    && samePlayers(slot.blue, sides.blue) && samePlayers(slot.white, sides.white);
}
function withPartners(names) { return names.length ? `With ${names.join(', ')}` : ''; }
function enterableSegments(match, userId, allowMissingSetup = false, pointsOnly = allowMissingSetup) {
  const all = match.match_segments;
  if (!Array.isArray(all)) return null;
  const hasCourse = Boolean(match.course_id) || allowMissingSetup;
  if (!all.length) return !pointsOnly && hasCourse && !individualEntryBlockReason([match]) ? [] : null;
  const assigned = all.filter(s => s.match_segment_players?.some(p => p.user_id === userId));
  const mine = assigned.filter(s => playable(s.status));
  // Ordinary points come from a played nine. Texas and pairs have their own
  // result sources and do not pass through this test for a fixed point value.
  if (pointsOnly && !mine.some(s => Number(s.point_value) > 0)) return null;
  if (mine.some(s => s.entry_mode === 'hole_outcomes')) return mine;
  return mine.length && hasCourse && !individualEntryBlockReason(assigned.filter(s => s.entry_mode !== 'hole_outcomes')) ? mine : null;
}
// The native Texas writer checks active edition membership and this physical squad, not today's Cup side.
function assignedTexasSquad(squad, matchId, edition, userId) {
  const session = squad.texas_scramble_sessions, roster = squad.texas_scramble_squad_players;
  return squad.id && squad.match_id === matchId && playable(squad.status) && validSide(squad.side)
    && session?.id && session.id === squad.session_id && session.tournament_id === edition && playable(session.status)
    && Array.isArray(roster) && roster.every(p => p.squad_id === squad.id) && roster.some(p => p.user_id === userId);
}
function matchCandidate(row, slot, { edition, userId, people, forPlay = false, pointsOnly = forPlay }) {
  const m = row.matches;
  if (!people.has(userId) || row.user_id !== userId || !m?.id || m.tournament_id !== edition || !playable(m.status)) return;
  const squad = m.texas_scramble_squads;
  const name = p => people.get(p.user_id)?.name || 'Player';
  let partners, title = m.name, underway;
  if (squad) {
    const session = squad.texas_scramble_sessions, teammates = squad.texas_scramble_squad_players;
    if (!assignedTexasSquad(squad, m.id, edition, userId)) return;
    const sides = { blue: [], white: [], [sideKey[squad.side]]: teammates.map(p => p.user_id) };
    if (slot && (!matchesSlot(slot, 'texas', sides, session.course_id, session.tee_id) || Date.parse(slot.starts_at) !== Date.parse(m.starts_at))) return;
    partners = withPartners(teammates.filter(p => p.user_id !== userId).map(name));
    title = 'Texas Scramble';
    // Locking the shared tee sets every Texas match and segment to “live”
    // before anyone plays. Only a submitted shared hole is evidence of play.
    underway = posted(squad.texas_scramble_hole_scores);
  } else {
    if (slot) return; // A Friday Texas target must resolve to an actual squad.
    const mine = enterableSegments(m, userId, forPlay, pointsOnly);
    if (!mine) return;
    const lines = mine.sort((a,b) => a.start_hole-b.start_hole).map(s => {
      const side = s.match_segment_players.find(p => p.user_id === userId).side;
      return { holes: `${s.start_hole}–${s.end_hole}`, with: withPartners(s.match_segment_players.filter(p => p.user_id !== userId && p.side === side).map(name)) };
    });
    partners = !lines.length ? withPartners((m.match_players || []).filter(p => p.user_id !== userId && p.team === row.team).map(name))
      : new Set(lines.map(x => x.with)).size === 1 ? lines[0].with : lines.filter(x => x.with).map(x => `Holes ${x.holes}: ${x.with}`).join('; ');
    underway = m.status === 'live' || m.rounds?.some(r => posted(r.scores)) || mine.some(s => s.status === 'live' || posted(s.match_hole_outcomes));
  }
  return { route: 'match', kind: squad ? 'texas' : 'ordinary', cardId: m.id, squadId: squad?.id, name: m.name,
    starts: m.starts_at, underway, title, partners, venue: slot?.course_name || m.courses?.name, match: m };
}
function pairCandidate(p, slot, { edition, userId, people }) {
  if (!p.id || p.tournament_id !== edition || !Array.isArray(p.roster)) return;
  const mine = p.roster.find(r => r.user_id === userId);
  if (!mine || !validSide(mine.side) || people.get(userId)?.team !== mine.side) return;
  const nines = p.pair_scramble_nines;
  if (nines?.length !== 2 || ![1,2].every(n => nines.some(r => r.nine === n && typeof r.settled === 'boolean')) || !nines.some(n => !n.settled)) return;
  const sides = Object.fromEntries(Object.entries(sideKey).map(([side,key]) => [key, p.roster.filter(r => r.side === side).map(r => r.user_id)]));
  if (sides.blue.length !== 2 || sides.white.length !== 2 || new Set([...sides.blue, ...sides.white]).size !== 4) return;
  if (slot && !matchesSlot(slot, 'pairs', sides, p.course_id, p.tee_id)) return;
  const underway = Number.isFinite(Date.parse(p.started_at));
  if (!underway && !p.roster.every(r => people.get(r.user_id)?.team === r.side)) return;
  return { route: 'pairs', kind: 'pairs', cardId: p.id, name: p.name, starts: slot?.starts_at, underway, title: '2v2 Scramble', venue: p.course_name,
    partners: withPartners(p.roster.filter(r => r.user_id !== userId && r.side === mine.side).map(r => r.name || 'Player')) };
}

const pinehurstDay = new Intl.DateTimeFormat('en-US', {timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'});

export function assignedWeekendCards({ matches, pairs, sheet }, scope) {
  const slots = new Map();
  for (const slot of sheet?.groups || []) {
    if (!slot?.card_id || slots.has(slot.card_id)) throw new Error('Ambiguous tee sheet');
    slots.set(slot.card_id, slot);
  }
  return [...matches.map(m => matchCandidate(m, slots.get(m.matches?.id), scope)), ...pairs.map(p => pairCandidate(p, slots.get(p.id), scope))].filter(Boolean);
}

export function nextAssignedCard(source, scope, now) {
  // The first gross usually arrives after tee time. Keep today's latest due slot
  // ahead of a later booking, without advertising yesterday's untouched card.
  const today=pinehurstDay.format(now);
  const cards = assignedWeekendCards(source, scope).map(card=>{
      const time=Date.parse(card.starts);
      const due=Number.isFinite(time) && time<=now && pinehurstDay.format(time)===today;
      const rank=card.underway ? 0 : due ? 1 : time>now ? 2 : 3;
      return {card,time:Number.isFinite(time) ? time : Infinity,rank};
    }).filter(row=>row.rank<3)
    .sort((a,b)=>a.rank-b.rank || (a.rank===1 ? b.time-a.time : a.time-b.time) || a.card.cardId.localeCompare(b.card.cardId));
  const [next] = cards;
  if (!next) return null;
  const choices = cards.filter(row => row.rank === next.rank && (row.rank === 0 || row.time === next.time))
    .map(({card, time, rank}) => {
      const teeTime = Number.isFinite(time) ? `${formatHomeDate(card.starts, { weekday:'short', hour:'numeric', minute:'2-digit' })} ET` : 'Tee time not posted';
      return { ...card, due: rank === 1, edition: scope.edition, label: 'Open scorecard',
        detail: [card.underway && 'In play', card.title, teeTime, card.venue, card.partners].filter(Boolean).join(' · ') };
    });
  return choices.length === 1 ? choices[0] : { ambiguous: true, choices, underway: next.rank === 0, due: next.rank === 1,
    detail: 'More than one scorecard is available. Choose the one you’re playing.' };
}
