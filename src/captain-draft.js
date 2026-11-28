// Authenticated competition tool. The server, never the mounting route, grants actions.
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function button(text, primary = false) {
  const node = element('button', text, primary ? 'button button-primary' : 'button');
  node.type = 'button';
  return node;
}

const sides = { cardinal:'Blue', silver:'White' };
let fieldNumber = 0;
function selectField(parent, title, choices, value) {
  const field = element('div');
  const select = element('select');
  const label = element('label',title);
  label.htmlFor = select.id = `captain-draft-field-${++fieldNumber}`;
  for (const [id,name] of choices) select.add(new Option(name,id));
  select.value = choices.some(([id]) => id===value) ? value : '';
  field.append(label,select); parent.append(field);
  return select;
}

function setupForm(roster, saved, start) {
  const unassigned = roster.filter(p => p.team===null);
  const captainsNeeded = Object.keys(sides).filter(side => !roster.some(p => p.team===side)).length;
  if (unassigned.length <= captainsNeeded) {
    return element('p','A draft needs two active captains on compatible sides and at least one other unassigned golfer. Review the active roster, then refresh.');
  }
  const form = element('form',null,'stack-form');
  const fields = element('div',null,'admin-fields');
  form.append(element('p','Choose the two captains and only the golfers who will be drafted. Existing team assignments stay in place.'),fields);
  const captains = Object.entries(sides).map(([side,name]) => selectField(fields,`${name} captain`,
    [['','Choose a captain'],...roster.filter(p => p.team===null || p.team===side).map(p => [p.id,p.name])],saved[side]));
  const first = selectField(fields,'First pick',[['','Choose a side'],...Object.entries(sides)],saved.first);
  const order = selectField(fields,'Pick order',[['alternating','Alternating'],['snake','Snake']],saved.order);
  const pool = element('details');
  const summary = element('summary');
  pool.open = saved.poolOpen;
  pool.addEventListener('toggle',() => { if (pool.isConnected) saved.poolOpen=pool.open; });
  const group = element('fieldset');
  group.append(element('legend','Select participating golfers'));
  const checks = unassigned.map(p => {
    const label = element('label',null,'check-label');
    const check = element('input');
    check.type='checkbox'; check.value=p.id; check.checked=saved.pool.has(p.id);
    label.append(check,document.createTextNode(p.name)); group.append(label);
    return check;
  });
  pool.append(summary,group);
  const submit = button('Start draft',true);
  submit.type='submit';
  form.append(pool,submit);

  function sync() {
    const [blue,white] = captains.map(select => select.value);
    for (const [i,select] of captains.entries()) {
      for (const opt of select.options) opt.disabled=Boolean(opt.value) && opt.value===(i===0?white:blue);
    }
    for (const check of checks) {
      check.disabled=check.value===blue || check.value===white;
      if (check.disabled) check.checked=false;
    }
    Object.assign(saved,{ cardinal:blue,silver:white,first:first.value,order:order.value,
      pool:new Set(checks.filter(c => !c.disabled && c.checked).map(c => c.value)) });
    summary.textContent=`Participating pool (${saved.pool.size} selected)`;
    submit.disabled=!blue || !white || blue===white || !saved.first || !saved.pool.size;
  }
  form.addEventListener('change',sync);
  form.addEventListener('submit',e => {
    e.preventDefault(); sync();
    if (!submit.disabled) start({ blue_captain_id:saved.cardinal,white_captain_id:saved.silver,pool_ids:[...saved.pool],
      first_side:saved.first,pick_order:saved.order });
  });
  sync();
  return form;
}

function disclosure(title, items, ordered, opened) {
  const details = element('details');
  details.append(element('summary',`${title} (${items.length})`));
  details.open=opened.has(title);
  details.addEventListener('toggle',() => {
    if (details.isConnected) { if (details.open) opened.add(title); else opened.delete(title); }
  });
  if (items.length) {
    const list = element(ordered?'ol':'ul');
    for (const text of items) list.append(element('li',text));
    details.append(list);
  } else details.append(element('p','None yet.'));
  return details;
}

