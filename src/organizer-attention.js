const contestNames = new Map([['long_drive','Long Drive'], ['cradle','The Cradle']]);
const PAGE_SIZE = 25;
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
const named = value => typeof value === 'string' && value.trim().length > 0;

// The server supplies facts, never URLs, markup or selectors.
function action(row, edition) {
  const route = (tool, target, title, detail) => ({ kind:row.kind, title, detail,
    href:`admin.html?${new URLSearchParams({tool,edition,...target})}` });
  if (row?.kind === 'handicap' && uuid(row.member) && named(row.name)) {
    return route('roster',{member:row.member},`Open ${row.name}’s handicap`,'Handicap not entered. Add the player’s index in the roster.');
  }
  if (row?.kind === 'pair' && uuid(row.pair) && named(row.name) && [1,2].includes(row.nine)
      && typeof row.started === 'boolean' && Number.isInteger(row.played) && row.played >= 0 && row.played < 9 && (row.started || row.played === 0)) {
    const detail = !row.started ? 'The other nine is settled. No score has been posted on this nine.' : row.played === 0
      ? 'One side has posted. The first hole on this nine is not decided yet.'
      : `${row.played} ${row.played === 1 ? 'hole' : 'holes'} decided; this nine is still open.`;
    return route('pairs',{pair:row.pair,nine:row.nine},`Review ${row.name} · ${row.nine === 1 ? 'Front' : 'Back'} 9`,detail);
  }
  if (row?.kind === 'scorecard' && uuid(row.match) && named(row.name)) {
    return route('scorecards',{match:row.match},`Review ${row.name} scorecard`,'Scores have been posted. The match has no final result yet.');
  }
  if (row?.kind === 'skills' && contestNames.has(row.contest)) {
    return route('skills',{contest:row.contest},`Review ${contestNames.get(row.contest)} podium`,'The contest is running. No podium has been confirmed.');
  }
  throw new Error('Unrecognized checklist item');
}

function checkedPage(data, edition, requested) {
  if (data?.tournament_id !== edition || !['open','closed'].includes(data.state) || data.page_size !== PAGE_SIZE
      || !Number.isSafeInteger(data.total) || data.total < 0 || !Array.isArray(data.items)
      || (data.state === 'closed' && data.total !== 0)) throw new Error('Unexpected checklist response');
  const pages = Math.max(1,Math.ceil(data.total/data.page_size));
  if (data.page !== Math.min(requested,pages) || data.items.length !== Math.min(data.page_size,data.total-(data.page-1)*data.page_size)) {
    throw new Error('Incomplete checklist page');
  }
  const rows = data.items.map(row => action(row,edition));
  if (new Set(rows.map(row=>row.href)).size !== rows.length) throw new Error('Duplicate checklist item');
  return { rows, pages, page:data.page, total:data.total, closed:data.state==='closed' };
}

function summary({closed,pages,page,rows,total}) {
  if (closed) return 'This tournament is closed. There are no organizer actions here.';
  if (!total) return 'No unfinished checklist items for this tournament.';
  const offset = (page-1)*PAGE_SIZE;
  if (pages > 1) return `Showing ${offset+1}–${offset+rows.length} of ${total} items.`;
  return `${total} ${total === 1 ? 'item needs' : 'items need'} attention.`;
}

function el(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}
function renderItem(item) {
  const li = el('li'), a = el('a'), copy = el('span'), arrow = el('span','›');
  li.dataset.attentionKind = item.kind;
  a.dataset.attentionLink = ''; a.href = item.href;
  arrow.className = 'attention-arrow'; arrow.setAttribute('aria-hidden','true');
  copy.append(el('strong',item.title), el('small',item.detail));
  a.append(copy,arrow); li.append(a);
  return li;
}

function control(key, label) {
  const node = el('button',label); node.type = 'button'; node.dataset.attentionAction = key;
  return node;
}

async function readPage(client, edition, page, controller) {
  const {signal} = controller;
  const timeout = setTimeout(()=>controller.abort(),15_000);
  try {
    const query = client.rpc('get_organizer_attention',{target_tournament_id:edition,page_number:page});
    const reply = typeof query.abortSignal === 'function' ? query.abortSignal(signal) : query;
    const cancelled = new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(new Error('Read interrupted')),{once:true}));
    const {data,error} = await Promise.race([reply,cancelled]);
    if (error) throw error;
    return checkedPage(data,edition,page);
  } finally { clearTimeout(timeout); }
}

