import { decodeCard, decodePickupReceipt, decodeReceipt, unposted, uuid } from './cup-side-card-model.js?v=cup-weekend-2';
import { formatMatchStatus } from './scoring.js';

const el = (tag, text) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
};

const sideLabel = side => side === 'cardinal' ? 'Blue' : 'White';
const nineLabel = s => `${s.format === 'fourball' ? 'Best Ball' : 'Singles'} · Holes ${s.start_hole}–${s.end_hole}`;
const names = players => players.map(p => p.name).join(' & ');
const pickedUp = h => h.segment.pickup?.confirmed && h.n > h.segment.pickup.through_hole;
const tail = s => s.pickup.through_hole + 1 === s.end_hole ? `Hole ${s.end_hole}` : `Holes ${s.pickup.through_hole + 1}–${s.end_hole}`;
const pickupResult = s => formatMatchStatus({ differential: s.differential, holesPlayed: s.holes_played }, 9);

// A read is safe to leave. isBusy() is the write gate; hasDraft() includes
// entries kept on other holes of this matchup. No drafts survive disposal.
export function mountCupSideCard(host, { getClient, tournamentId, matchId, teeId, userId, isCurrent, onSettled, onComplete }) {
  const root = el('section'), heading = el('h3', 'Shared scorecard'), refreshButton = el('button', 'Refresh scores');
  const header = el('header'), body = el('div'), status = el('p'), progress = el('p'), hint = el('p');
  const selectorLabel = el('label', 'Hole'), select = el('select'), matchup = el('p'), fields = el('div');
  const form = el('form'), group = el('fieldset'), save = el('button', 'Save hole');
  const pickup = el('div'), pickupNote = el('p'), finish = el('button', 'Pick up remaining holes');
  pickup.dataset.cupPickup = ''; finish.type = 'button'; pickup.append(pickupNote, finish);
  root.className = 'cup-side-card'; status.setAttribute('role', 'status');
  select.dataset.cupHole = ''; selectorLabel.append(select); refreshButton.type = 'button'; save.type = 'submit';
  save.disabled = true; body.hidden = true;
  status.dataset.cupStatus = ''; progress.dataset.cupProgress = ''; matchup.dataset.cupMatchup = '';
  header.append(heading, refreshButton); group.append(el('legend', 'Gross strokes (1–15)'), fields); form.append(group, save);
  body.append(matchup, selectorLabel, progress, form, hint);
  root.append(header, body, status); host.replaceChildren(root);
  const scope = { tournamentId, matchId, teeId, userId };
  const drafts = new Map(), controls = new Map(), uncertain = new Set();
  let disposed = false, generation = 0, reading = false, writing = false;
  let card, selected, courseId, renderedKey, ignoreRepeatTapUntil = 0;
  const current = () => !disposed && root.parentNode === host && isCurrent();
  const valid = token => current() && generation === token;
  const chosen = () => card?.holes.get(selected);
  const say = message => { status.textContent = message; };
  const editable = h => unposted(card, h) && !uncertain.has(h.key);
  async function sameSession(client) {
    const { data, error } = await client.auth.getSession();
    return !error && data?.session?.user?.id === userId;
  }

  function clearCard(message) {
    card = null; renderedKey = null; controls.clear(); fields.replaceChildren(); select.replaceChildren();
    body.hidden = true; save.disabled = true; delete root.dataset.cupSideCard;
    heading.textContent = 'Shared scorecard'; matchup.textContent = ''; say(message);
  }
  function optionLabel(h) {
    if (pickedUp(h)) return `Hole ${h.n} · picked up`;
    const note = h.posted.size === h.segment.own.length ? 'saved' : h.posted.size ? 'incomplete' : uncertain.has(h.key) ? 'check' : drafts.has(h.key) ? 'draft' : '';
    return `Hole ${h.n}${note ? ` · ${note}` : ''}`;
  }
  function drawSelector() {
    select.replaceChildren(...card.segments.map(s => {
      const group = el('optgroup'); group.label = nineLabel(s);
      for (let n = s.start_hole; n <= s.end_hole; n++) group.append(new Option(optionLabel(card.holes.get(n)), String(n)));
      return group;
    }));
    select.value = String(selected);
  }
  function entry(h) {
    if (!current() || !h || !editable(h) || renderedKey !== h.key || select.value !== String(h.n)) return null;
    const scores = [];
    for (const { user_id } of h.segment.own) {
      const input = controls.get(user_id)?.input;
      if (!input || input.readOnly || !/^\d+$/.test(input.value) || !Number.isInteger(input.valueAsNumber)
        || input.valueAsNumber < 1 || input.valueAsNumber > 15) return null;
      scores.push({ user_id, gross_score: input.valueAsNumber });
    }
    return scores;
  }
  function remember(h, id, input) {
    if (!current() || writing || chosen()?.key !== h.key || controls.get(id)?.input !== input || !editable(chosen())) return;
    ignoreRepeatTapUntil = 0;
    const values = drafts.get(h.key) ?? new Map();
    if (input.value || input.validity.badInput) values.set(id, input.value); else values.delete(id);
    if (values.size) drafts.set(h.key, values); else drafts.delete(h.key);
    select.selectedOptions[0].textContent = optionLabel(chosen());
    save.disabled = reading || !entry(chosen());
    drawPickup(chosen().segment);
  }
  function pending(s) {
    return card.order.some(h => h.segment === s && (drafts.has(h.key) || uncertain.has(h.key)));
  }
  function drawPickup(s) {
    if (!s.pickup || s.pickup.confirmed || card.status === 'final') { pickup.remove(); return; }
    const blocked = pending(s);
    pickupNote.textContent = blocked ? 'Check unsaved holes on this nine before picking up.'
      : `Keep scoring for individual stats, or pick up if nobody needs the remaining scores. ${tail(s)} will lock for both sides.`;
    finish.disabled = reading || writing || blocked;
    if (!pickup.parentNode) body.append(pickup);
  }
  function drawFields(h) {
    if (renderedKey !== h.key) {
      controls.clear(); fields.replaceChildren(); renderedKey = h.key;
      for (const { user_id } of h.segment.own) {
        const label = el('label'), name = el('span'), input = el('input');
        input.type = 'number'; input.inputMode = 'numeric'; input.min = '1'; input.max = '15'; input.step = '1';
        input.required = true; input.autocomplete = 'off'; input.dataset.cupPlayer = user_id;
        label.append(name, input); fields.append(label); controls.set(user_id, { name, input });
        input.addEventListener('input', () => remember(h, user_id, input));
      }
    }
    for (const p of h.segment.own) {
      const { name, input } = controls.get(p.user_id), saved = h.posted.get(p.user_id);
      name.textContent = p.name;
      const value = saved ? String(saved.gross_score) : drafts.get(h.key)?.get(p.user_id) ?? '';
      if (value !== input.value) input.value = value; // Preserve focus and partial typing on refresh.
      input.readOnly = !editable(h); input.disabled = writing;
    }
    save.disabled = reading || writing || !entry(h);
  }
  function display() {
    const h = chosen(), s = h.segment, length = s.end_hole - s.start_hole + 1;
    heading.textContent = nineLabel(s);
    matchup.textContent = `${sideLabel(s.side)}: ${names(s.own)} vs ${sideLabel(s.opponents[0].side)}: ${names(s.opponents)}`;
    const saved = card.order.filter(x => x.segment === s && x.posted.size === s.own.length).length;
    progress.textContent = `${saved} of ${length} holes saved for ${sideLabel(s.side)}.`;
    if (s.status === 'final' && s.holes_played > 0) {
      progress.textContent += ` ${formatMatchStatus({ differential: s.differential, holesPlayed: s.holes_played }, length)}.`;
    } else if (s.pickup) {
      progress.textContent += ` ${pickupResult(s.pickup)}.`;
    }
    if (s.pickup?.confirmed) progress.textContent += ` ${tail(s)} picked up.`;
    form.hidden = Boolean(pickedUp(h));
    if (pickedUp(h)) hint.textContent = 'No strokes recorded for either side on this hole.';
    else if (uncertain.has(h.key)) hint.textContent = 'Not confirmed. Refresh scores to check this hole.';
    else if (h.posted.size === s.own.length) hint.textContent = 'Saved and locked. Ask the organizer for a correction.';
    else if (h.posted.size) hint.textContent = 'This hole has an incomplete saved score. Ask the organizer to check it.';
    else if (!unposted(card, h)) hint.textContent = 'This matchup is closed. Scores are read-only.';
    else hint.textContent = s.own.length === 2 ? 'Either partner can save both gross scores. Saved scores lock.' : 'Enter your gross strokes. Saved scores lock.';
    if (!s.pickup && saved >= 5 && saved < length && unposted(card, h)) {
      hint.textContent += ' If this nine is decided, refresh scores after both sides save to check for a pickup.';
    }
    drawSelector(); drawFields(h); drawPickup(s); select.disabled = writing; refreshButton.disabled = writing;
    body.hidden = false; root.dataset.cupSideCard = '';
  }
  async function readCard(client, token) {
    const reply = await client.rpc('get_cup_side_card', { p_tournament_id: tournamentId, p_match_id: matchId });
    if (!valid(token)) return null;
    if (reply?.error) throw new Error();
    const fresh = decodeCard(reply?.data, scope);
    if (courseId && fresh.courseId !== courseId) throw new Error();
    const signedIn = await sameSession(client);
    if (!valid(token)) return null;
    if (!signedIn) throw new Error();
    return fresh;
  }
  function adopt(fresh) {
    courseId = fresh.courseId; card = fresh; uncertain.clear();
    const remaining = new Set(card.order.filter(h => unposted(card, h)).map(h => h.key));
    for (const key of drafts.keys()) if (!remaining.has(key)) drafts.delete(key);
    if (!chosen()) selected = (card.order.find(h => unposted(card, h)) ?? card.order[0]).n;
  }
  async function refresh() {
    if (!current() || writing) return;
    const token = ++generation;
    reading = true; save.disabled = true; finish.disabled = true;
    if (!card) say('Loading shared scores…');
    try {
      if (!Object.values(scope).every(uuid)) throw new Error();
      const client = await getClient();
      if (!valid(token)) return;
      const fresh = await readCard(client, token);
      if (!fresh || !valid(token)) return;
      const checked = uncertain.has(fresh.holes.get(selected)?.key);
      adopt(fresh); reading = false; display();
      if (pickedUp(chosen())) say('Scores refreshed. This hole was picked up for both sides.');
      else if (checked) say(chosen().posted.size ? 'Shared scores refreshed. Review the saved entry.' : 'No score is posted for this hole. Check your entries before saving.');
      else say('');
    } catch {
      if (!valid(token)) return;
      reading = false; refreshButton.disabled = false;
      clearCard(uncertain.size ? 'The save still cannot be confirmed. Refresh scores before trying again.' : 'Shared card unavailable. Refresh scores, or ask the organizer to check your matchup and tee.');
    }
  }
  function announceFinal(token, message, done) {
    say(`${message} Match complete.`);
    // Dispatch while the verified write still owns this card, even if Play
    // is hidden. Neither the standings read nor the recap should hold it busy.
    const notify = async (callback, warning) => {
      if (!callback || !valid(token)) return;
      try { await callback(done); } catch {
        if (valid(token)) say(`${message} Match complete; ${warning}.`);
      }
    };
    void notify(onSettled, 'the standings could not be refreshed');
    if (!done.already_final && done.commentary_eligible) void notify(onComplete, 'the recap is unavailable');
  }
  async function finishMatch(client, token, h, receipt) {
    // The exact receipt locks the score even if the follow-up read or optional
    // recap fails. Never infer that *this* save finished a match from GET alone.
    card.status = 'final'; drafts.clear();
    try {
      const fresh = await readCard(client, token);
      if (!fresh || !valid(token)) return;
      const readback = fresh.holes.get(h.n);
      if (fresh.status !== 'final' || fresh.segments.some(s => s.status !== 'final') || readback?.key !== h.key ||
        !receipt.scores.every(r => readback.posted.get(r.user_id)?.id === r.id && readback.posted.get(r.user_id).gross_score === r.gross_score)) throw new Error();
      adopt(fresh); announceFinal(token, `Hole ${h.n} saved.`, receipt.completion);
    } catch { if (valid(token)) say(`Hole ${h.n} saved. Refresh scores to check the final result.`); }
  }
  async function finishNine() {
    const h = chosen(), s = h?.segment;
    if (!current() || reading || writing || finish.disabled || !pickup.isConnected || !s?.pickup || s.pickup.confirmed || pending(s)) return;
    const message = `${tail(s)} picked up.`;
    const prompt = `${pickupResult(s.pickup)}. Pick up the rest of this nine?\n\n${tail(s)} will lock for both sides. `
      + 'Confirm only if nobody needs these scores. Incomplete rounds won’t count in Stats.';
    if (!window.confirm(prompt)) return;
    const token = ++generation;
    writing = true; display(); say('Confirming pickup…');
    let accepted = false;
    try {
      const client = await getClient();
      if (!valid(token)) return;
      const signedIn = await sameSession(client);
      if (!valid(token)) return;
      if (!signedIn) { drafts.clear(); clearCard('The signed-in player changed. Reopen your matchup.'); return; }
      const reply = await client.rpc('finish_cup_side_nine', { p_tournament_id: tournamentId, p_match_id: matchId,
        p_segment_id: s.id, p_tee_id: teeId, p_revision: s.pickup.revision });
      if (!valid(token)) return;
      if (reply?.error?.code === '42501') { drafts.clear(); clearCard('Scoring access is unavailable. Check with the organizer.'); return; }
      if (reply?.error?.code === 'P0001') { clearCard('Pickup not accepted. Refresh scores to check this nine.'); return; }
      if (reply?.error) throw new Error();
      const done = decodePickupReceipt(reply?.data, scope, s);
      accepted = true;
      const fresh = await readCard(client, token);
      if (!fresh || !valid(token)) return;
      const readback = fresh.holes.get(h.n), saved = readback?.segment.pickup;
      if (readback?.key !== h.key || !saved?.confirmed || ['revision', 'through_hole', 'differential', 'holes_played'].some(k => saved[k] !== s.pickup[k])
          || (done.finalized && (fresh.status !== 'final' || fresh.segments.some(seg => seg.status !== 'final')))) throw new Error();
      adopt(fresh);
      selected = card.order.find(editable)?.n ?? h.n;
      if (done.finalized) announceFinal(token, message, done);
      else say(`${message} ${pickupResult(saved)}.`);
    } catch {
      // Either response could be lost. Don't leave the old offer or any
      // supposedly unplayed holes actionable until the card is read again.
      if (valid(token)) clearCard(accepted ? 'Pickup saved. Refresh scores to check the result.' : 'Pickup not confirmed. Refresh scores before trying again.');
    } finally {
      writing = false;
      if (valid(token)) {
        refreshButton.disabled = false;
        if (card) display();
        (card ? select : refreshButton).focus({ preventScroll: true });
      }
    }
  }
  async function submit(event) {
    event.preventDefault();
    if (!current() || writing || reading) return;
    const h = chosen(), scores = entry(h);
    if (!scores) return;
    const token = ++generation;
    writing = true; refreshButton.disabled = true; display(); say(`Saving hole ${h.n}…`);
    let confirmed = false;
    try {
      const client = await getClient();
      if (!valid(token)) return;
      const signedIn = await sameSession(client);
      if (!valid(token)) return;
      if (!signedIn) { drafts.clear(); clearCard('The signed-in player changed. Reopen your matchup.'); return; }
      // From this point a transport error does not prove a rollback. A new
      // authoritative GET, never another click or a different hole, clears it.
      uncertain.add(h.key);
      const reply = await client.rpc('submit_cup_side_hole', { p_tournament_id: tournamentId, p_match_id: matchId,
        p_segment_id: h.segment.id, p_tee_id: teeId, p_hole: h.n, p_scores: scores });
      if (!valid(token)) return;
      const stillSignedIn = await sameSession(client);
      if (!valid(token)) return;
      if (!stillSignedIn) { drafts.clear(); clearCard('The signed-in player changed. Reopen your matchup.'); return; }
      if (reply?.error) {
        if (reply.error.code === '42501') {
          uncertain.delete(h.key); drafts.clear(); clearCard('Scoring access is unavailable. Ask the organizer to check your matchup.'); return;
        }
        if (reply.error.code === '23505') { say('A score already exists on this hole. Refresh scores to see the shared entry.'); return; }
        if (reply.error.code === 'P0001') { say('The save was not accepted. Refresh scores, or ask the organizer to check the matchup setup.'); return; }
        throw new Error();
      }
      const receipt = decodeReceipt(reply?.data, scope, h, scores, card);
      h.segment.pickup = receipt.pickup;
      for (const r of receipt.scores) { h.posted.set(r.user_id, r); card.scoreIds.add(r.id); }
      uncertain.delete(h.key); drafts.delete(h.key); confirmed = true;
      if (receipt.completion.finalized) { await finishMatch(client, token, h, receipt); return; }
      const openHoles = card.order.filter(editable);
      selected = (openHoles.find(next => next.n > h.n) ?? openHoles[0] ?? h).n;
      // The next hole may already contain a full draft. Do not let the tail
      // of a double tap submit that different hole after a very fast reply.
      if (selected !== h.n && drafts.has(chosen().key)) ignoreRepeatTapUntil = performance.now() + 600;
      say(`Hole ${h.n} saved.`);
    } catch {
      if (valid(token)) {
        if (uncertain.has(h.key)) say('This hole may have saved. Refresh scores before trying again.');
        else clearCard('Could not verify the player. Refresh scores before saving.');
      }
    } finally {
      writing = false;
      if (valid(token)) {
        refreshButton.disabled = false;
        if (card) display();
        if (confirmed && (document.activeElement === document.body || root.contains(document.activeElement))) select.focus({ preventScroll: true });
      }
    }
  }
  select.addEventListener('change', () => {
    if (!current() || writing || !card?.holes.has(Number(select.value))) return;
    selected = Number(select.value); ignoreRepeatTapUntil = 0; display(); say('');
  });
  save.addEventListener('click', event => { if (event.detail > 0 && performance.now() < ignoreRepeatTapUntil) event.preventDefault(); });
  refreshButton.addEventListener('click', refresh);
  finish.addEventListener('click', finishNine);
  form.addEventListener('submit', submit);
  void refresh();
  return { hasDraft: () => drafts.size > 0, isBusy: () => writing, refresh,
    dispose() { disposed = true; drafts.clear(); controls.clear(); root.remove(); } };
}
