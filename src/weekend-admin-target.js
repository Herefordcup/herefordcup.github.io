// An organizer URL names a destination, not a grant. Only authenticated reads can authorize it.
const idPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const fields = {member:'roster', pair:'pairs', nine:'pairs', contest:'skills', match:'scorecards'};
const editionTools = new Set(['home','players','rounds','tournament','members','requests','roster','matches','scramble','scorecards','completion','rules','commentary','draft','pairs','skills','friday','attention']);
export const unavailable = () => new Error('This organizer link is not available. Return to Admin Home to choose a current item.');

export function readWeekendTarget(search) {
  const q = new URLSearchParams(search);
  if (!['edition',...Object.keys(fields)].some(k=>q.has(k))) return null;
  if (q.getAll('edition').length !== 1 || !idPattern.test(q.get('edition')) || q.getAll('tool').length > 1) throw unavailable();
  const result = {edition:q.get('edition'), tool:q.get('tool') || 'home'};
  if (!editionTools.has(result.tool)) throw unavailable();
  for (const [key,tool] of Object.entries(fields)) {
    if (!q.has(key)) continue;
    const value = q.get(key);
    if (q.getAll(key).length !== 1 || tool !== result.tool || !(key === 'contest' ? ['long_drive','cradle'].includes(value)
      : key === 'nine' ? ['1','2'].includes(value) : idPattern.test(value))) throw unavailable();
    result[key] = value;
  }
  if (result.nine && !result.pair) throw unavailable();
  return result;
}

// A document opened for one edition never populates its submitting controls with another.
export function pinAdminData(data, edition) {
  if (!edition) return data;
  const scoped = {...data, tournaments:data.tournaments.filter(t=>t.id===edition)};
  for (const key of ['memberships','matches','scrambleSessions','rules','settings']) {
    if (data[key]) scoped[key] = data[key].filter(row=>row.tournament_id===edition);
  }
  if (data.matches) {
    const matches = new Set(scoped.matches.map(m=>m.id));
    for (const key of ['rounds','commentaries']) scoped[key] = data[key].filter(row=>matches.has(row.match_id));
  }
  return scoped;
}

export function checkWeekendTarget(target,data) {
  const tournament = data.tournaments.find(t=>t.id===target.edition);
  const states = target.tool==='completion' ? ['open','live','complete'] : ['setup','open','live'];
  if (!tournament || !states.includes(tournament.status)) throw unavailable();
  if (target.member && !data.memberships.some(m=>m.tournament_id===target.edition && m.status==='active' && m.user_id===target.member)) throw unavailable();
  if (target.match && !data.matches.some(m=>m.tournament_id===target.edition && m.id===target.match && ['scheduled','live','final'].includes(m.status))) throw unavailable();
  return tournament;
}

// One PostgREST statement reads one native match and its submitted rows at the same snapshot.
// The startup listing deliberately truncates outcomes, and can predate the match itself.
const scorecardFields = `*,courses(name),
  match_segments(*,match_segment_players(*,profiles(display_name)),match_hole_outcomes(id,segment_id,hole_number,winner)),
  rounds(*,profiles(display_name),courses(name),tees(name,holes(hole_number,stroke_index)),scores!scores_round_id_fkey(*)),
  texas_scramble_squads!texas_scramble_squads_match_id_fkey(*,texas_scramble_sessions(id,tournament_id),
    texas_scramble_squad_players!texas_scramble_squad_players_squad_id_fkey(*,profiles(display_name)),texas_scramble_hole_scores(*))`;

