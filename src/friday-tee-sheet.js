import { isEditionOrganizer } from './admin-helpers.js?v=competition-2027-1';
import { draftField, isId, matchesReview, newLayout, readSheet, reviewSheet } from './friday-tee-sheet-model.js?v=cup-rules-2027-1';
import { renderEditor } from './friday-tee-sheet-editor.js?v=cup-rules-2027-1';
import { verifiedAttempt } from './friday-tee-sheet-readback.js?v=cup-rules-2027-1';
import { el, button, field, rosters, issueList, previewRows, sheetDocument } from './friday-tee-sheet-view.js?v=cup-rules-2027-1';

/** Authenticated lazy organizer tool. The owning host supplies the exact edition, client and lifetime. */
export async function mount(container,ctx) {
  if (ctx.signal?.aborted) return;
  const {tournament,client}=ctx, id=tournament?.id;
  const root=el('div',null,{class:'competition-tool friday-sheet'}), main=el('div');
  const status=el('p','',{role:'status',tabindex:'-1','data-friday-status':''});
  const refresh=button('Refresh tee sheet','refresh',()=>load(true));
  root.append(refresh,status,main); container.replaceChildren(root);
  const life=new AbortController();
  const current=()=>!life.signal.aborted && root.parentNode===container && ctx.tournament?.id===id;
  const visible=()=>current() && root.isConnected && !document.hidden && (ctx.isVisible?.() ?? true);
  let busy=false, state=null, edit=null, review=null, pending=null, seenSheet=null, round='texas';
  const names=new Map();
  function noteNames(people) {
    for (const p of people || []) if (p?.id && p.name && (!p.tournament_id || p.tournament_id===id)) names.set(p.id,p.name);
  }
  noteNames(ctx.players);
  const courses=(ctx.courses || []).map(c=>({...c})), teeReads=new Map();
  const say=text=>{if (current()) status.textContent=text;};
  async function loadTees(course) {
    if (!teeReads.has(course.id)) teeReads.set(course.id,(async()=>{
      const req=client.from('tees').select('id,course_id,name,rating_category,rating,slope,par,rating_par,holes(hole_number,stroke_index,par)').eq('course_id',course.id);
      const {data,error}=await (req.abortSignal?req.abortSignal(life.signal):req);
      if (error || !Array.isArray(data) || data.some(t=>t.course_id!==course.id)) throw Error('Tee data unavailable.');
      if (current()) course.tees=data;
    })().finally(()=>teeReads.delete(course.id)));
    return teeReads.get(course.id);
  }
  function requireVisible() { if (!visible()) throw Error('This Friday tool is no longer open. Refresh when you return.'); }
  async function rpc(name,args={}) {
    requireVisible();
    const req=client.rpc(name,{target_tournament_id:id,...args});
    const {data,error}=await (req.abortSignal ? req.abortSignal(life.signal) : req);
    if (error) throw error; return data;
  }
  async function snapshot(fresh) {
    const sheet=await readPublished();
    requireVisible();
    if (sheet) return {sheet};
    if (ctx.mode!=='admin' || !await isEditionOrganizer(client,id)) return {notice:'No Friday tee sheet is published. Only an organizer of this tournament can build it.'};
    requireVisible();
    const [draft,players]=await Promise.all([rpc('get_captain_draft'), fresh && ctx.refreshPlayers ? ctx.refreshPlayers() : ctx.players]);
    const field=draftField(tournament,draft,players);
    noteNames(field.people); return {draft,field};
  }
  async function readPublished() {
    const sheet=readSheet(await rpc('get_friday_tee_sheet'),id);
    if (seenSheet && sheet?.id!==seenSheet) throw Error('The previously published sheet changed or is missing. Do not create replacement cards.');
    if (!sheet) return null;
    seenSheet=sheet.id;
    requireVisible();

    if (visible() && sheet.groups.some(g=>[...g.blue,...g.white].some(user=>!names.has(user)))) {
      // A person can leave the roster after Friday. Draft entries retain their actual names.
      try { const d=await rpc('get_captain_draft'); if (d?.tournament_id===id) noteNames(d.entries?.filter(p=>!names.has(p.id))); }
      catch { /* Keep the native card visible and label unresolved names explicitly. */ }
    }
    return sheet;
  }
  function draftKey(s) {
    return JSON.stringify([s.draft?.status,s.draft?.version,s.field.people.map(p=>[p.id,p.name,p.side,p.handicap]).sort((a,b)=>a[0].localeCompare(b[0]))]);
  }
  function draw() {
    main.replaceChildren();
    if (pending) {
      main.append(el('p','Publication is still unverified. Refresh checks the saved sheet without sending another request.'));

      return;
    }
    if (!state) return;
    if (state.notice) { main.append(el('p',state.notice)); return; }
    if (state.sheet) { main.append(sheetDocument(state.sheet,names)); return; }
    if (review) {
      const reviewed=review;
      const doc=sheetDocument({...review.payload,groups:previewRows(review.payload,courses)},names);
      const confirm=el('input',null,{type:'checkbox',name:'reviewed'}), check=field('I reviewed both Friday rounds',confirm);
      check.classList.add('friday-check');
      const publish=button('Publish Friday tee sheet','publish',()=>{if (visible() && !busy && doc.isConnected && reviewed===review && confirm.checked) void publishReview(reviewed);},true);
      publish.disabled=true; confirm.addEventListener('change',()=>{publish.disabled=!confirm.checked;});
      const back=button('Back to editing','edit',()=>{
        if (!visible() || busy) return;
        review=null;draw();say('Review cleared. Review the entire sheet again after editing.');main.querySelector(`[data-friday-action="show-${round}"]`)?.focus();
      });
      main.append(doc,check,back,publish); return;
    }
    main.append(rosters(state.field));
    if (state.field.issues.length) {
      main.append(issueList(state.field.issues));
      if (state.draft?.writable===true) for (const p of state.field.people.filter(p=>p.missingIndex && isId(p.id))) {
        main.append(el('a',`Open roster for ${p.name}`,{class:'friday-roster-link',href:`admin.html?tool=roster&edition=${id}&member=${p.id}`}));
      }
      return;
    }
    edit ??= newLayout(tournament,state.field);
    main.append(renderEditor({edit,roster:state.field,tournament,courses,round,setRound:k=>{round=k;},
      active:()=>visible() && !busy && !review, loadTees, say, onReview:payload=>{
        review={payload,version:state.draft.version,draftKey:draftKey(state)};draw();say('Review both rounds before publishing.');main.querySelector('h3')?.focus();
      }}));
  }
  function lock(value) { busy=value; main.inert=value; refresh.disabled=value; }
  async function reconcile(attempt) {
    // All outcomes, including a successful receipt, require a separate exact-edition GET.
    let sheet;
    try { sheet=await readPublished(); }
    catch(e) { if (current()) {draw();say(`Publication not verified. ${e?.message || 'Readback unavailable.'} Refresh to check; no request will be resent.`);} return; }
    if (!current()) return;
    if (!sheet) {
      if (attempt.refused) {pending=null;state=null;draw();say(`Not published: ${attempt.refused}. Refresh before reviewing a new attempt.`);}
      else {draw();say('Publication not verified. No saved sheet is visible yet. Refresh to check; do not submit again.');}
      return;
    }

    const correct=verifiedAttempt(sheet,attempt);
    pending=null;state={sheet};edit=null;draw();
    say(correct?'Published Friday tee sheet verified against the saved scorecards.':sheet.id!==attempt.requestId?
      'Another request published this Friday sheet. Your request was not confirmed. The saved scorecards are shown; nothing was resubmitted.':
      'The saved sheet does not match your reviewed request. The actual published sheet is shown; nothing was resubmitted.');
  }
  async function publishReview(reviewed) {
    if (!visible() || busy || pending || !review || reviewed!==review) return;
    lock(true); say('Checking the draft, current teams and published cards…');
    try {
      const next=await snapshot(true);
      if (!current()) return;
      review=null;state=next;
      if (next.sheet) {
        edit=null;draw();say(matchesReview(next.sheet,reviewed.payload)?'An identical Friday sheet was already published. No cards were created.':'A different Friday sheet was already published. The actual saved sheet is shown; no cards were created.');return;
      }
      if (!visible() || !next.field || next.field.issues.length || draftKey(next)!==reviewed.draftKey
          || JSON.stringify(reviewSheet(edit,next.field,tournament,courses).payload)!==JSON.stringify(reviewed.payload)) {
        draw();say('The draft, roster or access changed, or this tool was closed. Check the current field and review again. Nothing was published.');return;
      }
      const attempt={...reviewed,requestId:crypto.randomUUID()}; pending=attempt;
      say('Publishing both Friday rounds…');
      try {
        const data=await rpc('publish_friday_tee_sheet',{request_id:attempt.requestId,draft_version:attempt.version,sheet_payload:attempt.payload});
        attempt.receivedReply=true; // A malformed returned receipt is not a lost network reply.
        attempt.receipt=readSheet(data,id);
      } catch(e) {
        // A named SQL refusal is definite. Network/HTTP/decoding errors are not.
        if (/^(P0001|42501|22[0-9A-Z]{3}|23[0-9A-Z]{3})$/.test(e?.code)) attempt.refused=e.message || 'The database refused the request';
      }
      if (!current()) return;
      if (!visible()) {draw();say('Refresh to verify the publication. No request will be resent.');return;}
      await reconcile(attempt);
    } catch(e) {
      if (current()) {state=null;review=null;draw();say(`Could not verify publication. ${e?.message || 'Refresh the tee sheet.'}`);}
    } finally { if (current()) {lock(false);if (visible()) status.focus();} }
  }
  async function load(fresh=false) {
    if (busy || !visible()) return;
    if (!isId(id) || !ctx.userId) { status.textContent='Sign in to this tournament to see its Friday sheet.'; return; }
    lock(true); status.textContent='Checking the Friday tee sheet…';
    try { if (pending) {await reconcile(pending);return;} const next=await snapshot(fresh); if (current()) {state=next; review=null; draw(); say('');} }
    catch(e) { if (current()) {state=null; draw(); status.textContent=`Tee sheet unavailable. ${e?.message || 'Refresh to check again.'}`;} }
    finally { if (current()) lock(false); }
  }
  function dispose() { life.abort(); root.remove(); ctx.signal?.removeEventListener('abort',dispose); }
  ctx.signal?.addEventListener('abort',dispose,{once:true});
  await load(); return dispose;
}
