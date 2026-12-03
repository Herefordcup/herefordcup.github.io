import { onFileHandicap } from './profile-handicap.js?v=weekend-flow-1';

// The public site consumes an aggregate in its existing preview. This member
// read is deliberately additive: it never replaces or double-counts old results.
export async function readCompetitionSummary(client, tournamentId) {
  if (!tournamentId) throw new Error('Choose a tournament first.');
  const { data, error } = await client.rpc('get_competition_totals', { target_tournament_id: tournamentId });
  if (error) throw new Error(error.message || 'Competition totals unavailable.');
  const validPoints = n => Number.isFinite(n) && n >= 0;
  if (!data || !validPoints(data.blue) || !validPoints(data.white) || !Number.isInteger(data.event_count)
      || !Number.isInteger(data.pending_count) || data.pending_count < 0 || data.pending_count > data.event_count) {
    throw new Error('Competition totals unavailable.');
  }
  return { blue: data.blue, white: data.white, event_count: data.event_count, pending_count: data.pending_count };
}

const features = new Map([
  ['draft', () => import('./captain-draft.js?v=draft-handoff-1')],
  ['pairs', () => import('./pair-scramble.js?v=cup-play-1')],
  ['skills', () => import('./skills-contests.js?v=skills-result-1')],
  ['friday', () => import('./friday-tee-sheet.js?v=cup-rules-2027-1')],
  ['attention', () => import('./organizer-attention.js?v=weekend-flow-1')],
]);

// Read this edition again when opening a tool: an intervening captain's pick
// must not leave the organizer planning pairs from yesterday's cached roster.
export async function readCompetitionPlayers(client, tournamentId) {
  const { data, error } = await client.from('tournament_memberships')
    .select('user_id,status,role,team,profiles!tournament_memberships_user_id_fkey(display_name,handicap_index,handicap_needs_entry)')
    .eq('tournament_id', tournamentId).eq('status', 'active').order('user_id');
  if (error || !Array.isArray(data)) throw new Error('The active roster could not be loaded.');
  return data.map(row => ({ id: row.user_id, name: row.profiles?.display_name || 'Player', team: row.team,
    role: row.role, handicap: onFileHandicap(row.profiles) })).sort((a, b) => a.name.localeCompare(b.name));
}

export function installCompetitionTools(root, mode, getContext) {
  const lifecycle = new AbortController();
  const { signal } = lifecycle;
  const mounted = new Map();
  function discard(host) {
    const record = mounted.get(host);
    if (!record) return;
    mounted.delete(host);
    record.controller.abort();
    if (typeof record.dispose === 'function') record.dispose();
  }
  async function open(key) {
    if (!features.has(key) || signal.aborted || root.hidden) return;
    if (mode!=='admin' && (key==='friday' || key==='attention')) return;
    const host = root.querySelector(`[data-competition-slot="${key}"]`);
    if (!host || mounted.has(host)) return;
    const record = { controller: new AbortController() };
    const current = () => !signal.aborted && !record.controller.signal.aborted && root.contains(host);
    const isVisible = () => current() && !document.hidden && !root.hidden && host.checkVisibility()
      && (mode !== 'member' || host.closest('details').open);
    if (!isVisible()) return;
    mounted.set(host, record); // A verified replacement slot gets its own fresh mount.
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    status.textContent = 'Loading tournament tool…';
    host.replaceChildren(status);
    try {
      const context = await getContext();
      if (!current()) return;
      if (!context?.userId || !context.tournament?.id || !context.client) throw new Error('No current tournament is available for this account.');
      const refreshPlayers = () => readCompetitionPlayers(context.client, context.tournament.id);
      const players = key==='attention' ? [] : await refreshPlayers();
      if (!current()) return;
      const module = await features.get(key)();
      if (!current()) return;
      const dispose = await module.mount(host, { ...context, players, refreshPlayers, mode, signal:record.controller.signal, isVisible });
      if (!current()) { if (typeof dispose === 'function') dispose(); }
      else record.dispose = dispose;
    } catch (error) {
      if (!current()) return;
      discard(host);
      status.textContent = error.message || 'This tournament tool could not be opened.';
      const retry = document.createElement('button');
      retry.type = 'button'; retry.className = 'button'; retry.dataset.loadCompetition = key; retry.textContent = 'Try again';
      host.replaceChildren(status, retry);
    }
  }
  root.addEventListener('hereford:discard-competition-slot', event => discard(event.target), { signal });
  root.addEventListener('click', event => {
    const trigger = event.target.closest('[data-load-competition]');
    if (trigger) void open(trigger.dataset.loadCompetition);
  }, { signal });
  root.addEventListener('toggle', event => {
    const detail = event.target;
    if (detail.open && detail.dataset.competitionMember) void open(detail.dataset.competitionMember);
  }, { capture: true, signal });
  const sync = () => {
    if (mode === 'admin') void open(root.dataset.adminRoute);
    else for (const detail of root.querySelectorAll('details[data-competition-member][open]')) void open(detail.dataset.competitionMember);
  };
  const observer = new MutationObserver(sync);
  if (mode === 'admin') observer.observe(root, { attributes: true, attributeFilter: ['data-admin-route', 'hidden'] });
  document.addEventListener('visibilitychange', sync, { signal });
  sync();
  function dispose() {
    if (signal.aborted) return;
    lifecycle.abort(); observer.disconnect();
    for (const host of mounted.keys()) discard(host);
  }
  window.addEventListener('pagehide', event => { if (!event.persisted) dispose(); }, { signal });
  return dispose;
}