function checkedScorecard(row, target) {
  const {rounds, texas_scramble_squads: native, ...match} = row;
  const children = (rows, foreignKey, parent, key='id') => {
    if (!Array.isArray(rows) || rows.some(r=>r?.[foreignKey]!==parent || !idPattern.test(r[key]))
      || new Set(rows.map(r=>r[key])).size!==rows.length) throw unavailable();
    return rows;
  };
  const seen = new Set();
  const holes = (rows, foreignKey, parent, valid) => {
    children(rows,foreignKey,parent);
    if (new Set(rows.map(r=>r.hole_number)).size!==rows.length || rows.some(r=>!Number.isInteger(r.hole_number)
      || r.hole_number<1 || r.hole_number>18 || !valid(r))) throw unavailable();
    for (const r of rows) {
      const key=`${foreignKey}:${r.id}`;
      if (seen.has(key)) throw unavailable();
      seen.add(key);
    }
  };
  for (const s of children(match.match_segments,'match_id',target.match)) {
    children(s.match_segment_players,'segment_id',s.id,'user_id');
    holes(s.match_hole_outcomes,'segment_id',s.id,r=>['cardinal','silver','halved'].includes(r.winner));
  }
  for (const r of children(rounds,'match_id',target.match)) {
    if (!idPattern.test(r.user_id)) throw unavailable();
    holes(r.scores,'round_id',r.id,s=>s.user_id===r.user_id && Number.isInteger(s.gross_score) && s.gross_score>0);
  }
  // match_id is unique: an ordinary match has no squad, and a Texas match has its own one.
  const squads = native===null ? [] : Array.isArray(native) ? native : [native];
  if (squads.length>1) throw unavailable();
  for (const q of children(squads,'match_id',target.match)) {
    if (q.texas_scramble_sessions?.id!==q.session_id || q.texas_scramble_sessions?.tournament_id!==target.edition
      || !match.match_segments.some(s=>s.id===q.segment_id)) throw unavailable();
    const roster=children(q.texas_scramble_squad_players,'squad_id',q.id,'user_id');
    holes(q.texas_scramble_hole_scores,'squad_id',q.id,s=>Number.isInteger(s.gross_score) && s.gross_score>0
      && roster.some(p=>p.user_id===s.tee_shot_player_id));
  }
  return {match,rounds,squads};
}

// Recheck only the destination. A tab-focus identity check doesn't replace an open editor.
export async function verifyRetainedTarget(client,target,{scorecard=false}={}) {
  const one = async query => {
    const {data,error} = await query.maybeSingle();
    if (error || !data) throw unavailable();
    return [data];
  };
  const edition = () => one(client.from('tournaments').select('id,status').eq('id',target.edition));
  const match = fields => one(client.from('matches').select(fields).eq('tournament_id',target.edition).eq('id',target.match));
  if (scorecard) {
    const matches = await match(scorecardFields);
    // The edition can close while the larger card read is in flight.
    checkWeekendTarget(target,{tournaments:await edition(),memberships:[],matches});
    return checkedScorecard(matches[0],target);
  }
  const [tournaments,memberships,matches] = await Promise.all([
    edition(),
    target.member ? one(client.from('tournament_memberships').select('user_id,tournament_id,status').eq('tournament_id',target.edition).eq('user_id',target.member)) : [],
    target.match ? match('id,tournament_id,status') : [],
  ]);
  checkWeekendTarget(target,{tournaments,memberships,matches});
}

export function openWeekendTarget(root,target) {
  if (target?.member) {
    const card = [...root.querySelectorAll('#activeMembers [data-member-id]')].find(row=>row.dataset.memberId===target.member);
    const input = card?.querySelector('input[type="number"]');
    if (!input || card.hidden) throw unavailable();
    input.focus({preventScroll:true}); card.scrollIntoView({block:'center'});
  } else if (target?.match) {
    const picker = root.querySelector('#resultMatch');
    if (![...picker.options].some(o=>o.value===target.match && !o.disabled)) throw unavailable();
    // Reopening this match must not reconstruct the manual result or correction editor.
    if (picker.value !== target.match) {picker.value=target.match; picker.dispatchEvent(new Event('change'));}
    picker.focus();
  }
}