function closeControl(confirm) {
  const details = element('details');
  const summary = element('summary','Close draft early');
  const form = element('form');
  const cancel = button('Cancel');
  const submit = button('Close and keep picks');
  submit.type='submit';
  cancel.addEventListener('click',() => { details.open=false; summary.focus(); });
  form.addEventListener('submit',e => { e.preventDefault(); if (details.open) confirm(); });
  form.append(element('p','Keep all picks and team assignments, then release the remaining players for manual roster edits. This draft cannot be restarted.'),cancel,submit);
  details.append(summary,form);
  return details;
}

export async function mount(container, ctx) {
  const root = element('div', null, 'competition-tool');
  const refresh = button('Refresh');
  const message = element('p');
  message.setAttribute('role','status');
  message.tabIndex=-1;
  const body = element('div');
  root.append(refresh, message, body);
  container.replaceChildren(root);
  const event = ctx.tournament?.id;
  let alive = !ctx.signal?.aborted, reading = false, writing = false, state = null;
  let epoch=0, timer=null;
  const lifetime = new AbortController();
  const saved = { cardinal:'',silver:'',first:'',order:'alternating',pool:new Set(),poolOpen:false };
  const opened = new Set();
  let choice='';
  const visible = () => alive && root.isConnected && !document.hidden && (ctx.isVisible?.() ?? true);
  const choosing = () => body.contains(document.activeElement) && Boolean(document.activeElement.closest('form'));

  function schedule() {
    if (alive && state?.status==='open' && state.writable) {
      timer ??= setInterval(() => { if (root.isConnected) load(true); else cleanup(); },30_000);
    } else { clearInterval(timer); timer=null; }
  }

  async function rpc(name, args = {}) {
    const request = ctx.client.rpc(name, { target_tournament_id:event, ...args });
    const { data,error } = await (request.abortSignal ? request.abortSignal(lifetime.signal) : request);
    if (error) throw error;
    if (!data || data.tournament_id !== event || !Array.isArray(data.roster) || !Array.isArray(data.entries)) {
      throw new Error('No current draft data was returned.');
    }
    return data;
  }
  function draw() {
    body.replaceChildren();
    if (!state) return;
    if (state.status==='not_started') {
      body.append(element('p',state.writable?'The captain draft has not started.':'No draft was recorded for this closed tournament.'));
      if (ctx.mode==='admin' && state.can_start) {
        body.append(setupForm(state.roster,saved,args => save('start_captain_draft',args,'Draft started.')));
      }
      return;
    }
    const shown = state;
    const live = shown.status==='open' && shown.writable && !shown.roster_conflict;
    const label = shown.status==='complete' ? 'Draft complete.' : shown.status==='closed' ? 'Draft closed. Recorded picks have been kept.'
      : !shown.writable ? 'Tournament closed. This draft is read-only.' : shown.roster_conflict ? 'The roster changed. Picks are paused; an organizer can close the draft and keep its selections.'
      : `Pick ${shown.version}: ${sides[shown.next_side]}'s turn.`;
    body.append(element('p',label),element('p',`${shown.pick_order==='snake'?'Snake':'Alternating'} order · ${sides[shown.first_side]} first.`));
    const captains = shown.entries.filter(p => p.is_captain);
    body.append(element('p',`Captains: ${Object.entries(sides).map(([side,name]) => `${name} — ${captains.find(p => p.side===side)?.name ?? 'Unknown'}`).join(' · ')}`));
    const remaining = shown.entries.filter(p => p.side===null);
    const captain = captains.find(p => p.side===shown.next_side);
    if (live && shown.can_pick && captain?.id===ctx.userId) {
      const form = element('form',null,'stack-form');
      const select = selectField(form,'Choose player',[['','Choose a golfer'], ...remaining.map(p => [p.id,p.name])],choice);
      const submit = button('Confirm pick',true);
      submit.type='submit'; submit.disabled=!select.value;
      select.addEventListener('change',() => { choice=select.value; submit.disabled=!choice; });
      form.append(submit);
      form.addEventListener('submit',e => {
        e.preventDefault();
        if (select.value && remaining.some(p => p.id===select.value)) {
          save('pick_captain_draft',{ player_id:select.value,expected_version:shown.version },'Pick recorded.');
        }
      });
      body.append(form);
    }
    const entries = new Map(shown.entries.map(p => [p.id,p]));
    for (const [side,name] of Object.entries(sides)) {
      const players = shown.roster.filter(p => p.team===side).map(p => {
        const entry=entries.get(p.id);
        return `${p.name}${entry?.is_captain && entry.side===side?' (captain)':!entry?' (outside draft)':''}`;
      });
      body.append(disclosure(`${name} team`,players,false,opened));
    }
    if (remaining.length) body.append(disclosure(live?'Available players':'Not drafted',remaining.map(p => p.name),false,opened));
    const picks = shown.entries.filter(p => p.pick_no!==null).map(p => `${sides[p.side]}: ${p.name}`);
    body.append(disclosure('Pick history',picks,true,opened));
    if (ctx.mode==='admin' && shown.can_close) {
      body.append(closeControl(() => save('close_captain_draft',{expected_version:shown.version},'Draft closed.')));
    }
  }
  async function save(name,args,success) {
    if (writing || !visible()) return;
    ++epoch; reading=false; // A late background read must not undo the newer write.
    const previousVersion=state?.version;
    const restoreFocus=body.contains(document.activeElement);
    writing=true; body.inert=true; refresh.disabled=true;
    message.textContent='Saving…';
    try {
      const next = await rpc(name,args);
      if (!alive) return;
      state=next; message.textContent=success;
    } catch (error) {
      if (!alive) return;
      // The write may have committed even if the response was lost. Reconcile
      // through a single read, never by retrying a start, pick or close.
      const reason=error?.message || 'Save could not be confirmed.';
      state=null;
      if (visible()) {
        try { const latest=await rpc('get_captain_draft'); if (alive) state=latest; }
        catch { /* Leave actions unavailable until a successful manual refresh. */ }
      }
      if (alive) message.textContent=`${reason} ${state?'Latest draft shown.':'Refresh before trying again.'}`;
    } finally {
      writing=false;
      if (alive) {
        body.inert=false; refresh.disabled=false; draw(); schedule();
        if (restoreFocus && visible() && document.activeElement===document.body) message.focus({preventScroll:true});
        if (state && state.version!==previousVersion) root.dispatchEvent(new CustomEvent('captain-draft:changed',{
          bubbles:true,detail:{ tournamentId:event,version:state.version },
        }));
      }
    }
  }
  async function load(automatic = false) {
    if (reading || writing || !visible() || (automatic && choosing())) return;
    if (!event || !ctx.userId) { message.textContent='Sign in and select a tournament to see its draft.'; return; }
    const requestEpoch=++epoch;
    reading=true;
    if (!automatic) message.textContent='Loading draft…';
    try {
      const next = await rpc('get_captain_draft');
      if (!alive || requestEpoch!==epoch || (automatic && (!visible() || choosing()))) return;
      // Do not replace a select, disclosure or focused node for an unchanged read.
      if (JSON.stringify(next)!==JSON.stringify(state)) { state=next; draw(); }
      if (!automatic) message.textContent='';
    } catch (error) {
      if (!alive || requestEpoch!==epoch) return;
      state=null; draw();
      message.textContent=error?.message || 'Draft unavailable. Refresh to try again.';
    } finally {
      if (requestEpoch===epoch) { reading=false; schedule(); }
    }
  }
  refresh.addEventListener('click',() => load());
  function cleanup() {
    alive=false; ++epoch; clearInterval(timer); lifetime.abort(); root.remove();
    ctx.signal?.removeEventListener('abort',cleanup);
  }
  ctx.signal?.addEventListener('abort',cleanup,{ once:true });
  if (!alive) { cleanup(); return cleanup; }
  await load();
  return cleanup;
}
