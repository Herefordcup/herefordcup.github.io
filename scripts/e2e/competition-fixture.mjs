import { randomBytes, randomUUID } from 'node:crypto';
import { assertDisposableSupabaseUrl } from './safety.mjs';

const uuid = value => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
const eq = value => `eq.${value}`;
const inList = ids => `in.(${ids.join(',')})`;
function check(condition, message) {
  // Avoid diffing rich records in a public CI failure report.
  if (!condition) throw new Error(`Competition fixture: ${message}.`);
}
function one(rows, label) {
  check(rows?.length === 1, `expected exactly one ${label}`);
  return rows[0];
}

function localApi(origin, serviceKey, transport) {
  // Paths are built here, never supplied by a browser. Do not follow a redirect with credentials.
  async function request(label, path, params, { method = 'GET', body, prefer, missingOK = false } = {}) {
    const url = new URL(path, assertDisposableSupabaseUrl(origin));
    check(url.origin === origin, 'request must stay on the disposable API origin');
    url.search = new URLSearchParams(params).toString();
    const operation = `Competition fixture: ${method} ${label}`;
    let response;
    try {
      response = await transport(url, {
        method, redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(prefer ? { Prefer: prefer } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch { throw new Error(`${operation} failed.`); }
    if (missingOK && response.status === 404) return null;
    if (!response.ok) throw new Error(`${operation} returned HTTP ${response.status}.`);
    try {
      const text = await response.text();
      return text ? JSON.parse(text) : null;
    } catch { throw new Error(`${operation} returned unreadable data.`); }
  }
  return {
    rest: (table, params, options) => request(table, `/rest/v1/${table}`, params, options),
    createUser: body => request('disposable Auth user', '/auth/v1/admin/users', {}, { method: 'POST', body }),
    user: (id, method) => request('disposable Auth user', `/auth/v1/admin/users/${id}`, {}, { method, missingOK: method === 'GET' }),
  };
}

export function allowCompetitionBrowserRequest(request, webOrigin, supabaseUrl) {
  const apiOrigin = assertDisposableSupabaseUrl(supabaseUrl);
  check(webOrigin === 'http://127.0.0.1:4173', 'expected the disposable web origin');
  const { origin, pathname } = new URL(request.url());
  if (origin === webOrigin) return true;
  if (origin === apiOrigin) return /^\/(auth|rest|storage)\/v1\//.test(pathname); // No Edge workers, even locally.
  // src/supabase.js imports the real browser SDK from esm.sh. No remote API, login or telemetry.
  const headers = request.headers();
  return origin === 'https://esm.sh' && request.resourceType() === 'script' && request.method() === 'GET'
    && !headers.authorization && !headers.apikey && !headers.cookie;
}

const candidates = [
  ['organizer', 'Competition Organizer', 0], ['blue', 'Blue Captain Nominee', 8],
  ['white', 'White Captain Nominee', 12], ['member', 'Competition Player Three', 4], ['partner', 'Competition Player Four', 16],
];

function checkCaptainRosterBody(body, captain, pick, actors) {
  check(typeof body === 'string', 'missing captain roster body');
  const lines = body.trimEnd().split(/\r?\n/), closing = lines.pop();
  const roster = lines.join('\n');
  check(roster.includes(captain.name) && roster.includes(pick.name) && /[a-z]/i.test(closing),
    'expected the captain and their selected teammate followed by a closing');
  const message = body.toLowerCase();
  check(actors.every(a => a.id === captain.id || a.id === pick.id || !message.includes(a.name.toLowerCase())),
    'unexpected golfer in the captain roster email');
}

export function checkDraftEmailQueue(rows, { tournamentId, actors, players }, status) {
  check(Array.isArray(rows) && rows.every(j => uuid(j?.id) && j.tournament_id === tournamentId && j.status === status)
    && new Set(rows.map(j => j.id)).size === rows.length, 'unexpected job identity or queue state');
  const signups = rows.filter(j => j.notification_type !== 'draft_pick');
  check(signups.every(j => j.notification_type === 'new_member' && j.source_type === 'membership'
    && j.idempotency_key === `member-approval:${tournamentId}:${j.source_id}` && j.payload?.member_user_id === j.source_id
    && j.recipient_user_id === null && actors.some(a => a.id === j.source_id)) && new Set(signups.map(j => j.source_id)).size === signups.length,
  'refusing non-fixture notification work');
  const drafts = rows.filter(j => j.notification_type === 'draft_pick');
  check(players.length === 4 && drafts.length === 4 && new Set(players.map(p => p.id)).size === 4
    && players.every(p => actors.some(a => a.id === p.id)), 'expected four distinct owned draft recipients');
  const [blueCaptain, whiteCaptain, optedOut, optedIn] = players;
  const jobFor = (player, side) => {
    const job = drafts.find(j => j.recipient_user_id === player.id);
    check(job?.source_type === 'captain_draft' && job.source_id === player.id && job.payload?.side === side,
      'expected a draft job targeting its own golfer and public side');
    return job;
  };
  for (const [side, captain, pick] of [['Blue', blueCaptain, optedOut], ['White', whiteCaptain, optedIn]]) {
    const chosen = jobFor(pick, side), roster = jobFor(captain, side);
    const welcome = `You were selected for Team ${side} in the Hereford Cup captain draft.\n\n`
      + 'Your captain has seen your swing and picked you anyway. Welcome aboard.';
    check(!Object.hasOwn(chosen.payload, 'kind') && chosen.idempotency_key === `draft-pick:${tournamentId}:${pick.id}`
      && chosen.subject === `You were drafted to Team ${side}` && chosen.body === welcome, 'expected the original selected-player job');
    check(roster.payload.kind === 'captain_roster' && roster.idempotency_key === `draft-captain-roster:${tournamentId}:${captain.id}`
      && roster.subject === `Captain, here’s your Team ${side} roster`, 'expected the final roster job for this captain');
    checkCaptainRosterBody(roster.body, captain, pick, actors);
  }
  for (const job of rows) {
    const expectEmail = status === 'expanded' && job.notification_type === 'draft_pick' && job.recipient_user_id !== optedOut.id;
    check(Array.isArray(job.deliveries) && job.deliveries.length === (expectEmail ? 1 : 0), 'unexpected delivery count for a fixture job');
    if (expectEmail) {
      const [d] = job.deliveries;
      check(d?.job_id === job.id && d.recipient_user_id === job.recipient_user_id && d.channel === 'email'
        && d.status === 'pending' && d.attempt_count === 0 && d.claimed_at === null && d.sent_at === null,
        'expected an unclaimed email row for the targeted golfer');
    }
  }
}

// Installed only after the standalone preflight and seed. `rest` is already bound to loopback.
export function draftEmailProbe(rest, owned, players) {
  if (!owned.archiveLane || owned.weekendLane || owned.rulesLane || owned.matchupsLane) return;
  const scope = { tournamentId: owned.tournamentId, actors: owned.actors, players };
  const jobs = () => rest('notification_jobs', { tournament_id: eq(scope.tournamentId),
    select: 'id,tournament_id,notification_type,source_type,source_id,recipient_user_id,status,idempotency_key,payload,subject,body,'
      + 'deliveries:notification_deliveries(job_id,recipient_user_id,channel,status,attempt_count,claimed_at,sent_at)' });
  return async () => {
    const before = await jobs();
    checkDraftEmailQueue(before, scope, 'queued');
    // The RPC has a limit, not a tournament argument. Refuse even one queued ID
    // outside the verified picks, captain rosters and owned signup notices. Never claim or dispatch.
    const other = await rest('notification_jobs', { status: 'eq.queued', id: `not.${inList(before.map(j => j.id))}`, select: 'id', limit: '1' });
    check(Array.isArray(other) && other.length === 0, 'refusing expansion with unrelated queued work');
    await rest('rpc/expand_notification_jobs', {}, { method: 'POST', body: { target_limit: before.length } });
    const after = await jobs();
    checkDraftEmailQueue(after, scope, 'expanded');
    check(before.length === after.length && before.every(j => after.some(a => a.id === j.id && a.source_id === j.source_id && a.notification_type === j.notification_type)),
      'expanded rows must be the same jobs created by the fixture');
  };
}

function readbacks(rest, roots, actors) {
  const { tournamentId, courseId, teeId } = roots;
  const tournamentRows = (table, select = '*', order) => {
    check(typeof table === 'string' && /^[a-z][a-z0-9_]*$/.test(table), 'invalid tournament table name');
    return rest(table, { tournament_id: eq(tournamentId), select, ...(order ? { order } : {}) });
  };
  return {
    tournamentRows,
    tournament: async () => one(await rest('tournaments', { id: eq(tournamentId), select: '*' }), 'owned tournament'),
    memberships: () => tournamentRows('tournament_memberships', 'tournament_id,user_id,role,team,status', 'user_id'),
    profiles: () => rest('profiles', { id: inList(actors.map(a => a.id)), select: 'id,display_name,handicap_index,role'+(roots.weekendLane || roots.matchupsLane?',handicap_needs_entry':'') }),
    playerRounds: () => rest('rounds', { user_id: inList(actors.map(a => a.id)), select: 'id,user_id,match_id' }),
    course: async () => one(await rest('courses', { id: eq(courseId), select: '*' }), 'owned course'),
    tee: async () => one(await rest('tees', { id: eq(teeId), course_id: eq(courseId), select: '*' }), 'owned tee'),
    holes: () => rest('holes', { tee_id: eq(teeId), select: 'hole_number,stroke_index,par,yardage', order: 'hole_number' }),
    matches: () => tournamentRows('matches', '*', 'id'),
    matchNotices: () => rest('notification_jobs', { tournament_id:eq(tournamentId), source_type:'in.(match,itinerary_day)', select:'source_id,source_type,notification_type,status,scheduled_for' }),
    archive: async () => {
      const editions = await rest('legacy_editions', { source_tournament_id: eq(tournamentId), select: '*' });
      if (!editions.length) return { edition: null, results: [] };
      const edition = one(editions, 'generated archive');
      return { edition, results: await rest('legacy_results', { edition_id: eq(edition.id), select: '*', order: 'sort_order,id' }) };
    },
  };
}

// Dedicated stack only. These probes cannot write; they read the native ledger independently
// of the player UI/RPC receipts. Archive sentinels deliberately request no historical names.
function matchupReadbacks({ rest, user }, actors) {
  const owners = inList(actors.map(a => a.id));
  return {
    ledger: async () => {
      const [rounds, scores] = await Promise.all([
        rest('rounds', { user_id: owners, select: 'id,user_id,match_id,course_id,tee_id,course_handicap', order: 'id' }),
        rest('scores', { user_id: owners, select: 'id,round_id,user_id,hole_number,gross_score,submitted_by', order: 'id' }),
      ]);
      return { rounds, scores };
    },
    segments: match => rest('match_segments', { match_id: eq(match), select: '*', order: 'segment_number' }),
    lineup: segment => rest('match_segment_players', { segment_id: eq(segment), select: 'user_id,side,team', order: 'playing_order' }),
    outcomes: segment => rest('match_hole_outcomes', { segment_id: eq(segment), select: 'id,segment_id,hole_number,winner,submitted_by', order: 'hole_number' }),
    audits: match => rest('match_result_audit', { match_id: eq(match), select: 'id,match_id,segment_id,action,new_status,new_differential,new_holes_played,changed_by', order: 'event_sequence' }),
    signedInPlayers: async () => {
      const logins = await Promise.all(actors.slice(1).map(async actor => {
        const row = await user(actor.id, 'GET');
        check(row?.id === actor.id, 'cannot verify a fixture login');
        return row.last_sign_in_at ? row.id : null;
      }));
      return logins.filter(Boolean);
    },
    publishedVersions: async () => {
      const editions = await rest('legacy_editions', { published: 'eq.true', select: 'id,updated_at', order: 'id' });
      check(editions.length > 0, 'expected existing published archive versions');
      const results = await rest('legacy_results', { edition_id: inList(editions.map(e => e.id)), select: 'id,edition_id,updated_at', order: 'id' });
      return { editions, results };
    },
  };
}

async function seed(api, owned, password) {
  const { actors, tag, tournamentId, courseId, teeId } = owned;
  const { rest } = api;
  const insert = (table, body) => rest(table, {}, { method: 'POST', body });
  const roster = owned.matchupsLane ? [...candidates, ['otherblue', 'Second Blue Golfer', 3], ['otherwhite', 'Second White Golfer', 7]] : candidates;
  for (const [key, name, storedIndex] of roster) {
    const handicap = owned.matchupsLane ? ({ blue:0, white:0, member:9, partner:4 }[key] ?? storedIndex)
      : owned.rulesLane ? { organizer:0, blue:0, white:20, member:16, partner:4 }[key]
      : owned.weekendLane && key==='partner' ? null : storedIndex;
    const email = `competition-${tag}-${key}@local.test`;
    const role = key === 'organizer' ? 'admin' : 'player';
    const user = await api.createUser({ email, password, email_confirm: true, user_metadata: { display_name: name, full_name: name } });
    check(uuid(user?.id) && user.email === email && !actors.some(a => a.id === user.id), 'unexpected disposable Auth identity');
    actors.push(Object.freeze({ id: user.id, name, email, handicap, role }));
    await rest('profiles', { id: eq(user.id) }, { method: 'PATCH', body: { display_name: name, ...(handicap===null?{}:{handicap_index: handicap}), role } });
  }
  const [organizer, ...players] = actors;
  // Only the private, standalone stack may claim the public preview. The shared
  // landing run must not displace another smoke test's public scoreboard.
  const starts_on=owned.archiveLane?'2027-03-18':null, ends_on=owned.archiveLane?'2027-03-21':null;
  await insert('tournaments', { id: tournamentId, created_by: organizer.id, name: 'Competition QA 2027', slug: owned.slug,
    edition_year: 2027, status: 'live', starts_on, ends_on });
  owned.tournamentInserted = true;
  const scope = { tournament_id: eq(tournamentId) };
  // The new-tournament trigger enrolled every old profile (even the shared admin).
  // Remove only those new memberships on this just-created tournament.
  await rest('tournament_memberships', { ...scope, user_id: `not.${inList(actors.map(a => a.id))}` }, { method: 'DELETE' });
  const joined = new Date().toISOString();
  const activeOrganizer = owned.weekendLane || owned.rulesLane;
  const memberStatus=id=>id===organizer.id && !activeOrganizer?'pending':'active';
  const memberRole=id=>id===organizer.id && activeOrganizer?'admin':'player';
  const teamFor=id=>!owned.matchupsLane || id===organizer.id ? null : players.findIndex(p=>p.id===id)%2 ? 'silver' : 'cardinal';
  await rest('tournament_memberships', { on_conflict: 'tournament_id,user_id' }, { method: 'POST', prefer: 'resolution=merge-duplicates',
    body: actors.map(({ id }) => ({ tournament_id: tournamentId, user_id: id, team: teamFor(id), role:memberRole(id),
      status:memberStatus(id), joined_at:memberStatus(id)==='active' ? joined : null })) });
  if (owned.control) {
    // Same year, different slug. Keep it out of both the dated public preview and the live player dashboard.
    const control = { id: owned.control.id, slug: owned.control.slug, edition_year: 2027, status: 'setup',
      name: 'Same-year control', starts_on: null, ends_on: null, created_by: organizer.id };
    await insert('tournaments', control);
    owned.control.inserted = true;
    await rest('tournament_memberships', { on_conflict: 'tournament_id,user_id' }, { method: 'POST', prefer: 'resolution=merge-duplicates',
      body: actors.map(({id}) => ({ tournament_id:control.id, user_id:id, team:null, role:memberRole(id), status:'active', joined_at:joined })) });
    const saved = one(await rest('tournaments', { id:eq(control.id), select:'id,slug,edition_year,status,starts_on,ends_on,created_by' }), 'same-year control');
    const roster = await rest('tournament_memberships', { tournament_id:eq(control.id), select:'user_id,team,role,status' });
    check(['id','slug','edition_year','status','starts_on','ends_on','created_by'].every(k => saved[k]===control[k]) && saved.id!==tournamentId && roster.length===actors.length &&
      actors.every(a => roster.some(m => m.user_id===a.id && m.team===null && m.role===memberRole(a.id) && m.status==='active')), 'unexpected control root or roster');
  }
  await insert('courses', { id: courseId, name: 'Competition QA Links', location: 'Disposable', active: true, created_by: organizer.id });
  const tees = [{ id:teeId, name: owned.matchupsLane ? 'Gold' : owned.rulesLane ? 'White' : 'Competition QA Rated', rating:72, slope:113 }];
  if (owned.matchupsLane) tees.push({ id:randomUUID(), name:'Copper', rating:70, slope:110 });
  for (const tee of tees) {
    await insert('tees', { ...tee, course_id:courseId, rating_category:'M', rating_par:72, par:72, yardage:6300 });
    await insert('holes', Array.from({ length:18 }, (_,i) => ({ tee_id:tee.id, hole_number:i+1, stroke_index:i+1, par:4, yardage:350 })));
  }

  const read = readbacks(rest, owned, actors);
  const [tournament, course, tee, holes, memberships, profiles] = await Promise.all([
    read.tournament(), read.course(), read.tee(), read.holes(), read.memberships(), read.profiles(),
  ]);
  check(tournament.id === tournamentId && tournament.slug === owned.slug && tournament.edition_year === 2027 && tournament.status === 'live'
    && tournament.created_by === organizer.id && tournament.starts_on === starts_on && tournament.ends_on === ends_on, 'wrong tournament selected');
  check(memberships.length === actors.length && profiles.length === actors.length && actors.every(actor =>
    profiles.some(p => p.id === actor.id && p.role === actor.role && p.display_name === actor.name && Number(p.handicap_index) === (actor.handicap ?? 0)
      && (!(owned.weekendLane || owned.matchupsLane) || p.handicap_needs_entry === (actor.handicap===null)))
    && memberships.some(m => m.user_id === actor.id && m.tournament_id === tournamentId && m.team === teamFor(actor.id) && m.role === memberRole(actor.id)
      && m.status === memberStatus(actor.id))), 'wrong roster or privileges');
  check(course.active && course.created_by === organizer.id && tee.course_id === courseId && tee.rating_category === 'M'
    && Number(tee.rating) === 72 && tee.slope === 113 && tee.rating_par === 72 && tee.par === 72 && tee.yardage === 6300
    && holes.length === 18 && holes.every((h,i) => h.hole_number === i+1 && h.stroke_index === i+1 && h.par === 4 && h.yardage === 350), 'incomplete rated tee');
  if (owned.matchupsLane) Object.assign(read, matchupReadbacks(api, actors));
  return { expandAndVerifyDraftEmails: draftEmailProbe(rest, owned, players),
    archiveLane: owned.archiveLane, weekendLane: owned.weekendLane, rulesLane: owned.rulesLane && !owned.matchupsLane,
    matchupsLane: owned.matchupsLane, control: owned.control, organizer, players, captains: { blue: players[0], white: players[1] }, member: players[2], tournament, course, tee, read };
}

async function cleanup({ rest, user }, { actors, tournamentId, slug, courseId, teeId, archiveLane, tournamentInserted, control }) {
  if (!actors.length) return;
  const owner = eq(actors[0].id);
  const drop = (table, params) => rest(table, params, { method: 'DELETE' });
  const empty = async (table, params, select) => check((await rest(table, { ...params, select })).length === 0, `cleanup left ${table} rows`);
  const root = { id: eq(tournamentId), slug: eq(slug), created_by: owner };
  if (archiveLane) {
    // A standalone stack owns the whole run. Never delete an immutable match,
    // its archive or its actors. Retire only our still-selectable root on failure.
    async function retire(id, slug, inserted) {
      const target = { id: eq(id), slug: eq(slug), created_by: owner };
      await rest('tournaments', { ...target, status: 'in.(setup,open,live)' }, { method: 'PATCH', body: { status: 'archived' } });
      const rows = await rest('tournaments', { ...target, select: 'status' });
      check((!inserted && !rows.length) || (rows.length === 1 && ['complete', 'archived'].includes(rows[0].status)), 'could not retire standalone tournament');
    }
    await retire(tournamentId, slug, tournamentInserted);
    if (control) await retire(control.id, control.slug, control.inserted);
    return; // supabase stop --no-backup and the volume check are mandatory in this lane.
  }
  await drop('tournaments', root);
  await empty('tournaments', { id: eq(tournamentId) }, 'id');
  await drop('courses', { id: eq(courseId), created_by: owner });
  await empty('courses', { id: eq(courseId) }, 'id');
  await empty('tees', { course_id: eq(courseId) }, 'id');
  await empty('holes', { tee_id: eq(teeId) }, 'id');
  const ids = inList(actors.map(a => a.id));
  // Auth creation also queued requests for these new identities on other editions.
  // These jobs lack a user FK. Remove exactly their new-member jobs, not an edition's queue.
  const jobs = { source_type: 'eq.membership', notification_type: 'eq.new_member', source_id: ids };
  await drop('notification_jobs', jobs);
  await empty('notification_jobs', jobs, 'id');
  for (const actor of actors) {
    await user(actor.id, 'DELETE');
    check(await user(actor.id, 'GET') === null, 'disposable Auth user survived deletion');
  }
  await empty('profiles', { id: ids }, 'id');
  await empty('tournament_memberships', { user_id: ids }, 'user_id');
}

export async function withCompetitionFixture(use, env = process.env, transport) {
  const origin = assertDisposableSupabaseUrl(env.E2E_SUPABASE_URL);
  const archiveLane=env.E2E_COMPETITION_ARCHIVE_LANE==='1', journey=env.E2E_COMPETITION_JOURNEY ?? 'competition';
  check(['competition','weekend','rules2027','matchups'].includes(journey),'unrecognized competition journey');
  const weekendLane=journey==='weekend', matchupsLane=journey==='matchups';
  const rulesLane=journey==='rules2027' || matchupsLane; // Both get the guarded canonical fixture, on distinct databases.
  check(!(weekendLane || rulesLane) || archiveLane,'edition-specific setup requires a standalone stack');
  const { E2E_SERVICE_ROLE_KEY: serviceKey, E2E_SUPABASE_PUBLISHABLE_KEY: publishable, E2E_USER_PASSWORD: password } = env;
  if (!serviceKey || !publishable || !(password?.length >= 16)) throw new Error('Missing disposable runner configuration.');
  const api = localApi(origin, serviceKey, transport ?? fetch);
  const live = await api.rest('tournaments', { select: 'status', status: 'eq.live', limit: '1' });
  check(Array.isArray(live), 'invalid live tournament preflight');
  if (live.length) throw new Error('Another live tournament already owns this disposable lane.');
  if (archiveLane) {
    const [profiles, tournaments] = await Promise.all(['profiles', 'tournaments'].map(table => api.rest(table, { select: 'id', limit: '1' })));
    check([profiles, tournaments].every(rows => Array.isArray(rows) && rows.length === 0), 'archive journeys require a fresh standalone stack, not the shared smoke lane');
    const message = 'standalone completion requires the unclaimed planned 2027 archive';
    const editions = await api.rest('legacy_editions', { edition_year: 'eq.2027', select: '*' });
    const edition = editions?.[0];
    check(editions?.length === 1 && uuid(edition?.id) && edition.edition_year === 2027 && edition.status === 'planned'
      && edition.score_confidence === 'unresolved' && ['source_tournament_id','winner_name','runner_up_name','final_score','expected_points','cardinal_total','silver_total'].every(key => edition[key] === null), message);
    const results = await api.rest('legacy_results', { edition_id: eq(edition.id), select: 'id', limit: '1' });
    check(Array.isArray(results) && results.length === 0, message);
  }
  const tag = randomBytes(10).toString('hex');
  const owned = { tag, archiveLane, weekendLane, rulesLane, matchupsLane, slug: rulesLane ? 'hereford-cup-2027' : `competition-qa-${tag}`,
    control: rulesLane ? { id: randomUUID(), slug: `competition-control-${tag}` } : null,
    tournamentId: randomUUID(), courseId: randomUUID(), teeId: randomUUID(), actors: [] };
  try { return await use(await seed(api, owned, password)); }
  finally { await cleanup(api, owned); }
}