const nativeModules = {
  pairs: () => import('./pair-scramble.js?v=cup-play-1'),
  skills: () => import('./skills-contests.js?v=skills-result-1'),
};
function nativeControl(host,target) {
  if (target.pair) {
    const card = host.querySelector('[data-pair-card]');
    if (card?.dataset.pairCard !== target.pair) return null;
    return target.nine ? card.querySelector(`[data-pair-action="nine-${target.nine}"][aria-pressed=true]`) : host.querySelector('[name=match]');
  }
  const picker=host.querySelector('[name=contest_kind]'), rendered=host.querySelector('[data-skills-event]');
  if (picker?.value!==target.contest || rendered?.dataset.skillsEdition!==target.edition
    || rendered.dataset.skillsKind!==target.contest || !idPattern.test(rendered.dataset.skillsEvent)) return null;
  if (!picker.disabled && rendered.querySelector('form[data-skills]')) return picker;
  const refresh=host.querySelector('button[data-skills-recovery]');
  return picker.disabled && !host.querySelector('form') && refresh?.dataset.skillsRecovery===rendered.dataset.skillsEvent ? refresh : null;
}
function checkedContest(data,target,expectedId) {
  const rows=Array.isArray(data?.contests) ? data.contests.filter(c=>c?.kind===target.contest) : [], [event]=rows;
  if (data?.tournament_id!==target.edition || data.editable!==true || rows.length!==1 || event.tournament_id!==target.edition
    || !idPattern.test(event.id) || !Number.isSafeInteger(event.revision) || event.revision<1 || (expectedId && expectedId!==event.id)) throw unavailable();
  return event;
}
// get_skills_contests raises P0001 when the caller has no tournament access. A lost connection
// or a failed server read is not a denial and is not evidence that the earlier write failed.
function deniedContestRequest({status,error},name) {
  return [401,403,404].includes(status) || error?.code==='42501' || /^(28|PGRST30)/.test(error?.code || '')
    || (name==='get_skills_contests' && error?.code==='P0001');
}
export async function verifyNativeTarget(client,target,host) {
  if (target.pair) {
    const {data,error} = await client.rpc('get_pair_scramble_cards',{p_tournament_id:target.edition});
    const card = Array.isArray(data) && data.find(m=>m.id===target.pair && m.tournament_id===target.edition);
    if (error || !card || card.read_only!==false || (target.nine && !card.nines.some(n=>n.nine===Number(target.nine)))) throw unavailable();
  } else {
    const reply=await client.rpc('get_skills_contests',{target_tournament_id:target.edition});
    if (reply.error) {
      // A transport failure grants no editor. An already locked sheet can still offer its read-only retry.
      if (!deniedContestRequest(reply,'get_skills_contests') && host && nativeControl(host,target)?.hasAttribute('data-skills-recovery')) return null;
      throw unavailable();
    }
    return checkedContest(reply.data,target,host?.querySelector('[data-skills-event]')?.dataset.skillsEvent);
  }
}

// The pair editor also verifies its role on return. Do not focus its old, temporarily hidden nine.
async function waitForPairReturn(host,signal) {
  const card = host.querySelector('.pair-scramble');
  if (!card?.hidden || signal.aborted) return;
  await new Promise(resolve=>{
    function done() {observer.disconnect();signal.removeEventListener('abort',done);resolve();}
    const observer=new MutationObserver(()=>{if (!card.hidden || !card.isConnected) done();});
    observer.observe(card,{attributes:true,attributeFilter:['hidden']});
    observer.observe(host,{childList:true});
    signal.addEventListener('abort',done,{once:true});
  });
}

