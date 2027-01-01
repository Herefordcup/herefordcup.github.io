import { assignedWeekendCards, readWeekendCards, readWeekendMatch } from './weekend-next-cards.js?v=cup-play-1';
import { assignedSegmentsForPlayer } from './member.js?v=member-role-1';
import { readCompetitionPlayers } from './competition-hub.js?v=draft-handoff-1';
import { formatHomeDate } from './home.js?v=itinerary-1';

const range = (start, end) => start && end ? `Holes ${start}–${end}` : '';
const format = { singles: 'Singles', fourball: 'Best Ball', foursomes: 'Foursomes', shamble: 'Shamble', chapman: 'Chapman' };
function nativeSetup(match, session, ownRound) {
  return { courseId: session?.course_id || match.course_id || ownRound?.course_id || null,
    teeId: session?.tee_id || match.cup_tee_id || ownRound?.tee_id || null };
}
function descriptions(source, scope) {
  const pairs = new Map(source.pairs.map(row => [row.id, row]));
  const name = p => p.name || p.profiles?.display_name || scope.people.get(p.user_id)?.name || 'Player';
  const lineup = players => ['cardinal', 'silver'].map(side => players.filter(p => (p.side ?? p.team) === side).map(name).join(' & ')).filter(Boolean).join(' vs ');
  return assignedWeekendCards(source, { ...scope, forPlay:true }).map(card => {
    const m = card.match, p = card.route === 'pairs' && pairs.get(card.cardId);
    const squad = m?.texas_scramble_squads, session = squad?.texas_scramble_sessions;
    const { courseId, teeId } = p ? {courseId:p.course_id, teeId:p.tee_id}
      : nativeSetup(m, session, m.rounds?.find(r => r.user_id === scope.userId));
    const course = scope.courses.find(c => c.id === courseId), tee = course?.tees?.find(t => t.id === teeId);
    const segments = m?.match_segments?.filter(s => ['scheduled','live'].includes(s.status) && s.match_segment_players?.some(a => a.user_id === scope.userId)) ?? [];
    const lines = p ? [lineup(p.roster), p.pair_scramble_nines.filter(n => !n.settled).map(n => n.nine === 1 ? 'Front 9 (1–9)' : 'Back 9 (10–18)').join(' · ')]
      : squad ? [squad.texas_scramble_squad_players.map(name).join(' & '), range(session.start_hole, session.end_hole)]
      : segments.length ? [...segments].sort((a,b) => a.start_hole-b.start_hole).map(s => `${range(s.start_hole,s.end_hole)} · ${lineup(s.match_segment_players)}`)
      : [lineup(m.match_players ?? [])];
    const starts = Date.parse(card.starts), time = Number.isFinite(starts) ? `${formatHomeDate(card.starts, { weekday:'short',hour:'numeric',minute:'2-digit' })} ET` : 'Tee time not posted';
    const teeName = p?.tee_name || tee?.name;
    const game = p ? '2v2 Scramble' : squad ? 'Texas Scramble' : [...new Set(segments.map(s => format[s.format]))].filter(Boolean).join(' / ') || format[m.format];
    const label = [game, course?.name || card.venue || 'Course not posted', teeName && `${teeName} tees`, time].filter(Boolean).join(' · ');
    return { ...card, edition: scope.edition, courseId, teeId, planVersion:p?.plan_version, label, lines: lines.filter(Boolean), time: Number.isFinite(starts) ? starts : Infinity };
  }).sort((a,b) => a.time-b.time || a.name.localeCompare(b.name) || a.cardId.localeCompare(b.cardId));
}

const node = (tag, text) => { const el = document.createElement(tag); el.textContent = text; return el; };

