const sides = ['cardinal', 'silver'];
const alphabet = new Intl.Collator('en', { sensitivity:'base' });
const privateLabel = /\S@\S|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/i;
function displayName(player) {
  const name = player.name.trim();
  return name && name !== player.id && !privateLabel.test(name) ? name : 'Player';
}
const hasId = value => typeof value === 'string' && value !== '' && value === value.trim();
const nullableSide = value => value === null || typeof value === 'string';
const uniqueRows = (rows, valid) => Array.isArray(rows) && rows.every(row => hasId(row?.id) && valid(row))
  && new Set(rows.map(row => row.id)).size === rows.length;
function validDraft(data, edition) {
  return data?.tournament_id === edition && ['not_started','open','complete','closed'].includes(data.status)
    && typeof data.writable === 'boolean'
    && uniqueRows(data.roster, p => typeof p.name === 'string' && nullableSide(p.team))
    && uniqueRows(data.entries, e => typeof e.is_captain === 'boolean' && nullableSide(e.side));
}
const sameScope = (a,b) => a && b && a.edition === b.edition && a.userId === b.userId && a.isOrganizer === b.isOrganizer;

export function installCupTeamRosters(root, { scope, getClient, getSession }) {
  const card = root.querySelector('#cupTeamRosters');
  const tools = root.querySelector('#cupCaptainTools');
  const status = card.querySelector('[data-roster-status]'), retry = card.querySelector('[data-roster-retry]');
  const visible = () => root.isConnected && !root.ownerDocument.hidden && !root.closest('[hidden]');
  let epoch = 0, shownScope = null, verifyingKey = null;
  const panels = sides.map(side => {
    const panel = card.querySelector(`[data-roster-side="${side}"]`);
    return { side, list:panel.querySelector('ul'), count:panel.querySelector('[data-roster-count]') };
  });
  function currentScope() {
    try {
      const { edition, userId, isOrganizer } = scope() ?? {};
      return hasId(edition) && hasId(userId) ? { edition, userId, isOrganizer:isOrganizer === true } : null;
    } catch { return null; }
  }
  function element(tag, text, className) {
    const el = root.ownerDocument.createElement(tag);
    if (className) el.className = className;
    el.textContent = text;
    return el;
  }
  function discardTools() {
    tools.hidden = true;
    const slot = tools.querySelector('[data-competition-slot="draft"]');
    if (tools.open || slot?.hasChildNodes()) {
      tools.open = false;
      // An in-flight lazy mount may still write to its captured slot. Detach it.
      if (slot) {
        slot.dispatchEvent(new CustomEvent('hereford:discard-competition-slot', { bubbles:true }));
        slot.replaceWith(slot.cloneNode(false)); slot.replaceChildren();
      }
    }
  }
  function clear(message = '', keepForm = false) {
    verifyingKey = null;
    for (const { list, count } of panels) { list.replaceChildren(); count.textContent = ''; }
    if (keepForm) tools.hidden = true;
    else { shownScope = null; discardTools(); }
    status.textContent = message;
    status.hidden = retry.hidden = card.hidden = !message;
  }
  function draw(data, target) {
    const { userId, isOrganizer } = target;
    // The RPC also permits nonplaying administrators. This surface is member-only.
    const mine = data.roster.find(p => p.id === userId);
    if (!mine) { clear(); return; }
    const captains = new Map(data.entries.filter(e => e.is_captain === true && sides.includes(e.side)).map(e => [e.id, e.side]));
    for (const { side, list, count } of panels) {
      const players = data.roster.filter(p => p.team === side).map(p => ({ name:displayName(p), captain:captains.get(p.id) === side }))
        .sort((a,b) => Number(b.captain) - Number(a.captain) || alphabet.compare(a.name, b.name));
      count.textContent = `${players.length} player${players.length === 1 ? '' : 's'}`;
      list.replaceChildren(...players.map(p => {
        const row = element('li', '');
        row.append(element('span', p.name, 'cup-roster-name'));
        if (p.captain) row.append(element('small', 'Captain', 'cup-roster-captain'));
        return row;
      }));
      if (!players.length) list.append(element('li', 'No players assigned yet.', 'cup-roster-empty'));
    }
    card.hidden = false;
    status.textContent = '';
    status.hidden = retry.hidden = true;
    const captain = sides.includes(mine.team) && captains.get(userId) === mine.team;
    const handoff = isOrganizer === true && (data.status === 'complete' || data.status === 'closed');
    if (data.writable === true && ((data.status === 'open' && captain) || handoff)) tools.hidden = false;
    else discardTools();
    shownScope = { ...target, verifiedKey:JSON.stringify(data) };
  }
  async function visit(observedKey = null) {
    const ticket = ++epoch, target = currentScope();
    if (!target || !visible()) { clear('', sameScope(shownScope, target)); return; }
    if (shownScope && !sameScope(shownScope, target)) clear();
    verifyingKey = observedKey;
    function current() {
      if (ticket !== epoch) return false;
      const here = currentScope();
      if (visible() && sameScope(target, here)) return true;
      clear('', sameScope(shownScope, here)); return false;
    }
    try {
      const client = await getClient();
      if (!current()) return;
      const auth = await getSession();
      if (!current()) return;
      if (auth?.user?.id !== target.userId) { clear(); return; }
      const { data, error } = await client.rpc('get_captain_draft', { target_tournament_id:target.edition });
      if (!current()) return;
      if (error || !validDraft(data, target.edition)) throw new Error('Unverified roster');
      const confirmed = await getSession();
      if (!current()) return;
      if (confirmed?.user?.id !== target.userId) { clear(); return; }
      draw(data, target);
    } catch { if (current()) clear('Team rosters are unavailable. Try again.'); }
    finally { if (ticket === epoch) verifyingKey = null; }
  }
  function reconcileDraft(userId, edition, key) {
    const target = currentScope();
    // A board receipt is only a hint to revisit, never permission or data to draw.
    if (visible() && sameScope(shownScope, target) && target.userId === userId && target.edition === edition
        && key !== shownScope.verifiedKey && key !== verifyingKey) return visit(key);
  }
  async function suspend() {
    const ticket = ++epoch, target = currentScope(), keepForm = sameScope(shownScope, target);
    clear('', keepForm);
    if (!keepForm || !tools.querySelector('[data-competition-slot="draft"]')?.hasChildNodes()) return;
    // Preserve a mounted pick across navigation, never across an account change.
    let userId;
    try { userId = (await getSession())?.user?.id; } catch { /* No verified identity. */ }
    if (ticket === epoch && (userId !== target.userId || !sameScope(target, currentScope()))) clear();
  }
  retry.addEventListener('click', () => { if (!retry.hidden) void visit(); });
  return { visit, suspend, reconcileDraft };
}