// Each lazy workspace owns its lifetime. Changing one exact card may replace that editor,
// never another workspace (in particular the Friday or Saturday planner).
export function adminCompetitionRoutes(root, getContext, install, readPlayers, refuse, verifyActor) {
  const tools=new Map(), linkedContests=new Map();
  function pinContest(target,id) {
    const key=`${target.edition}:${target.contest}`;
    if (linkedContests.has(key) && linkedContests.get(key)!==id) throw unavailable();
    linkedContests.set(key,id); // A verified bookmark cannot switch rows on a later mount in this document.
  }
  async function contextFor(state) {
    const context=await getContext();
    if (!context || state.panel.dataset.competitionAdmin!=='skills') return context;
    return {...context,skillsBookmark:()=>{
      const target=readWeekendTarget(location.search);
      if (!target?.contest) return null;
      return {...target,denied:deniedContestRequest,verify:async (data,displayedId)=>{
        const event=checkedContest(data,target,displayedId);
        await verifyActor(context.client,target.edition);
        pinContest(target,event.id); return event;
      }};
    }};
  }
  function generic(state) {
    const owner = state.owner = {};
    state.dispose = install(state.panel,'admin',async () => {
      const context = await contextFor(state);
      if (state.owner !== owner) throw unavailable();
      state.edition = context?.tournament?.id;
      return context;
    });
  }
  for (const panel of root.querySelectorAll('[data-competition-admin]')) {
    const key = panel.dataset.competitionAdmin, host = panel.querySelector('[data-competition-slot]');
    const state = {panel,host}; tools.set(key,state); generic(state);
  }
  root.addEventListener('input',e=>{
    const form=e.target.closest('[data-competition-slot] form'); if (form) form.dataset.routeEdited='true';
  });
  return async function activate(route,target,signal) {
    for (const [key,state] of tools) {
      const active = key===route && !target?.pair && !target?.contest;
      if (!state.owner && (active || route==='all')) generic(state);
      state.panel.dataset.adminRoute = active ? key : '';
    }
    if (!target?.pair && !target?.contest) return;
    const state = tools.get(route), {host} = state;
    const context = await contextFor(state);
    if (signal.aborted) return;
    if (context?.tournament?.id!==target.edition) throw unavailable();
    const control=state.edition===target.edition && nativeControl(host,target);
    let retained=Boolean(control);
    if (retained) {
      const event=await verifyNativeTarget(context.client,target,host);
      if (signal.aborted) return;
      if (target.contest && event) pinContest(target,event.id);
      if (target.contest && !control.hasAttribute('data-skills-recovery')) {
        const rendered=host.querySelector('[data-skills-event]');
        retained=rendered?.dataset.skillsEvent===event.id && rendered.dataset.skillsRevision===String(event.revision);
        if (retained && event.state==='running') {
          // Open the existing decision form, without replacing an unfinished entry or submitting anything.
          const podium=rendered.querySelector('form[data-skills="podium"]')?.closest('details');
          if (podium) podium.open=true;
          else retained=Boolean(rendered.querySelector('form[data-skills="outcome"]')); // Already visible: keep the exact draft.
        }
      }
    }
    if (!retained) {
      if (host.querySelector('[aria-busy=true],.pair-toolbar[inert]')) throw new Error('This editor is busy. Finish the current change before reopening the link.');
      if (host.querySelector('form[data-route-edited=true]') && !confirm('Discard the unsaved changes in this editor and open the linked item?')) {
        throw new Error('Your unsaved changes were kept. Go back to return to the previous editor.');
      }
      state.dispose?.();
      const life = state.owner = new AbortController(); state.edition=target.edition;
      state.dispose=()=>{
        life.abort();
        if (state.owner===life) {
          state.owner=null;
          for (const k of ['flowEdition','flowPair','flowNine','flowContest']) delete host.dataset[k];
        }
      };
      // A newer route owns this slot once it supersedes a pending mount.
      const cancel = state.dispose; signal.addEventListener('abort',cancel,{once:true});
      try {
        const refreshPlayers=()=>readPlayers(context.client,target.edition);
        const [module,players]=await Promise.all([nativeModules[route](),refreshPlayers()]);
        if (life.signal.aborted) return;
        for (const k of ['flowEdition','flowPair','flowNine','flowContest']) delete host.dataset[k];
        host.dataset.flowEdition=target.edition;
        if (target.pair) {host.dataset.flowPair=target.pair;if(target.nine)host.dataset.flowNine=target.nine;}
        else host.dataset.flowContest=target.contest;
        await module.mount(host,{...context,mode:'admin',players,refreshPlayers,signal:life.signal,
          isVisible:()=>!life.signal.aborted && !root.hidden && host.checkVisibility() && !document.hidden});
      } catch (error) {cancel();throw error;}
      finally {signal.removeEventListener('abort',cancel);}
    }
    if (target.pair) await waitForPairReturn(host,signal);
    if (signal.aborted) return;
    if (!nativeControl(host,target)) {state.dispose();state.owner=null;throw unavailable();}
    // The native refresh buttons and pair polling remain available. Never show their fallback
    // selection (or a new-contest button) under the address of a record that disappeared.
    const observer = new MutationObserver(()=>{
      const to = readWeekendTarget(location.search);
      if (!to || to.tool!==route || (!to.pair && !to.contest) || root.hidden || host.querySelector('[aria-busy=true],.pair-scramble[hidden]')) return;
      if (!nativeControl(host,to)) {observer.disconnect();refuse(unavailable());}
    });
    observer.observe(host,{childList:true,subtree:true,attributes:true,attributeFilter:['aria-busy','hidden']});
    signal.addEventListener('abort',()=>observer.disconnect(),{once:true});
    return nativeControl(host,target);
  };
}