export async function mount(container, ctx) {
  if (ctx.signal?.aborted) return;
  const root = el('div'), status = el('p');
  root.className = 'organizer-attention'; status.setAttribute('role','status'); status.dataset.attentionStatus = '';
  root.append(status); container.replaceChildren(root);
  const edition = ctx.tournament?.id, user = ctx.userId;
  if (ctx.mode !== 'admin' || !uuid(edition) || !user) {
    status.textContent = 'Organizer access is required for this tournament.';
    const dispose = () => root.remove(); ctx.signal?.addEventListener('abort',dispose,{once:true}); return dispose;
  }
  const refresh = control('refresh','Refresh checklist'), previous = control('previous','Previous page'), next = control('next','Next page');
  const list = el('ul'), pager = el('div'); list.dataset.attentionList = ''; list.setAttribute('role','list');
  pager.className = 'attention-pages'; pager.hidden = true; pager.append(previous,next);
  root.prepend(refresh); root.append(list,pager);
  const lifetime = new AbortController(), options = {signal:lifetime.signal};
  const visible = () => !lifetime.signal.aborted && !ctx.signal?.aborted && root.parentNode === container && !suspended
    && ctx.tournament?.id === edition && ctx.userId === user && !document.hidden && (ctx.isVisible?.() ?? container.checkVisibility());
  let page = 1, signature = '', pending = null, timer, shown = false, suspended = false;

  function busy(value) {
    list.setAttribute('aria-busy',String(value));
    for (const button of [refresh,previous,next]) {
      if (value) button.setAttribute('aria-disabled','true'); else button.removeAttribute('aria-disabled');
    }
  }
  function clear() {
    signature = ''; list.replaceChildren(); pager.hidden = true;
  }
  function display(result) {
    const focused = document.activeElement, focusedLink = list.contains(focused) ? focused.getAttribute('href') : null;
    const changed = JSON.stringify(result.rows);
    if (changed !== signature) { list.replaceChildren(...result.rows.map(renderItem)); signature = changed; }
    page = result.page;
    pager.hidden = result.pages <= 1; previous.disabled = page === 1; next.disabled = page === result.pages;
    if (focusedLink && !focused.isConnected) {
      ([...list.querySelectorAll('a')].find(a=>a.getAttribute('href')===focusedLink) || refresh).focus({preventScroll:true});
    } else if (pager.contains(focused) && (pager.hidden || focused.disabled)) {
      (pager.hidden ? refresh : focused === next ? previous : next).focus({preventScroll:true});
    }
    status.textContent = summary(result);
    const returnLink = history.state?.adminReturnLink;
    if (returnLink && workspace?.dataset.adminRoute === 'attention') {
      const {adminReturnLink: _, ...state} = history.state;
      history.replaceState(state,'');
      if ([document.body,workspace.querySelector('#adminBack')].includes(document.activeElement)) {
        ([...list.querySelectorAll('a')].find(a=>a.href===returnLink) || refresh).focus();
      }
    }
  }
  async function load(requested = page, quiet = false) {
    if (pending || !visible()) return;
    const request = new AbortController(); pending = request; busy(true);
    if (!quiet) status.textContent = 'Checking unfinished items…';
    try {
      const result = await readPage(ctx.client,edition,requested,request);
      if (pending === request && visible()) display(result);
    } catch (error) {
      if (pending !== request || !visible()) return;
      if (list.contains(document.activeElement) || pager.contains(document.activeElement)) refresh.focus({preventScroll:true});
      clear();
      status.textContent = error?.code === '42501' ? 'Organizer access is required for this tournament.'
        : 'The checklist could not be verified. Use Refresh checklist to try again.';
    } finally { if (pending === request) { pending = null; busy(false); } }
  }
  function park() {
    clearInterval(timer); pending?.abort(); pending = null; busy(false); clear(); status.textContent = '';
  }
  function sync() {
    if (!root.isConnected) { dispose(); return; }
    const now = visible(); if (now === shown) return;
    shown = now; park();
    if (shown) {
      timer = setInterval(()=>{ if (visible()) void load(page,true); else sync(); },60_000);
      return load();
    }
  }
  refresh.addEventListener('click',()=>load(),options);
  previous.addEventListener('click',()=>{ if (!previous.disabled) void load(page-1); },options);
  next.addEventListener('click',()=>{ if (!next.disabled) void load(page+1); },options);
  const observer = new MutationObserver(sync);
  observer.observe(container,{attributes:true,attributeFilter:['hidden']});
  const workspace = container.closest('#adminContent');
  if (workspace) observer.observe(workspace,{attributes:true,attributeFilter:['data-admin-route','hidden']});
  document.addEventListener('visibilitychange',sync,options);
  window.addEventListener('focus',()=>{ if (visible() && shown) void load(); else sync(); },options);
  window.addEventListener('pagehide',e=>{ if (e.persisted) { suspended=true; sync(); } else dispose(); },options);
  window.addEventListener('pageshow',e=>{ if (e.persisted) { suspended=false; sync(); } },options);
  function dispose() { if (!lifetime.signal.aborted) { lifetime.abort(); observer.disconnect(); park(); root.remove(); } }
  ctx.signal?.addEventListener('abort',dispose,{once:true,signal:lifetime.signal});
  await sync(); return dispose;
}
