import { allowedCupTee, hasTexasRating, isCup2027 } from './cup-2027-rules.js?v=cup-rules-2027-1';
import { onFileHandicap } from './profile-handicap.js?v=weekend-flow-1';

const open = row => ['scheduled','live'].includes(row.status);
const columns = 'id,user_id,match_id,course_id,tee_id,course_handicap';
async function readRounds(client, matchId) {
  const {data,error} = await client.from('rounds').select(columns).eq('match_id',matchId);
  if (error || !Array.isArray(data) || data.some(r => !r.id || !r.user_id || r.match_id !== matchId)) throw Error('Could not verify the saved rounds.');
  return data;
}

// A separate action on the saved plan. Never submit the planner form, synthesize a
// lineup from its editable controls, or use the organizer's handicap for a player.
export function createLegacyRoundSetup(host, { context, getClient, getSession }) {
  const controls = host.querySelector('fieldset'), note = host.querySelector('[data-missing]');
  const tee = host.querySelector('select'), button = host.querySelector('button'), status = host.querySelector('[role=status]');
  let current;
  function sync() {
    const scope = context();
    const match = scope?.match;
    const segments = match?.match_segments.filter(s => open(s) && s.entry_mode === 'individual_scores' && ['singles','fourball'].includes(s.format));
    if (!isCup2027(scope?.tournament) || match?.tournament_id !== scope.tournament.id || !open(match) || match.cup_tee_id || !segments?.length) {
      current = null; host.hidden = true; return;
    }
    if (current?.match === match && current.memberships === scope.memberships) return;
    const state = current = {...scope, segments};
    host.hidden = true; controls.hidden = true; status.textContent = ''; note.textContent = '';
    tee.replaceChildren(new Option('Choose a tee','')); button.disabled = true;
    void (async () => {
      try {
        const rounds = await readRounds(await getClient(),match.id);
        if (state !== current) return;
        const mixed = match.course_id && match.match_segments.some(s => s.entry_mode === 'hole_outcomes');
        if (!rounds.length && !mixed) return; // An untouched individual-only card belongs in the side planner.
        const played = new Set(rounds.map(r => r.user_id));
        const lineup = segments.flatMap(s => s.match_segment_players);
        const missing = [...new Set(lineup.map(a => a.user_id))].filter(id => !played.has(id));
        if (!missing.length) return;
        host.hidden = false;
        const assigned = (r,s) => s.match_segment_players.some(a => a.user_id === r.user_id);
        if (rounds.some(r => !match.match_segments.some(s => assigned(r,s))) || rounds.length && !rounds.some(r => match.match_segments.some(s =>
            s.entry_mode === 'individual_scores' && ['singles','fourball'].includes(s.format) && assigned(r,s)))) {
          throw Error('A saved round does not belong to the current individual lineup. Review the original assignments.');
        }
        const member = id => scope.memberships.find(m => m.tournament_id === match.tournament_id && m.user_id === id && m.status === 'active');
        if (lineup.some(a => !member(a.user_id) || member(a.user_id).team !== a.team)) throw Error('The saved lineup no longer matches the active roster. Check Players & teams.');
        const course = scope.course;
        if (!course || rounds.some(r => r.course_id !== course.id || !course.tees.some(t => t.id === r.tee_id))) throw Error('A saved course or tee could not be verified. No rounds were changed.');
        const indexes = Object.fromEntries(missing.map(id => [id,onFileHandicap(member(id).profiles)]));
        const people = missing.map(id => `${member(id).profiles?.display_name || 'Player'} (${indexes[id] ?? 'index missing'})`).join(', ');
        state.expected = {segments:segments.map(s => s.id).sort(),indexes};
        state.options = course.tees.filter(t => hasTexasRating(t) && allowedCupTee(scope.tournament,t));
        if (missing.some(id => indexes[id] === null)) throw Error(`Confirm a handicap index in Players & teams before tee setup: ${people}.`);
        if (!state.options.length) throw Error('No eligible rated tee is available on the saved course.');
        for (const t of state.options) tee.add(new Option(`${t.name} · ${t.rating} / ${t.slope}`,t.id));
        note.textContent = `${match.name} · ${course.name}. Choose a tee for ${people}. Existing rounds and scores will not change.${mixed ? ' Hole winners stay on the original card.' : ''}`;
        controls.hidden = false; tee.disabled = false;
      } catch (e) {
        if (state !== current) return;
        status.textContent = host.hidden ? 'Could not verify the saved rounds. Reopen the match to try again.' : e.message;
        host.hidden = false; controls.hidden = true;
      }
    })();
  }
  tee.addEventListener('change', () => { button.disabled = !tee.value || !current?.options?.some(t => t.id === tee.value) || current.busy; });
  // The roster editor updates a profile in place. Only a verified change to a
  // missing golfer affects the reviewed setup; leave other tee selections alone.
  function indexChanged(edition, userId, index) {
    const state=current, indexes=state?.expected?.indexes;
    if (state?.match.tournament_id !== edition || !indexes || !Object.hasOwn(indexes,userId) || indexes[userId] === index) return;
    if (state.busy) { state.indexChanged = true; return; }
    current=null; sync();
  }
  button.addEventListener('click', async () => {
    const state = current, selected = tee.value;
    const valid = () => state && current === state && context()?.match === state.match && host.checkVisibility() && !controls.hidden;
    if (!valid() || state.busy || button.disabled || !state.options?.some(t => t.id === selected)) return;
    state.busy = true; button.disabled = tee.disabled = true;
    let uncertain = false;
    try {
      const [client,actor] = await Promise.all([getClient(),getSession()]);
      if (!valid() || tee.value !== selected) {
        if (current === state) { state.busy = false; tee.disabled = false; button.disabled = !tee.value; }
        return;
      }
      if (actor?.user?.id !== state.actor) {
        controls.hidden = true; status.textContent = 'The organizer account changed. Reload this page.'; status.focus(); return;
      }
      const {match} = state, choice = state.options.find(t => t.id === selected);
      const expected = {...state.expected, tee:{id:choice.id,name:choice.name,category:choice.rating_category,
        rating:Number(choice.rating),slope:Number(choice.slope),par:Number(choice.rating_par ?? choice.par)}};
      status.textContent = 'Setting up missing rounds…'; uncertain = true;
      const {data,error} = await client.rpc('finish_cup_legacy_round_setup', {p_tournament_id:match.tournament_id,p_match_id:match.id,p_tee_id:selected,p_expected_setup:expected});
      if (error) { uncertain = !/^(?:P0001|42501|22[0-9A-Z]{3}|23[0-9A-Z]{3})$/.test(error.code || ''); throw error; }
      const fresh = await readRounds(client,match.id);
      if (!Array.isArray(data) || data.length !== Object.keys(expected.indexes).length || !Object.keys(expected.indexes).every(id => {
        const row = data.find(r => r.user_id === id), saved = fresh.find(r => r.user_id === id);
        return row?.id && saved?.id === row.id && row.match_id === match.id && row.course_id === match.course_id && row.tee_id === selected
          && saved.course_id === row.course_id && saved.tee_id === selected && Number.isInteger(row.course_handicap) && saved.course_handicap === row.course_handicap;
      })) throw Error('Unexpected round readback.');
      if (current === state) { controls.hidden = true; status.textContent = 'The missing rounds are ready. Golfers can now open their matchup in Play.'; status.focus(); }
    } catch (e) {
      if (current !== state) return;
      status.textContent = uncertain ? 'Setup may have saved. Reopen the match and check its rounds before trying again.' : e.message;
      if (uncertain) controls.hidden = true;
      else if (state.indexChanged) { current=null; sync(); }
      else { state.busy = false; button.disabled = tee.disabled = false; }
    }
  });
  return {sync,indexChanged};
}
