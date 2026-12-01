import { el, button, field, select, pairNames } from './pair-scramble-dom.js?v=pair-scramble-1';
import { planForm } from './pair-scramble-plan.js?v=cup-rules-2027-1';
import { renderPlay } from './pair-scramble-card.js?v=pair-scramble-1';
import { editGross, historyPanel } from './pair-scramble-correction.js?v=pair-scramble-1';
import { isEditionOrganizer } from './admin-helpers.js?v=competition-2027-1';

/** Mount only inside the lazy authenticated organizer/member host. Abort disposes listeners and ignores late replies. */
export async function mount(container, ctx) {
  if (ctx.signal?.aborted) return;
  const root = el('div',null,{class:'pair-scramble'});
  const controls = el('div',null,{class:'pair-toolbar'});
  const status = el('p','', {role:'status','aria-live':'polite','data-pair-status':''});
  const main = el('div'); root.append(controls,status,main); container.replaceChildren(root);
  let cards=[], selected='', nine=null, setup=false, busy=false, mustRefresh=false, epoch=0, loaded=false;
  let requireChoice=false;
  const uncertainScores=new Set();
  const current = () => !ctx.signal?.aborted && root.parentNode===container;
  const visible = () => current() && (ctx.isVisible?.() ?? true);
  const chosen = () => cards.find(m => m.id===selected);
  const adminHost = ctx.mode==='admin', tournamentId=ctx.tournament.id;
  const fixed = !adminHost && ctx.memberCard; // A member's explicit tournament matchup, never the full pairs browser.
  let access='unverified';
  const canWrite = () => access==='organizer' && cards.every(m=>m.read_only===false);
  const canReadHistory = () => access==='organizer' || access==='closed';
  const accessNotice = () => ({reader:'Only an administrator of this tournament can manage these cards.',
    closed:'This tournament is closed. Cards are read-only.',unverified:'Organizer access could not be verified. Use Refresh cards to retry.'})[access];
  const say = s => { if (current()) status.textContent=s; };
  const hasTarget=()=>container.hasAttribute('data-flow-pair');
  const hasDraft=()=>setup!==false || main.querySelector('[data-pair-edit]') || Boolean(main.querySelector('[data-pair-entry] input')?.value);
  function clearTarget() {for(const k of ['flowPair','flowEdition','flowNine']) delete container.dataset[k];}
  function takeTarget() {
    const {flowEdition,flowPair,flowNine}=fixed ? {flowEdition:fixed.edition,flowPair:fixed.cardId} : container.dataset;clearTarget();
    const m=cards.find(c=>c.id===flowPair && c.tournament_id===tournamentId);
    const availableNine = flowNine===undefined || (['1','2'].includes(flowNine) && m?.nines?.some(n=>n.nine===Number(flowNine)));
    if (flowEdition!==tournamentId || !m || !availableNine || (adminHost ? access!=='organizer' || m.read_only!==false
        : !m.my_side || !m.roster.some(p=>p.user_id===ctx.userId && p.side===m.my_side))) {
      selected='';nine=null;requireChoice=true;return 'That scorecard is not available for this player or tournament.';
    }
    selected=m.id;nine=flowNine===undefined ? null : Number(flowNine);requireChoice=false;
    return '';
  }
  function openRequestedCard() {
    if (!current() || !visible() || !hasTarget()) return;
    if (busy || mustRefresh || uncertainScores.size || hasDraft()) {
      clearTarget();say('Keep this scorecard open until any unsaved entry or pending change is resolved.');return;
    }
    // The organizer may have published a new card after the tab was first opened.
    void load({targeted:true});
  }
  async function readAccess() {
    if (!adminHost) return 'reader';
    try {
      if (!await isEditionOrganizer(ctx.client,tournamentId)) return 'reader';
      // Cards may be empty: their read_only flags and the original mount's status are not a publication check.
      const [source,archive]=await Promise.all([
        ctx.client.from('tournaments').select('id,status').eq('id',tournamentId).maybeSingle(),
        ctx.client.from('legacy_editions').select('source_tournament_id').eq('source_tournament_id',tournamentId).maybeSingle(),
      ]);
      if (source.error || archive.error || source.data?.id!==tournamentId || !['setup','open','live','complete','archived'].includes(source.data.status) ||
          (archive.data!==null && archive.data?.source_tournament_id!==tournamentId)) return 'unverified';
      return ['setup','open','live'].includes(source.data.status) && archive.data===null ? 'organizer' : 'closed';
    } catch { return 'unverified'; }
  }
  async function verifyOrganizer(ticket, write=true) {
    const fresh=await readAccess();
    if (!visible() || ticket!==epoch) return false;
    const wasWritable=canWrite(); access=fresh;
    const allowed=write ? canWrite() : canReadHistory();
    if (!allowed || (wasWritable && !canWrite())) { setup=false; draw(); say(accessNotice() || 'This card is read-only.'); }
    return allowed;
  }
  async function openEditor(open) {
    if (!visible() || busy) return;
    const ticket=++epoch; busy=true; controls.inert=main.inert=true;
    try { if (await verifyOrganizer(ticket)) { main.inert=false; await open(ticket); } }
    finally { busy=false; controls.inert=main.inert=false; controls.querySelector('[data-pair-action=refresh]')?.removeAttribute('disabled'); }
  }
  function openSetup(plan) {
    return openEditor(async ticket=>{
      if (ctx.refreshPlayers) {
        say('Checking current teams…');
        try { const players=await ctx.refreshPlayers(); if (!visible() || ticket!==epoch) return; ctx.players=players; }
        catch { say('The current teams could not be loaded. Open match setup again to retry.'); return; }
      }
      if (visible()) { setup=plan; draw(); say(''); }
    });
  }
  function draw() {
    if (!current()) return;
    const historyId=main.querySelector('[data-pair-history][open]')?.dataset.pairHistory;
    const m=chosen(); controls.replaceChildren(); main.replaceChildren();
    const refresh=button(fixed ? 'Refresh scorecard' : 'Refresh cards','refresh',()=>{
      if (fixed && hasDraft() && !mustRefresh) {say('Save or clear the score before refreshing.');return;}
      void load({force:true});
    });
    controls.append(refresh); refresh.disabled=busy;
    if (canWrite() && setup!==false) {
      main.append(planForm(ctx,setup || null,args => mutate('save_pair_scramble_match',args,
        data => data===args.p_match_id,() => {selected=args.p_match_id;setup=false;},'Match saved.'),
        () => {setup=false;draw();}));
      return;
    }
    if (canWrite() && loaded) controls.append(button('New match','new',()=>openSetup(null)));
    if (!cards.length) { main.append(el('p',fixed ? (loaded ? 'This paired matchup is no longer available.' : 'Checking your matchup…') : loaded ? 'No paired matches have been configured for this tournament.' : 'Loading paired matches…')); return; }
    if (!fixed) {
      const picker=select('match',requireChoice ? 'Choose a match' : '');
      cards.forEach(c=>picker.add(new Option(`${c.name} · ${pairNames(c,'cardinal')} vs ${pairNames(c,'silver')}`,c.id)));
      picker.value=selected;
      picker.addEventListener('change',()=>{clearTarget();requireChoice=false;selected=picker.value;nine=null;draw();}); controls.append(field('Match card',picker));
    }
    if (!m) return;
    const card=el('section',null,{'data-pair-card':m.id});
    card.append(el('h3',m.name),el('p',`${m.course_name} · ${m.tee_name} tees`),
      el('p',`Blue: ${pairNames(m,'cardinal')} · White: ${pairNames(m,'silver')}`));
    if (canWrite() && !m.started_at) card.append(button('Edit setup','edit-plan',()=>openSetup(m)));
    renderPlay(card,m,{ctx,nine,setNine:value=>{
      if (fixed && (busy || (hasDraft() && !window.confirm('Switch nines? Your unsaved gross score will be lost.')))) return;
      nine=value;draw();
    },say,
      editScore:canWrite() ? (score,trigger)=>openEditor(()=>editGross(card,score,trigger,mustRefresh || uncertainScores.has(score.id),(gross,reason)=>
        mutate('correct_pair_scramble_gross',{
          p_tournament_id:tournamentId,p_match_id:m.id,p_score_id:score.id,p_expected_revision:score.revision,
          p_hole:score.hole,p_side:score.side,p_gross:gross,p_reason:reason,
        },s=>s?.id===score.id && s.match_id===m.id && s.side===score.side && s.hole===score.hole && s.revision===score.revision+1 && s.gross===gross,
        ()=>{},'Correction saved. Nine and Cup points recalculated.'))) : null,
      submit:(side,hole,gross)=>mutate('submit_pair_scramble_gross',{
        p_tournament_id:tournamentId,p_match_id:m.id,p_plan_version:m.plan_version,p_side:side,p_hole:hole,p_gross:gross,
      },s=>s?.id && s.match_id===m.id && s.side===side && s.hole===hole && s.gross===gross && s.submitted_by===ctx.userId,
      ()=>{},'Gross saved. Both partners share this score.')});
    if(canReadHistory()) card.append(historyPanel(ctx,m.id,historyId===m.id,()=>verifyOrganizer(epoch,false)));
    main.append(card);
  }
  async function load({force=false,automatic=false,returning=false,targeted=false}={}) {
    const editing=()=>setup!==false || main.querySelector('[data-pair-edit]') || main.contains(document.activeElement) || main.querySelector('[data-pair-entry] input')?.value;
    if (!visible() || (automatic && ((!returning && busy) || (!adminHost && editing())))) return false;
    const ticket=++epoch;
    if (!automatic && force && adminHost) { access='unverified'; setup=false; draw(); }
    try {
      const keepDraft=automatic && editing();
      const [fresh,reply]=await Promise.all([readAccess(), keepDraft ? null : ctx.client.rpc('get_pair_scramble_cards',{p_tournament_id:tournamentId})]);
      if (!visible() || ticket!==epoch) return false;
      const roleChanged=fresh!==access; access=fresh;
      if (keepDraft || (automatic && editing())) {
        if (roleChanged) { if (!canWrite()) setup=false; draw(); say(accessNotice() || 'Organizer access verified.'); }
        return false;
      }
      const {data,error}=reply;
      if (error) throw error;
      if (!Array.isArray(data) || data.some(m=>m?.tournament_id!==tournamentId)) throw new Error('Invalid card response');
      if (targeted && hasDraft()) { clearTarget();say('Resolve your unsaved entry before switching scorecards.');return false; }
      if (fixed && !busy && !mustRefresh && hasDraft()) return false;
      const rows=fixed ? data.filter(c=>c.id===fixed.cardId && c.course_id===fixed.courseId && c.tee_id===fixed.teeId
        && c.plan_version===fixed.planVersion && c.read_only===false && c.my_side && c.roster.some(p=>p.user_id===ctx.userId && p.side===c.my_side)
        && (selected===c.id || c.nines.some(n=>!n.settled))) : data;
      const changed=JSON.stringify(rows)!==JSON.stringify(cards); cards=rows; loaded=true;
      const routed=hasTarget() || Boolean(fixed && !chosen());const routeNotice=routed ? takeTarget() : '';
      if (!chosen() && !requireChoice) selected=(cards.find(c=>c.my_side && c.nines.some(n=>!n.settled)) ?? cards[0])?.id ?? '';
      if (routed || force || roleChanged || (changed && setup===false)) { if (force || !canWrite()) setup=false; draw(); }
      if (!automatic) { mustRefresh=false; uncertainScores.clear(); }
      if (routed || !automatic || roleChanged) say(routeNotice || (adminHost && accessNotice()) || 'Cards refreshed.');
      return true;
    } catch (e) {
      if (ticket===epoch && current()) { access='unverified'; setup=false; cards=[]; loaded=false; draw(); say(`Cards unavailable: ${e.message}. Use Refresh cards to retry.`); }
      return false;
    }
  }
  async function mutate(name,args,verify,confirmed,message) {
    if (!visible() || busy || args.p_tournament_id!==tournamentId) return;
    if (mustRefresh || uncertainScores.has(args.p_score_id)) { say('Refresh cards before trying this change again.'); return; }
    const uncertain=message=>{
      if(args.p_score_id) {
        uncertainScores.add(args.p_score_id);
        const editor=main.querySelector('[data-pair-edit]');
        if(editor?.dataset.pairEdit===args.p_score_id) editor.querySelector('[type=submit]').disabled=true;
      } else mustRefresh=true;
      say(message);
    };
    const ticket=++epoch; busy=true; main.inert=true; controls.inert=true; say('Saving…');
    try {
      if (name!=='submit_pair_scramble_gross' && !await verifyOrganizer(ticket)) return;
      let reply;
      try { reply=await ctx.client.rpc(name,args); }
      catch { uncertain('The change may have saved. Refresh cards before trying again.'); return; }
      if (!current()) return;
      if (reply.error) {
        if (/^(P000[12]|22\w{3}|23\w{3}|42501)$/.test(reply.error.code ?? '')) say(reply.error.message);
        else uncertain(`The change may have saved. Refresh cards before trying again. ${reply.error.message}`);
        return;
      }
      const receipt=Array.isArray(reply.data) && reply.data.length===1 ? reply.data[0] : reply.data;
      if (!verify(receipt)) { uncertain('Unexpected receipt; the change may have saved. Refresh cards before trying again.'); return; }
      confirmed();
      const synced=await load({force:true});
      mustRefresh=!synced; say(synced ? message : `${message} Refresh unavailable; use Refresh cards before editing.`);
    } finally { busy=false; main.inert=false; controls.inert=false; controls.querySelector('[data-pair-action=refresh]')?.removeAttribute('disabled'); }
  }
  let timer, wasVisible=visible(), displayVersion=0;
  // This workspace stays mounted on Back. Keep its old controls hidden until the returning organizer is checked again.
  const syncDisplay=()=>{
    const now=visible(); if (now===wasVisible) return;
    wasVisible=now; const version=++displayVersion; root.hidden=true;
    if (now) void load({automatic:true,returning:true,force:!loaded}).finally(()=>{if (current() && displayVersion===version) root.hidden=false;});
  };
  const observer=new MutationObserver(syncDisplay);
  const workspace=adminHost && container.closest('#adminContent');
  if (workspace) observer.observe(workspace,{attributes:true,attributeFilter:['data-admin-route','hidden']});
  if (adminHost) document.addEventListener('visibilitychange',syncDisplay,{signal:ctx.signal});
  const tick=()=>{if (!document.hidden && !mustRefresh && !uncertainScores.size && !busy) void load({automatic:true,force:!loaded});};
  container.addEventListener('hereford:pair-target',openRequestedCard);
  const dispose=()=>{ ++epoch; clearInterval(timer); observer.disconnect(); document.removeEventListener('visibilitychange',syncDisplay); window.removeEventListener('focus',tick); container.removeEventListener('hereford:pair-target',openRequestedCard); cards=[];setup=false;root.remove(); };
  ctx.signal?.addEventListener('abort',dispose,{once:true});
  if (fixed) ctx.onCardState({ hasDraft:()=>Boolean(hasDraft() || mustRefresh), isBusy:()=>busy, refresh:()=>load({automatic:true}) });
  draw(); await load({force:true});
  if (current()) { timer=setInterval(tick,30_000); window.addEventListener('focus',tick,{signal:ctx.signal}); }
  return dispose;
}
