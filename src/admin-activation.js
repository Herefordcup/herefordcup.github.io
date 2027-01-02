const steps = {
  setup: {
    label: 'Preseason', next: 'open', action: 'Publish pairings and standings',
    detail: 'Pairings and points are hidden from the public. Check the saved pairings before publishing.',
    consequence: 'The public home page can show player names, saved pairings and Cup standings. Mark the tournament live separately when play starts.',
  },
  open: {
    label: 'Open', next: 'live', action: 'Mark tournament live',
    detail: 'Public pairings and standings are enabled. Mark the tournament live when play starts.',
    consequence: 'This shows that play is underway. Pairings and standings stay public. Golfers still score on their assigned cards.',
  },
  live: { label: 'Live', detail: 'Play is underway. Pairings and Cup standings remain public.' },
};
const editionName = row => row.name.includes(row.edition_year) ? row.name : `${row.name} (${row.edition_year})`;
const unavailable = 'Organizer access or tournament status could not be verified. Select Refresh status to check again.';
const unconfirmed = 'The change is not confirmed. Select Refresh status to check the saved tournament before trying again.';
const refusals = {
  '42501': 'Change refused. Organizer access is required for this tournament.',
  P0001: 'The tournament changed or closed. Select Refresh status to review it again.',
  HC070: 'Change refused to protect player access. Ask a site administrator to resolve the status conflict, then select Refresh status.',
};

async function bounded(request) {
  const controller = new AbortController();
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(Error('Status check timed out')); }, 15_000);
    });
    return await Promise.race([request.abortSignal ? request.abortSignal(controller.signal) : request, timeout]);
  } finally { clearTimeout(timer); }
}

// Tools and Needs attention share one control. Its target comes from the authorized
// workspace, never the selected match, another form, or a status in the URL.
export function createTournamentActivation(host, { getTournament, getClient, actor, verifyActor, onVerified }) {
  const heading = host.querySelector('h2'), detail = host.querySelector('#activationDetail');
  const advance = host.querySelector('#advanceTournament'), refresh = host.querySelector('#refreshTournamentStatus');
  const message = host.querySelector('[role=status]');
  let view, saving = false;
  const current = v => v && v === view && !v.signal.aborted && location.href === v.href
    && !document.hidden && host.checkVisibility() && !host.closest('[inert]');

  async function read(client, target) {
    const [source, archive] = await Promise.all([
      client.from('tournaments').select('id,name,slug,edition_year,starts_on,ends_on,status,updated_at').eq('id',target.id).maybeSingle(),
      client.from('legacy_editions').select('source_tournament_id').eq('source_tournament_id',target.id).maybeSingle(),
    ]);
    await verifyActor(client, target.id);
    const row = source.data;
    if (source.error || archive.error || row?.id !== target.id || row.edition_year !== target.edition_year
      || row.slug !== target.slug || typeof row.name !== 'string' || !row.name.trim()
      || typeof row.updated_at !== 'string' || !Number.isFinite(Date.parse(row.updated_at))) throw Error(unavailable);
    if (['complete','archived'].includes(row.status) || archive.data?.source_tournament_id === row.id) return null;
    if (!Object.hasOwn(steps,row.status) || archive.data !== null) throw Error(unavailable);
    return row;
  }

  function display(v, row, notice = '') {
    v.row = row;
    const step = row && steps[row.status];
    heading.textContent = row ? `${step.label} · ${editionName(row)}` : 'Tournament status';
    detail.textContent = step?.detail || '';
    advance.hidden = !step?.next;
    advance.textContent = step?.action || '';
    message.textContent = notice;
    if (row) onVerified(row);
  }

  async function check(requestChange = false) {
    const v = view;
    if (!current(v) || saving || v.busy || (requestChange && (advance.disabled || !v.row))) return;
    v.busy = refresh.disabled = advance.disabled = true;
    message.textContent = 'Checking tournament status…';
    let sent = false;
    try {
      const client = await getClient();
      const row = await bounded(read(client, v.target));
      if (!current(v)) return;
      if (!row) return display(v, null, 'This tournament is complete or archived.');
      if (!requestChange) return display(v, row);
      if (row.status !== v.row.status || row.updated_at !== v.row.updated_at || row.name !== v.row.name
        || row.starts_on !== v.row.starts_on || row.ends_on !== v.row.ends_on) {
        return display(v, row, 'The tournament changed. Review its status before confirming again.');
      }
      const step = steps[row.status];
      if (!step.next) return;
      const question = [
        `${editionName(row)}: ${step.label} → ${steps[step.next].label}`,
        `${step.action}? ${step.consequence}`,
        'Teams, draft picks and scores won’t change. No email is sent. You can’t undo this in Admin.',
      ].join('\n\n');
      if (!confirm(question)) {
        return display(v, row, 'Cancelled. No change was made.');
      }
      if (!current(v)) return;
      sent = saving = true;
      message.textContent = 'Saving tournament status…';
      // Even a well-formed reply is not a readback. Conversely, a lost reply
      // may follow a commit. In either case read this edition, never retry a write.
      let reply;
      try {
        reply = await bounded(client.rpc('advance_tournament_status', {
          target_tournament_id:row.id, expected_status:row.status, confirmed_status:step.next,
          expected_updated_at:row.updated_at, expected_actor_id:actor,
          expected_edition:{name:row.name, slug:row.slug, edition_year:row.edition_year, starts_on:row.starts_on, ends_on:row.ends_on},
        }));
      } catch (error) { reply = { error }; }
      const code = reply?.error?.code;
      if (Object.hasOwn(refusals, code)) {
        if (current(v)) display(v, null, refusals[code]);
        return;
      }
      const receipt = reply?.data;
      const changed = !reply?.error && receipt?.tournament_id === row.id && receipt.edition_year === row.edition_year
        && receipt.status === step.next && receipt.changed === true;
      const saved = await bounded(read(client, v.target));
      if (saved?.status !== step.next) throw Error(unconfirmed);
      if (!current(v)) return onVerified(saved); // Keep the exact Finish option current, not the departed view.
      display(v, saved, `${changed ? 'Saved and verified' : 'Verified'} tournament status: ${steps[saved.status].label}.`);
    } catch {
      if (current(v)) display(v, null, sent ? unconfirmed : unavailable);
    } finally {
      v.busy = false;
      if (sent) saving = false;
      if (current(v)) {
        refresh.disabled = false;
        advance.disabled = advance.hidden;
        if (requestChange && document.activeElement === document.body) message.focus({preventScroll:true});
      } else if (sent && current(view)) void check();
    }
  }

  advance.addEventListener('click', () => check(true));
  refresh.addEventListener('click', () => check());
  window.addEventListener('focus', () => check());
  document.addEventListener('visibilitychange', () => check());
  return signal => {
    let target;
    try { target = getTournament(); } catch { return; } // No unique current edition.
    if (!target?.id || !actor || signal.aborted) return;
    view = { target, signal, href:location.href };
    signal.addEventListener('abort', () => { view = null; host.hidden = true; advance.disabled = true; }, {once:true});
    refresh.disabled = advance.disabled = true;
    display(view, null, saving ? 'Saving tournament status…' : '');
    host.hidden = false;
    void check();
  };
}
