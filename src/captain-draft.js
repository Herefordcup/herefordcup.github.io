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
const finished = draft => draft?.status==='complete' || draft?.status==='closed';
const unknownIndex = 'Index unavailable';
function handicapLabel(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim()))) return unknownIndex;
  const index = Number(value);
  if (!Number.isFinite(index) || index < -10 || index > 54 || !Number.isInteger(index * 10)) return unknownIndex;
  // The stored negative index is a plus handicap in golf notation; scratch is a real zero.
  return `Index ${index < 0 ? '+' : ''}${Math.abs(index).toFixed(1)}`;
}
function playerIndexes(players) {
  return new Map((Array.isArray(players) ? players : []).filter(p => p?.id).map(p => [p.id,handicapLabel(p.handicap)]));
}
function playerRow(player, indexes, note) {
  const row = element('li',null,'draft-player');
  const who = element('span',null,'draft-identity');
  who.append(element('span',player.name));
  if (note) who.append(element('small',note));
  row.append(who,element('span',indexes.get(player.id) ?? unknownIndex,'draft-index'));
  return row;
}
function teamBoard(teams, entries, indexes, turnSide) {
  const board = element('div',null,'draft-board');
  for (const [side,name] of Object.entries(sides)) {
    const team = element('section',null,'draft-team');
    team.setAttribute('aria-label',`${name} team`);
    const heading = element('div',null,'draft-team-heading');
    heading.append(element('h3',`${name} team (${teams[side].length})`));
    if (side===turnSide) heading.append(element('span','Picking now'));
    team.append(heading);
    const list = element('ul');
    for (const p of teams[side]) {
      const entry=entries.get(p.id);
      const note=!entry ? 'Outside draft' : entry.side===null ? 'Not drafted'
        : entry.side!==side ? `Draft side: ${sides[entry.side]}` : entry.is_captain ? 'Captain' : '';
      list.append(playerRow(p,indexes,note));
    }
    team.append(list.childElementCount ? list : element('p','No current players.'));
    board.append(team);
  }
  return board;
}
function earlyCloseSummary(entries, active) {
  const undrafted=entries.filter(p=>p.side===null).length;
  const eligible=entries.filter(p=>p.side!==null && active.get(p.id)?.team===p.side);
  const sidesCount=Object.entries(sides).map(([side,name])=>`${eligible.filter(p=>p.side===side).length} ${name}`).join(', ');
  const changed=entries.length-undrafted-eligible.length;
  return `Friday pairings: ${eligible.length} eligible (${sidesCount}). Undrafted: ${undrafted} (not included).`
    + (changed ? ` No longer active on their recorded side: ${changed}.` : '') + ' Team and undrafted lists show current members.';
}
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
  if (roster.length < 3) {
    return element('p','A draft needs two captains and at least one other active golfer. Review the active roster, then refresh.');
  }
  const choices = roster.map(p => [p.id, sides[p.team] ? `${p.name} · Team ${sides[p.team]}` : p.name]);
  const form = element('form',null,'stack-form');
  const fields = element('div',null,'admin-fields');
  form.append(element('p','Choose two captains and the golfers they’ll draft. When you start, the captains take the sides you choose. Golfers in the pool come off their current teams until picked. Everyone else stays put.'),fields);
  const captains = Object.entries(sides).map(([side,name]) => selectField(fields,`${name} captain`,
    [['','Choose a captain'],...choices],saved[side]));
  const first = selectField(fields,'First pick',[['','Choose a side'],...Object.entries(sides)],saved.first);
  const order = selectField(fields,'Pick order',[['alternating','Alternating'],['snake','Snake']],saved.order);
  const pool = element('details');
  const summary = element('summary');
  pool.open = saved.poolOpen;
  pool.addEventListener('toggle',() => { if (pool.isConnected) saved.poolOpen=pool.open; });
  const group = element('fieldset');
  group.append(element('legend','Select participating golfers'));
  const checks = choices.map(([id,text]) => {
    const label = element('label',null,'check-label');
    const check = element('input');
    check.type='checkbox'; check.value=id; check.checked=saved.pool.has(id);
    label.append(check,document.createTextNode(text)); group.append(label);
    return check;
  });
  pool.append(summary,group);
  const preview=element('fieldset');
  const changes=element('ul');
  preview.append(element('legend','Preset teams that will change'),changes);
  const submit = button('Start draft',true);
  submit.type='submit';
  form.append(pool,preview,submit);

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
    const participants=roster.filter(p=>p.id===blue || p.id===white || saved.pool.has(p.id));
    const replacements=[];
    for (const p of participants) {
      const target=p.id===blue?'cardinal':p.id===white?'silver':null;
      if (p.team && target!==p.team) replacements.push(element('li',`${p.name}: Team ${sides[p.team]} → ${target?`Team ${sides[target]} (captain)`:'available to pick'}`));
    }
    changes.replaceChildren(...replacements);
    preview.hidden=!replacements.length;
    summary.textContent=`Participating pool (${saved.pool.size} selected)`;
    submit.disabled=!blue || !white || blue===white || !saved.first || !saved.pool.size;
    return replacements.length ? Object.fromEntries(participants.map(p=>[p.id,p.team])) : null;
  }
  form.addEventListener('change',sync);
  form.addEventListener('submit',e => {
    e.preventDefault(); const expected=sync();
    if (!submit.disabled) start({ blue_captain_id:saved.cardinal,white_captain_id:saved.silver,pool_ids:[...saved.pool],
      first_side:saved.first,pick_order:saved.order,...(expected?{expected_teams:expected}:{}) });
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
    for (const item of items) list.append(typeof item==='string' ? element('li',item) : item);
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
  const root = element('div', null, 'competition-tool captain-draft');
  const refresh = button('Refresh');
  const message = element('p');
  message.setAttribute('role','status');
  message.tabIndex=-1;
  const turn = element('p',null,'draft-turn');
  turn.setAttribute('aria-live','polite');
  turn.setAttribute('aria-atomic','true');
  const body = element('div');
  const handoff = element('div');
  root.append(refresh, message, turn, body);
  container.replaceChildren(root);
  const event = ctx.tournament?.id;
  let indexes = playerIndexes(ctx.players);
  let alive = !ctx.signal?.aborted, reading = false, writing = false, state = null;
  let epoch=0, timer=null;
  const lifetime = new AbortController();
  const saved = { cardinal:'',silver:'',first:'',order:'alternating',pool:new Set(),poolOpen:false };
  const opened = new Set();
  let choice='';
  const visible = () => alive && root.isConnected && !document.hidden && (ctx.isVisible?.() ?? true);
  const choosing = () => body.contains(document.activeElement) && Boolean(document.activeElement.closest('form'));

  // An error clears the actionable state. Keep the comparison key until this mount ends.
  let lastSnapshotKey = null;
  function recordSnapshot(next, key = JSON.stringify(next)) {
    const changed = lastSnapshotKey !== null && key !== lastSnapshotKey;
    lastSnapshotKey = key;
    if (changed) root.dispatchEvent(new CustomEvent('captain-draft:changed',{
      bubbles:true,detail:{ tournamentId:event,version:next.version },
    }));
    // The member roster may predate even our first successful read. Never broadcast its comparison key.
    ctx.reconcileDraft?.(ctx.userId, event, key);
  }

  function schedule() {
    if (alive && state?.status==='open' && state.writable) {
      timer ??= setInterval(() => { if (root.isConnected) load({automatic:true}); else cleanup(); },30_000);
    } else { clearInterval(timer); timer=null; }
  }

  async function requestData(name, args = {}) {
    const request = ctx.client.rpc(name, { target_tournament_id:event, ...args });
    const { data,error } = await (request.abortSignal ? request.abortSignal(lifetime.signal) : request);
    if (error) throw error;
    return data;
  }
  async function showHandoff() {
    if (!finished(state) || state.writable!==true || !visible()) return;
    const ticket=epoch;
    try {
      // Finished snapshots have no can_start/can_close. This exact-edition predicate also verifies nonplaying global admins.
      const organizer=await requestData('is_tournament_admin');
      if (organizer!==true || ticket!==epoch || !visible() || ctx.tournament?.id!==event) return;
      const link=element('a','Build Friday pairings','button button-primary');
      link.href=`admin.html?tool=friday&edition=${encodeURIComponent(event)}`;
      handoff.replaceChildren(link);
    } catch { /* Without positive role proof, keep the draft readable but omit organizer navigation. */ }
  }
  async function rpc(name, args) {
    const data = await requestData(name,args);
    if (!data || data.tournament_id !== event || !Array.isArray(data.roster) || !Array.isArray(data.entries)) {
      throw new Error('No current draft data was returned.');
    }
    return data;
  }
  function draw() {
    body.replaceChildren();
    if (!state || state.status==='not_started') turn.textContent='';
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
    if (turn.textContent!==label) turn.textContent=label;
    const active = new Map(shown.roster.map(p=>[p.id,p]));
    const entries = new Map(shown.entries.map(p=>[p.id,p]));
    const teams = Object.fromEntries(Object.keys(sides).map(side=>[side,shown.roster.filter(p=>p.team===side)]));
    const counts = element('p',null,'draft-counts');
    counts.append(element('strong',`Blue ${teams.cardinal.length} · White ${teams.silver.length}`));
    const mySide=active.get(ctx.userId)?.team;
    if (sides[mySide]) counts.append(element('span',`Your team: ${sides[mySide]}`));
    body.append(counts);
    if (shown.status==='closed') body.append(element('p',earlyCloseSummary(shown.entries,active)));
    if (finished(shown)) body.append(handoff);
    body.append(element('p',`${shown.pick_order==='snake'?'Snake':'Alternating'} order · ${sides[shown.first_side]} first.`));
    const captains = shown.entries.filter(p => p.is_captain);
    body.append(element('p',`Captains: ${Object.entries(sides).map(([side,name]) => `${name} — ${captains.find(p => p.side===side)?.name ?? 'Unknown'}`).join(' · ')}`));
    const remaining = shown.entries.filter(p => p.side===null && active.has(p.id)).map(p=>active.get(p.id));
    const captain = captains.find(p => p.side===shown.next_side);
    if (live && shown.can_pick && captain?.id===ctx.userId) {
      const form = element('form',null,'stack-form draft-pick');
      const select = selectField(form,'Choose player',[['','Choose a golfer'], ...remaining.map(p => [p.id,`${p.name} · ${indexes.get(p.id) ?? unknownIndex}`])],choice);
      const submit = button('Confirm pick',true);
      submit.type='submit';
      const selected = element('p',null,'draft-selected');
      // Native selects can clip long options on a phone. Keep type-ahead by name and wrap the full choice below.
      selected.setAttribute('aria-hidden','true');
      const syncChoice = () => {
        choice=select.value; submit.disabled=!choice; selected.hidden=!choice;
        selected.textContent=choice ? `Selected: ${select.selectedOptions[0].text}` : '';
      };
      select.addEventListener('change',syncChoice); syncChoice();
      form.append(selected,submit);
      form.addEventListener('submit',e => {
        e.preventDefault();
        if (select.value && remaining.some(p => p.id===select.value)) {
          save('pick_captain_draft',{ player_id:select.value,expected_version:shown.version },'Pick recorded.');
        }
      });
      body.append(form);
    }
    body.append(teamBoard(teams,entries,indexes,live ? shown.next_side : null));
    if (remaining.length) body.append(disclosure(live?'Available players':'Not drafted',remaining.map(p => playerRow(p,indexes)),false,opened));
    const picks = shown.entries.filter(p => p.pick_no!==null).map(p => `${sides[p.side]}: ${p.name}`);
    body.append(disclosure('Pick history',picks,true,opened));
    if (ctx.mode==='admin' && shown.can_close) {
      body.append(closeControl(() => save('close_captain_draft',{expected_version:shown.version},'Draft closed.')));
    }
  }
  async function save(name,args,success) {
    if (writing || !visible()) return;
    ++epoch; reading=false; // A late background read must not undo the newer write.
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
        if (state) recordSnapshot(state);
        await showHandoff();
      }
    }
  }
  async function load({automatic=false,initial=false} = {}) {
    if (reading || writing || !visible() || (automatic && choosing())) return;
    if (!event || !ctx.userId) { message.textContent='Sign in and select a tournament to see its draft.'; return; }
    const requestEpoch=++epoch;
    const current = () => alive && requestEpoch===epoch && (!automatic || (visible() && !choosing()));
    reading=true;
    handoff.replaceChildren();
    if (!automatic) message.textContent='Loading draft…';
    try {
      const next = await rpc('get_captain_draft');
      if (!current()) return;
      const key = JSON.stringify(next), changed = key !== lastSnapshotKey;
      let fresh=indexes, warning='';
      // The hub supplies fresh indexes on mount. Unchanged background polls need only the draft snapshot.
      if (!initial && ctx.refreshPlayers && next.status!=='not_started' && (!automatic || changed)) {
        try { fresh=playerIndexes(await ctx.refreshPlayers()); }
        catch { fresh=new Map(); warning='Handicap indexes unavailable. Refresh to try again.'; }
        if (!current()) return;
      }
      const indexesChanged = next.roster.some(p => fresh.get(p.id)!==indexes.get(p.id));
      indexes=fresh;
      // Do not replace a select, disclosure or focused node for an unchanged read.
      if (!state || changed || indexesChanged) { state=next; draw(); }
      recordSnapshot(next,key);
      if (!automatic || warning) message.textContent=warning;
      await showHandoff();
    } catch (error) {
      if (!alive || requestEpoch!==epoch) return;
      state=null; draw();
      message.textContent=error?.message || 'Draft unavailable. Refresh to try again.';
    } finally {
      if (requestEpoch===epoch) { reading=false; schedule(); }
    }
  }
  refresh.addEventListener('click',() => load());
  // Recheck a finished handoff on return, and a member's board when its own disclosure reopens.
  const memberDisclosure=container.closest('details[data-competition-member="draft"]');
  let wasVisible=visible(), wasOpen=memberDisclosure?.open;
  function displayChanged() {
    const now=visible(), open=memberDisclosure?.open, toggled=open!==wasOpen;
    wasOpen=open;
    if (now===wasVisible) return;
    wasVisible=now;
    if (!finished(state) && !toggled) return;
    if (now) void load({automatic:Boolean(state)});
    else { ++epoch; reading=false; handoff.replaceChildren(); }
  }
  const displayObserver=new MutationObserver(displayChanged);
  for (let host=container; host; host=host.parentElement) {
    displayObserver.observe(host,{attributes:true,attributeFilter:['open','hidden','data-admin-route']});
  }
  document.addEventListener('visibilitychange',displayChanged,{signal:lifetime.signal});
  function cleanup() {
    alive=false; ++epoch; clearInterval(timer); displayObserver.disconnect(); lifetime.abort(); root.remove();
    ctx.signal?.removeEventListener('abort',cleanup);
  }
  ctx.signal?.addEventListener('abort',cleanup,{ once:true });
  if (!alive) { cleanup(); return cleanup; }
  await load({initial:true});
  return cleanup;
}