// Installed only for a verified member of the current canonical edition. No reads at Home startup.
export function installCupMatchups(view, { context, getClient, getSession, nativeBinding, openNative, onSettled, onComplete }) {
  const root = view.querySelector('#cupPlay'), panel = root.querySelector('#cupMatchups'), list = panel.querySelector('ul');
  const cardPanel = root.querySelector('[data-cup-card]'), back = root.querySelector('[data-cup-back]');
  const body = root.querySelector('[data-cup-body]'), status = root.querySelector('[data-cup-shell-status]'), workspace = view.querySelector('#roundWorkspace');
  view.dataset.cupMatchups = ''; root.hidden = false;
  for (const selector of ['#legacyPlayTitle','[data-competition-member="pairs"]','.round-setup']) view.querySelector(selector).hidden = true;
  workspace.hidden = true;
  const initial = context(), listStatus = panel.querySelector('[data-cup-list-status]');
  let epoch = 0, selected = null, retained = null, accessLost = false;
  const sameScope = scope => {
    const here = context();
    return !accessLost && here && scope && scope.userId === here.userId && scope.edition === here.edition
      && here.userId === initial.userId && here.edition === initial.edition;
  };
  const live = (scope, ticket) => ticket === epoch && !view.hidden && sameScope(scope);
  const busy = () => Boolean(retained?.controller?.isBusy());
  const dirty = () => Boolean(retained?.controller?.hasDraft());
  const sameTarget = (a,b) => a && b && a.cardId === b.cardId && a.edition === b.edition && a.route === b.route && a.squadId === b.squadId;
  const say = message => {
    status.textContent = panel.hidden ? message : '';
    listStatus.textContent = panel.hidden ? '' : message;
  };
  function dispose() {
    const prior = retained; retained = null;
    prior?.abort?.abort(); prior?.controller?.dispose?.(); body.replaceChildren(); workspace.hidden = true;
  }
  function lockAccess() {
    accessLost = true; ++epoch; selected = null; dispose(); list.replaceChildren();
    cardPanel.hidden = true; panel.hidden = false; say('Your playing account or tournament changed. Reload the portal.');
  }
  async function verifyActor(scope) {
    const auth = await getSession().catch(() => null);
    if (sameScope(scope) && auth?.user?.id === scope.userId) return true;
    lockAccess(); return false;
  }
  async function verifiedClient(scope) {
    const [client, verified] = await Promise.all([getClient(), verifyActor(scope)]);
    if (!verified) throw new Error('Player changed');
    return client;
  }
  function showCard(card) {
    panel.hidden = true; cardPanel.hidden = false;
    root.querySelector('[data-cup-title]').textContent = card.name;
    root.querySelector('[data-cup-label]').textContent = card.label;
  }
  function discardOK() {
    return !dirty() || window.confirm('Switch scorecards? Unsaved hole entries on your current matchup will be lost.');
  }
  async function open(card, scope) {
    if (!sameScope(scope) || view.hidden) return;
    if (busy()) { say('Let your scorecard finish saving before switching matchups.'); return; }
    if (!sameTarget(retained?.card,card) && !discardOK()) return;
    const ticket = ++epoch;
    selected = card; showCard(card); body.hidden = true; workspace.hidden = true;
    say('Opening your matchup…'); back.focus();
    const current = () => live(scope,ticket) && selected === card;
    try {
      const client = await verifiedClient(scope); if (!current()) return;
      const paired = card.route === 'pairs';
      const fresh = !paired && await readWeekendMatch(client, card, scope.userId, { forPlay:true }); if (!current()) return;
      await verifiedClient(scope); if (!current()) return;
      const m = fresh?.assignment?.matches;
      if (m) {
        const actual = nativeSetup(m, fresh.squad?.texas_scramble_sessions, fresh.rounds[0]);
        if ((m.cup_tee_id ?? null) !== (card.match.cup_tee_id ?? null) || actual.courseId !== card.courseId || actual.teeId !== card.teeId) {
          throw new Error('Configured matchup changed');
        }
      }
      const key = paired ? JSON.stringify([card.cardId, card.courseId, card.teeId, card.planVersion]) : nativeBinding(fresh, scope.userId);
      if (sameTarget(retained?.card,card) && retained.key !== key && !discardOK()) { await visit(null,card.cardId); return; }
      if (sameTarget(retained?.card,card) && retained.key === key) {
        selected = retained.card; body.hidden = false; say('');
        if (retained.native) { workspace.hidden = false; openNative(fresh, true); }
        else await retained.controller?.refresh?.();
        return;
      }
      dispose();
      const record = { card, key }; retained = record;
      const sameRecord = () => retained === record && selected === card && sameScope(scope);
      // A posted hole can finish off-screen. A hidden form cannot start another write.
      const isCurrent = () => sameRecord() && (!view.hidden || busy());
      if (paired) {
        const { mount } = await import('./pair-scramble.js?v=cup-play-1'); if (!current()) return;
        const abort = record.abort = new AbortController();
        body.hidden = false; say('');
        await mount(body, { mode:'member', userId:scope.userId, tournament:scope.tournament, signal:abort.signal, memberCard:card,
          isVisible: () => isCurrent() && !view.hidden && !cardPanel.hidden && !document.hidden,
          client: { async rpc(...args) {
            const sdk = await verifiedClient(scope);
            if (!isCurrent()) throw new Error('The selected matchup changed.');
            return sdk.rpc(...args);
          } }, onCardState: controller => { record.controller = controller; } });
      } else if (m.cup_tee_id) {
        const { mountCupSideCard } = await import('./cup-side-card.js?v=cup-play-1'); if (!current()) return;
        if (!document.querySelector('link[data-cup-side-style]')) {
          const style = document.createElement('link'); style.rel = 'stylesheet'; style.dataset.cupSideStyle = '';
          style.href = new URL('../cup-side-card.css?v=cup-play-1', import.meta.url).href; document.head.append(style);
        }
        body.hidden = false;
        record.controller = mountCupSideCard(body, { getClient: () => verifiedClient(scope), userId:scope.userId, tournamentId:scope.tournament.id,
          matchId:m.id, teeId:m.cup_tee_id, isCurrent,
          onSettled: completion => { if (sameRecord() && completion.finalized) onSettled?.({ ...m, status:'final', match_segments:fresh.segments }); },
          onComplete: async completion => {
            if (sameRecord() && await verifyActor(scope) && sameRecord()) return onComplete?.(m,completion);
          } });
        say('');
      } else {
        // Never guess a legacy tee from the catalog or another member's round.
        const setup = fresh.squad?.texas_scramble_sessions ?? fresh.rounds[0];
        const course = scope.courses.find(c => c.id === setup?.course_id);
        const tee = course?.tees.find(t => t.id === setup.tee_id);
        const outcomes = !fresh.squad && assignedSegmentsForPlayer(fresh.segments, scope.userId).filter(s => s.entry_mode === 'hole_outcomes');
        if ((!tee?.holes?.length || (m.course_id && m.course_id !== setup.course_id)) && !outcomes?.length) {
          say('Ask the organizer to finish setting up this scorecard.'); return;
        }
        record.native = true; workspace.hidden = false;
        root.querySelector('[data-cup-label]').textContent = [card.label, ...card.lines].join(' · ');
        record.controller = openNative(fresh, false); say('');
      }
    } catch { if (current()) { body.hidden = true; workspace.hidden = true; say('This matchup could not be verified. Go back to your matchups and try again.'); } }
  }
  function suspend() { ++epoch; }
  // On demand only. Use the same physical cards as Play, including the published
  // sheet for pairs. Never substitute the time a golfer started entering scores.
  async function calendarStarts(courseId, start, end) {
    const scope = context(), ticket = epoch;
    const check = async () => {
      const auth = await getSession();
      if (!sameScope(scope) || auth?.user?.id !== scope.userId || ticket !== epoch) throw new Error('Playing account changed');
    };
    await check();
    const client = await getClient();
    const [source, roster] = await Promise.all([
      readWeekendCards(client, scope.edition, scope.userId, true, { forPlay: true }),
      readCompetitionPlayers(client, scope.edition),
    ]);
    await check();
    const people = new Map(roster.map(p => [p.id, p]));
    if (!people.has(scope.userId)) throw new Error('Playing membership changed');
    const times = descriptions(source, { ...scope, people })
      .filter(card => card.courseId === courseId && card.time >= Date.parse(start) && card.time <= Date.parse(end))
      .map(card => new Date(card.time).toISOString());
    return [...new Set(times)];
  }
  async function visit(target = null, focusId = null) {
    if (busy()) { say('Let your scorecard finish saving before switching matchups.'); return; }
    const ticket = ++epoch, scope = context();
    if (!sameScope(scope)) { lockAccess(); return; }
    selected = null; panel.hidden = false; cardPanel.hidden = true; workspace.hidden = true;
    if (!dirty()) dispose();
    list.replaceChildren(); say('Checking your matchups…');
    if (!live(scope,ticket)) return;
    try {
      const client = await verifiedClient(scope); if (!live(scope,ticket)) return;
      const edition = scope.tournament.id;
      const [source, roster] = await Promise.all([readWeekendCards(client, edition, scope.userId, true, { forPlay: true }), readCompetitionPlayers(client, edition)]);
      if (!live(scope,ticket)) return;
      await verifiedClient(scope); if (!live(scope,ticket)) return;
      const cards = descriptions(source, { ...scope, edition, people: new Map(roster.map(p => [p.id, p])) });
      for (const card of cards) {
        const li = document.createElement('li'), button = document.createElement('button');
        button.type = 'button'; button.dataset.cupMatchId = card.cardId;
        button.append(node('strong', card.name), node('span', card.label), ...card.lines.map(line => node('span', line)));
        button.addEventListener('click', () => { if (!panel.hidden && list.contains(button)) void open(card,scope); });
        li.append(button); list.append(li);
        if (card.cardId === focusId) button.focus();
      }
      say(cards.length ? '' : 'You have no assigned Cup matchups.');
      if (target) {
        const exact = cards.find(c => sameTarget(c,target));
        if (exact) await open(exact,scope); else say('That matchup is no longer assigned to you.');
      }
    } catch { if (live(scope,ticket)) say('Your matchups could not be verified. Reopen Play to try again.'); }
  }
  back.addEventListener('click', () => { void visit(null,selected?.cardId); });
  const isOpenNative = id => retained?.native && selected === retained.card && selected.cardId === id && !workspace.hidden && !view.hidden && sameScope(initial);
  async function recheck() {
    if (view.hidden || document.hidden || accessLost) return;
    try { await verifyActor(initial); } catch { lockAccess(); }
  }
  window.addEventListener('focus', recheck);
  window.addEventListener('pageshow', recheck);
  document.addEventListener('visibilitychange', recheck);
  return { visit, suspend, calendarStarts, isBusy:busy, hasDraft:dirty, isOpenNative,
    async verifyNative(id) { return isOpenNative(id) && await verifyActor(initial) && isOpenNative(id); } };
}
