import { expect } from '@playwright/test';
import { isDeepStrictEqual as same } from 'node:util';
import { assertDisposableSupabaseUrl } from '../../scripts/e2e/safety.mjs';
import { publishFromEditor } from './friday-handoff.mjs';
import { revisitCup, verifyObserverRosters } from './cup-rosters.mjs';
import { CupMatchupCard } from './cup-matchups-journey.mjs';
import { verifyPublicSkillsAwards } from './competition-journey.mjs';
import { draftFour, fact, finishFriday, legacyCradleAwards, noAwardLongDrive, playSingles,
  readOutcomeLedger, verifyOutcomeLedger, verifyArchiveSources } from './rules2027-ledger.mjs';

async function wait(message,fn) {
  try { await expect.poll(fn,{message,timeout:15_000}).toBe(true); }
  catch { fact(false,message); }
}
const button=(root,name)=>root.getByRole('button',{name,exact:true});
const has=(loc,text)=>wait('expected organizer receipt',async()=>Boolean((await loc.textContent())?.includes(text)));
async function adminTool(page,tool,edition,target={}) {
  await page.bringToFront();
  await page.goto(`/admin.html?${new URLSearchParams({tool,edition,...target})}`);
  await wait(`authorized ${tool} workspace`,async()=>await page.locator('#adminContent').isVisible() && await page.locator('#adminContent').getAttribute('data-admin-route')===tool);
}

// Each page signed in through the real GoTrue form in its own browser context.
// Reuse the loaded app module (even if its cache token changes); no bearer,
// service key or user-supplied URL ever enters this adapter or a test attachment.
function signedIn(page) {
  async function perform(kind, name, args) {
    const result=await page.evaluate(async ({kind,name,args})=>{
      const module=performance.getEntriesByType('resource').map(e=>new URL(e.name)).find(u=>u.origin===location.origin && u.pathname==='/src/supabase.js');
      if (!module) return {ok:false};
      try {
        const api=await import(module.href), db=await api.getSupabase();
        if(kind==='save') {
          await api.saveRound(args);
          const receipt=await api.completeMatchIfReady(args.matchId);
          return {ok:true,data:receipt.finalized};
        }
        let request;
        if(kind==='rpc') request=db.rpc(name,args);
        else {
          request=db.from(name).select(args.fields);
          for(const [k,v] of Object.entries(args.filters)) request=request.eq(k,v);
          if(args.order) request=request.order(args.order);
        }
        const {data,error}=await request;
        return error ? {ok:false,code:error.code} : {ok:true,data};
      } catch {return {ok:false};}
    },{kind,name,args});
    const code=/^[A-Z0-9]{5,10}$/.test(result.code) ? ` (${result.code})` : '';
    fact(result.ok,`signed-in ${kind} ${name}${code}`);
    return result.data;
  }
  return {rpc:(name,args)=>perform('rpc',name,args), rows:(name,fields,filters,order)=>perform('read',name,{fields,filters,order}),
    save:args=>perform('save','ordinary scorecard',args)};
}

async function submitAndRead(page,name,action) {
  const origin=assertDisposableSupabaseUrl(process.env.E2E_SUPABASE_URL);
  const [reply]=await Promise.all([page.waitForResponse(r=>{
    const u=new URL(r.url());return u.origin===origin && u.pathname===`/rest/v1/rpc/${name}` && r.request().method()==='POST';
  }),action()]);
  fact(reply.ok(),`organizer ${name} acknowledged`);
  return reply;
}

async function postPlayerCard(page,i,match,scores,tee,userId,edition) {
  await page.bringToFront();
  const card=new CupMatchupCard(page,{edition,match,tee,actor:userId});
  await card.enterPlay();
  await wait('assigned Singles matchup is an explicit choice',()=>card.choice.isVisible());
  fact(!await card.card.count() && !await card.view.locator('#matchSelect:visible,#teeSelect:visible,#saveRound:visible').count(),
    'canonical Singles does not ask the player to choose or configure the course or tee');
  await card.open();
  const playable=await card.hole.locator('option').evaluateAll(nodes=>nodes.map(n=>Number(n.value)).filter(h=>h>0));
  fact(same(playable,scores.map(h=>h.hole_number)), 'this Singles player has exactly their assigned holes');
  const reader=signedIn(page), gross=h=>[{user_id:userId,gross_score:h.gross_score}];
  for(const [j,h] of scores.entries()) {
    const draft=await card.draft(h.hole_number,gross(h));
    if(!j) fact(!(await reader.rows('rounds','id',{match_id:match,user_id:userId})).length,'editing the unsent card did not persist a round or scores');
    await card.saveDraft(draft,i===2 && j===scores.length-1);
    // The final save may retire the matchup from Play. Check its locked native readback below.
    if(i!==2 || j<scores.length-1) await card.locked(h.hole_number,gross(h));
  }
  const result=await reader.rpc('get_cup_side_card',{p_tournament_id:edition,p_match_id:match});
  const posted=result.segments.flatMap(s=>s.scores).filter(h=>h.user_id===userId).sort((a,b)=>a.hole_number-b.hole_number);
  fact(result.actor_id===userId && result.match_id===match && (result.match_status==='final')===(i===2) &&
    same(posted.map(({hole_number,gross_score})=>({hole_number,gross_score})),scores), 'each Singles gross survived its own submission, and only the last assigned save settled both nines');
}

async function correctFront(page,edition,match,original,reason) {
  await adminTool(page,'scorecards',edition,{match});
  await wait('organizer selected the completed native match',async()=>await page.locator('#resultMatch').inputValue()===match);
  const edit=page.locator(`button[data-edit-hole][data-entry-id="${original.id}"]:not(#scorecardMore *)`);
  const picker=page.locator('#scorecardCard');
  await wait('exact saved row or its loaded round picker',async()=>await edit.isVisible() || (await picker.isVisible() && await picker.locator(`option[value="round:${original.round_id}"]`).count()===1));
  if(!await edit.isVisible()) await picker.selectOption(`round:${original.round_id}`);
  await edit.click();
  const dialog=page.locator('#holeEditDialog');
  fact(await dialog.getAttribute('data-entry-id')===original.id && await dialog.locator('#holeEditGross').inputValue()==='5' &&
    await dialog.locator('#holeEditReason').inputValue()==='', 'opened the existing gross and an empty correction reason');
  await dialog.locator('#holeEditGross').fill('4');
  await dialog.locator('#holeEditReason').fill(reason);
  const reader=signedIn(page);
  const draft=await reader.rows('scores','id,gross_score',{id:original.id});
  fact(same(draft,[{id:original.id,gross_score:5}]) && !(await reader.rows('score_correction_audit','score_id',{round_id:original.round_id})).length,
    'editing the correction form did not change the score or append an audit');
  const reply=await submitAndRead(page,'correct_hole_score',()=>dialog.locator('#holeEditSave').click());
  const fields=reply.request().postDataJSON();
  fact(fields.expected_score_id===original.id && fields.target_round_id===original.round_id && fields.target_hole_number===1 && fields.target_gross_score===4 &&
    fields.target_reason===reason && fields.delete_score===false,'existing-score correction was sent for exactly this row');
  await has(page.locator('#resultMessage'),'Hole 1 corrected.');
}

const skillsBox=page=>page.locator('[data-competition-slot="skills"]');
// One snapshot from the original member document: never let a current total
// excuse a withdrawn winner, or a fresh result conceal a stale team score.
export async function memberOutcomeVisible(page,original,event,score) {
  const labels=event.places.map((p,i)=>`${['1st','2nd','3rd'][i]} · ${p.name} · ${p.side==='cardinal'?'Blue':'White'} · ${p.points} Cup ${p.points===1?'point':'points'}`);
  return page.evaluate(({original,kind,id,revision,state,labels,points})=>{
    const cup=document.querySelector('#cupView'), host=cup?.querySelector('details[data-competition-member="skills"][open] [data-competition-slot="skills"]');
    const selected=host?.querySelector('[data-skills-event]'), picker=host?.querySelector('[name=contest_kind]');
    const actual=[...(cup?.querySelectorAll('#cupStandingsScore strong') ?? [])];
    if (original!==document || !host?.checkVisibility() || !selected?.checkVisibility() || picker?.value!==kind || host.querySelector('form')
      || selected.dataset.skillsEvent!==id || selected.dataset.skillsRevision!==String(revision)
      || actual.length!==2 || !actual.every((n,i)=>n.checkVisibility() && n.textContent.trim()===points[i])) return false;
    const official=selected.querySelector('[data-skills=official]');
    if (state==='running') return !official && !labels.length;
    const rows=[...(official?.querySelectorAll('li') ?? [])];
    return state==='confirmed' && Boolean(official?.checkVisibility()) && rows.length===labels.length
      && rows.every((n,i)=>n.checkVisibility() && n.textContent.trim()===labels[i]);
  },{original,kind:event.kind,id:event.id,revision:event.revision,state:event.state,labels,points:[String(score.blue),String(score.white)]}).catch(()=>false);
}
async function revealField(field) {
  // Open actual disclosures (including optional places), never force-click a hidden input.
  for(const detail of await field.locator('xpath=ancestor::details').all()) {
    if(await detail.getAttribute('open')===null) await detail.locator(':scope > summary').click();
  }
}

export async function fillOutcomePlaces(form,places,fresh) {
  const placeField=i=>form.locator(`select[name=place_${i+1}]`);
  // Free previous selections first; the editor can disable a golfer who is still in another slot.
  for(let i=2;i>=0;i--) {
    const select=placeField(i);
    if(!await select.count()) continue;
    const selected=await select.inputValue();
    if(fresh) fact(!selected,'opening a fresh result did not choose a golfer');
    else if(selected && selected!==places[i]?.id) { await revealField(select); await select.selectOption(''); }
  }
  for(const [i,player] of places.entries()) {
    const select=placeField(i), points=form.locator(`input[name=points_${i+1}]`);
    await revealField(select);
    const option=select.locator('option:enabled').filter({hasText:player.name});
    await wait('the real roster name is selectable without a qualifying score',async()=>await option.count()===1 && await option.getAttribute('value')===player.id);
    await select.selectOption({label:await option.evaluate(o=>o.label)});
    fact(await points.isEditable(),'the organizer can change this placing’s points');
    await points.fill(String(player.points));
  }
}

// Interrupt only the read following a real successful save on this disposable
// stack. Never intercept the writer or fabricate a successful write response.
async function interruptedLinkedSave(page,edition,kind,post) {
  const origin=assertDisposableSupabaseUrl(process.env.E2E_SUPABASE_URL), href=page.url(), url=new URL(href);
  fact(url.searchParams.get('edition')===edition && url.searchParams.get('tool')==='skills' && url.searchParams.get('contest')===kind,'recovery starts on the exact saved contest');
  const read=u=>u.origin===origin && u.pathname==='/rest/v1/rpc/get_skills_contests';
  const box=skillsBox(page), refresh=button(box,'Refresh results'), original=await page.evaluateHandle(()=>document);
  let hold=true,acknowledged=false,interrupted=false;const mutations=[];
  const rpc=req=>{const u=new URL(req.url());return u.origin===origin && req.method()==='POST' && u.pathname.startsWith('/rest/v1/rpc/') ? u.pathname.split('/').at(-1) : '';};
  const watch=req=>{const n=rpc(req);if(n.includes('skills') && !n.startsWith('get_'))mutations.push(n);};
  const ack=r=>{if(r.ok() && rpc(r.request())==='record_skills_outcome')acknowledged=true;};
  const fault=route=>{
    const r=route.request();
    if(hold && acknowledged && r.method()==='POST' && r.postDataJSON()?.target_tournament_id===edition){interrupted=true;return route.abort('failed');}
    return route.fallback();
  };
  page.on('request',watch);page.on('response',ack);await page.route(read,fault);
  try {
    const response=await post();
    await wait('a linked result with an interrupted read keeps its status and only read-only recovery',async()=>interrupted && await refresh.isVisible() && await refresh.isEnabled()
      && !await box.locator('form :is(button,input,select,textarea):visible:enabled').count()
      && /refresh|verify|verified/i.test((await box.locator('[role=status]:visible').allInnerTexts()).join(' ')));
    hold=false;
    const check=await submitAndRead(page,'get_skills_contests',()=>refresh.click());
    const {event_id,revision}=await response.json(),sheet=await check.json();
    fact(sheet?.tournament_id===edition && sheet.editable===true && sheet.contests?.some(c=>c.id===event_id && c.kind===kind && c.revision===revision && c.state==='confirmed'),
      'read-only recovery fetched the confirmed revision for the original edition and event');
    fact(page.url()===href && await page.evaluate(d=>d===document,original).catch(()=>false) && same(mutations,['record_skills_outcome']),
      'the same organizer document recovered without another award');
    return response;
  } finally {hold=false;page.off('request',watch);page.off('response',ack);await page.unroute(read,fault);await original.dispose();}
}

// The successful read replaces the entire Save form. Separate visibility and
// disabled checks can wait on a button that no longer exists between the two.
export function organizerOutcomeLocked(box, expected) {
  return box.evaluateAll((hosts, {edition, kind, id, revision}) => {
    if (hosts.length !== 1) return false;
    const host = hosts[0], sheet = host.querySelector('[data-skills-event]');
    const title = sheet?.querySelector('[data-skills=official] h3');
    const reopen = host.querySelectorAll('form[data-skills=reopen]');
    return Boolean(title?.checkVisibility()) && title.textContent === 'Confirmed result'
      && !sheet.closest('[inert], [aria-busy=true]') && !host.querySelector('form[data-skills=outcome]')
      && reopen.length === 1 && sheet.contains(reopen[0])
      && host.querySelector('[name=contest_kind]')?.value === kind
      && sheet.dataset.skillsEdition === edition && sheet.dataset.skillsKind === kind
      && sheet.dataset.skillsEvent === id && sheet.dataset.skillsRevision === String(revision);
  }, expected);
}

async function saveOutcome(page,reader,edition,kind,places,before,previous=null) {
  const box=skillsBox(page), choose=box.locator('select[name=contest_kind]');
  await choose.selectOption(kind);
  const form=box.locator('form[data-skills=outcome]');
  await revealField(form);
  await wait('organizer can enter this contest result without starting or qualifying',()=>form.isVisible());
  await fillOutcomePlaces(form,places,!previous);
  fact(same(await readOutcomeLedger(reader,edition),before),'viewing the contest and drafting a result did not create an event, placing or award');
  const post=()=>submitAndRead(page,'record_skills_outcome',()=>button(form,'Save result').click());
  const reply=previous ? await interruptedLinkedSave(page,edition,kind,post) : await post();
  fact(same(reply.request().postDataJSON(),{target_tournament_id:edition,contest_kind:kind,target_event_id:previous?.id??null,
    expected_revision:previous?.revision??null,podium_players:places.map(p=>p.id),place_points:places.map(p=>p.points)}),
    'Save result sent only the selected golfers and points with the correct new or running event precondition');
  const {event_id:id,revision}=await reply.json();
  fact(typeof id==='string' && id.length>0 && Number.isSafeInteger(revision) && revision>0 &&
    (!previous || (id===previous.id && revision===previous.revision+1)), 'the result receipt identifies the saved event and revision');
  await wait('a confirmed result cannot be overwritten without reopening',()=>organizerOutcomeLocked(box,{edition,kind,id,revision}));
  return {id,revision,kind,state:'confirmed',places};
}

async function reopenOutcome(page,organizer,edition,event,actor) {
  const box=skillsBox(page);
  await box.locator('select[name=contest_kind]').selectOption(event.kind);
  const form=box.locator('form[data-skills=reopen]'); await revealField(form);
  const reason='Organizer checked the Cradle finishers and Cup amounts.';
  await form.locator('[name=change_reason]').fill(reason);
  const reply=await submitAndRead(page,'reopen_skills_contest',()=>form.locator('button[type=submit]').click());
  const revision=await reply.json();
  fact(same(reply.request().postDataJSON(),{target_tournament_id:edition,target_event_id:event.id,expected_revision:event.revision,change_reason:reason}) &&
    revision===event.revision+1,'reopening required the current confirmed revision and a correction reason');
  const audit=await organizer.rows('skills_contest_audit','action,actor_id,reason',{tournament_id:edition,event_id:event.id,revision});
  fact(same(audit,[{action:'reopen',actor_id:actor,reason}]), 'the exact event has an attributed reopen audit');
  await wait('the reopened contest offers outcome entry',async()=>await box.locator('form[data-skills=outcome]').count()===1);
  return {...event,revision,state:'running',places:[]};
}

async function playSkillsOutcomes(f,p,ctx) {
  const edition=f.tournament.id, page=p.organizer, reader=ctx.golfers[3];
  const score=(blue,white,event_count,pending_count=0)=>({blue,white,event_count,pending_count});
  const person=(i,points)=>({id:f.players[i].id,name:f.players[i].name,side:i%2?'silver':'cardinal',points});
  const check=async(events,totals)=>{
    const snapshot=await readOutcomeLedger(reader,edition);
    return {snapshot,keys:verifyOutcomeLedger(snapshot,edition,events,totals)};
  };
  const golf=()=>Promise.all([ctx.organizer.rows('matches','id',{tournament_id:edition},'id'),
    ctx.organizer.rows('pair_scramble_matches','id',{tournament_id:edition},'id'),
    ctx.organizer.rows('tournament_events','id',{tournament_id:edition},'id'),f.read.playerRounds()]);
  const priorGolf=await golf();
  fact(priorGolf.every(rows=>rows.length===0),'no match, itinerary entry or round precedes skills result entry');
  await adminTool(page,'skills',edition);
  // This member already opened the empty Skills disclosure before the first award.
  const member=p.partner,original=await member.evaluateHandle(()=>document),nav=member.locator('#memberNav');
  async function checkMember(event,totals,action) {
    await member.bringToFront();
    if(action==='refresh') await button(skillsBox(member),'Refresh results').click();
    else await button(nav,'Cup').click();
    await wait(`original member phone agrees on the ${event.state} result and Cup total after ${action}`,()=>memberOutcomeVisible(member,original,event,totals));
  }
  try {
    const {snapshot:empty}=await check([],score(0,0,0));
    const cradle=await saveOutcome(page,reader,edition,'cradle',[person(1,2),person(2,1.5),person(3,1)],empty);
    const first=await check([cradle],score(1.5,3,1)); // Long Drive still does not exist.
    await checkMember(cradle,first.snapshot.totals,'refresh');
    await page.bringToFront();const drive=await saveOutcome(page,reader,edition,'long_drive',[person(0,2.5)],first.snapshot);
    const both=await check([cradle,drive],score(4,3,2));
    fact(same(both.keys.slice(0,first.keys.length),first.keys),'entering Long Drive left each Cradle placing intact');
    await member.bringToFront();await button(nav,'Home').click();
    await adminTool(page,'skills',edition,{contest:'cradle'});
    const reopened=await reopenOutcome(page,ctx.organizer,edition,cradle,ctx.adminId);
    const withdrawn=await check([reopened,drive],score(2.5,0,2,1));
    await checkMember(reopened,withdrawn.snapshot.totals,'return');
    await page.bringToFront();const corrected=await saveOutcome(page,reader,edition,'cradle',[person(3,2.5),person(2,1)],withdrawn.snapshot,reopened);
    const final=await check([corrected,drive],score(3.5,2.5,2));
    await checkMember(corrected,final.snapshot.totals,'refresh');
    fact(same(withdrawn.keys,[both.keys.at(-1)]) && same(final.keys.at(-1),both.keys.at(-1)) && same(await golf(),priorGolf),
      'correcting Cradle left the Long Drive award, matches, schedule and individual rounds untouched');
    return final;
  } finally {await original.dispose();}
}

const publicScores = {
  tied:      { points:[6.5,6.5], labels:['6½','6½'] },
  corrected: { points:[6,7],     labels:['6','7'] },
};
export async function verifyPublicScore(page,tournament,stage,apiUrl=process.env.E2E_SUPABASE_URL) {
  const origin=assertDisposableSupabaseUrl(apiUrl), expected=publicScores[stage];
  const [reply]=await Promise.all([
    page.waitForResponse(r=>{
      const url=new URL(r.url());
      return url.origin===origin && url.pathname==='/rest/v1/rpc/get_public_tournament_preview' && r.request().method()==='POST';
    }),
    page.goto('/index.html'),
  ]).catch(()=>[]);
  const preview=reply?.ok() ? await reply.json().catch(()=>null) : null;
  fact(preview,'signed-out public preview returned data');
  // The anonymous feed omits IDs and slugs. Match every public edition field to the owned fixture row.
  const {name,edition_year:editionYear,starts_on:startsOn,ends_on:endsOn,status}=tournament;
  fact(same(preview.tournament,{name,editionYear,startsOn,endsOn,status}),'signed-out preview identifies the canonical edition');
  fact(same([preview.totals?.blue,preview.totals?.white],expected.points),'signed-out preview has the expected numeric totals');
  await wait('signed-out preview rendered the fixture edition',async()=>(await page.locator('#tournamentMeta').textContent())?.startsWith(`${name} · `));
  const labels=await page.locator('#cardinalTotal:visible, #silverTotal:visible').allInnerTexts();
  fact(same(labels,expected.labels),'signed-out standings agree with this scorecard state');
}

async function finishArchive(f,p,expected,singles,controlKeys) {
  const id=f.tournament.id, page=p.organizer;
  await adminTool(page,'completion',id);
  const form=page.locator('#tournamentCompletionForm'), phrase=form.locator('#completionConfirmation'), submit=form.locator('button[type=submit]');
  await form.locator('#completionTournament').selectOption(id);
  await button(form,'Refresh competition status').click();
  await has(form.locator('#completionReadiness'),'Type COMPLETE 2027 HEREFORD CUP');
  fact(await submit.isDisabled() && (await f.read.archive()).edition===null,'there is no archive before the explicit completion confirmation');
  const complete=async(replay=false)=>{
    await phrase.fill('COMPLETE 2027 HEREFORD CUP');
    if (!replay) fact((await f.read.archive()).edition===null,'typing the completion phrase did not publish Past Trips');
    await submit.click();
  };
  await complete();await has(form.locator('#completionMessage'),'Tournament completed and Past Trips published.');
  const snapshot=await f.read.archive(), {edition,results}=snapshot;
  fact(edition?.source_tournament_id===id && edition.status==='completed' && edition.published===true && edition.edition_year===2027 &&
    edition.expected_points===13 && edition.cardinal_total===6 && edition.silver_total===7 && edition.winner_name==='White' && edition.final_score==='Blue 6 - White 7',
    'all thirteen points reconciled against the exact canonical tournament');
  verifyArchiveSources(snapshot,expected,controlKeys);
  const [front,back]=singles.map(e=>results.find(r=>r.source_segment_id===e.id));
  fact(front.result==='White wins 1 Up' && front.cardinal_entry===f.players[0].name && front.silver_entry===f.players[1].name &&
    back.result==='Match Halved' && back.cardinal_entry===f.players[2].name && back.silver_entry===f.players[1].name,'archive names the right opponent and corrected result on each nine');
  await complete(true);await has(form.locator('#completionMessage'),'Completed tournament archive verified without changes.');
  fact(same(await f.read.archive(),snapshot),'replay preserved every generated row, source ID and timestamp');
  await p.public.goto('/past-trips.html');await p.public.locator('#legacy-tab-2027').click();
  await has(p.public.locator('#legacyDetails'),'Blue 6 - White 7');
  await verifyPublicSkillsAwards(p.public,results);
  const rendered=await p.public.locator('#legacyDetails .legacy-results article').evaluateAll(nodes=>nodes
    .filter(n=>n.querySelector('small')?.textContent?.startsWith('1v1 - '))
    .map(n=>['small','strong',':scope > span:not(.legacy-result-points)','.legacy-result-points'].map(s=>n.querySelector(s)?.textContent)));
  fact(same(rendered,[['1v1 - Front 9',`${f.players[0].name} vs ${f.players[1].name}`,`${f.players[1].name} won`,'Blue 0 - White 1'],
    ['1v1 - Back 9',`${f.players[2].name} vs ${f.players[1].name}`,'Points split','Blue 0.5 - White 0.5']]),'Past Trips shows both real opponents, corrected front and split back');

}

export async function play2027Rules(f,p) {
  const target=f.tournament.id, control=f.control?.id, pages=[p.blue,p.white,p.member,p.partner];
  fact(f.archiveLane && f.rulesLane && f.tournament.slug==='hereford-cup-2027' && f.tournament.edition_year===2027 && control && control!==target,
    'mutation journey requires its own empty disposable canonical fixture and separate control');
  for(const page of Object.values(p)) { page.setDefaultTimeout(15_000); page.setDefaultNavigationTimeout(25_000); }
  const ctx={organizer:signedIn(p.organizer),golfers:pages.map(signedIn),players:f.players,adminId:f.organizer.id};
  let phase='edition selection';
  try {
    const {organizer,golfers}=ctx;
    // Historical sentinels deliberately request no old player names or private notes.
    const history=async()=>{
      const editions=(await golfers[3].rows('legacy_editions','id,edition_year,updated_at',{published:true,status:'completed'},'id')).filter(e=>e.edition_year!==2027);
      const rows=await Promise.all(editions.map(e=>golfers[3].rows('legacy_results','id,updated_at',{edition_id:e.id},'id')));
      fact(editions.length>0 && rows.some(r=>r.length),'previously published editions and rows exist');
      return {editions,rows};
    };
    const priorHistory=await history();
    await adminTool(p.organizer,'skills',target);
    const box=skillsBox(p.organizer), choose=box.locator('select[name=contest_kind]');
    await wait('opened organizer skills before recording either result',async()=>await choose.isVisible() && await choose.isEnabled());
    fact(same(await choose.locator('option').evaluateAll(nodes=>nodes.map(o=>o.value).sort()),['cradle','long_drive']), 'both canonical contest types are available without scheduling');
    for(const kind of ['cradle','long_drive']) {
      await choose.selectOption(kind);
      fact(!await box.locator('[data-skills=official]').count(), 'viewing a new contest does not show an official result');
    }
    await p.partner.setViewportSize({width:390,height:844});
    await revisitCup(p.partner);
    await verifyObserverRosters(p.partner,f,{status:'not_started'});
    const disclosure=p.partner.locator('#cupView details[data-competition-member="skills"]');
    if(!await disclosure.evaluate(el=>el.open)) await disclosure.locator(':scope > summary').click();
    await wait('ordinary player opened Skills',()=>skillsBox(p.partner).getByRole('heading').first().isVisible());
    fact(!await skillsBox(p.partner).locator('form').count(),'an ordinary player cannot record a skills outcome');
    for (const [id,applies] of [[target,true],[control,false]]) {
      fact(await golfers[3].rpc('is_hereford_cup_2027',{target_tournament:id})===applies,'JWT predicate distinguishes real same-year memberships by exact slug');
      const scope={target_tournament_id:id};
      const [skills,totals,sheet,draft]=await Promise.all(['get_skills_contests','get_competition_totals','get_friday_tee_sheet','get_captain_draft'].map(n=>golfers[3].rpc(n,scope)));
      fact((skills.outcome_entry===true)===applies && skills.contests.length===0 && same(totals,{blue:0,white:0,event_count:0,pending_count:0}) && sheet.sheet===null && draft.status==='not_started' &&
        (await organizer.rows('matches','id',{tournament_id:id})).length===0,'opening the tournament and its organizer tools created no draft, card, contest or award');
    }
    verifyOutcomeLedger(await readOutcomeLedger(golfers[3],target),target,[],{blue:0,white:0,event_count:0,pending_count:0});
    fact(!(await f.read.playerRounds()).length && !(await f.read.archive()).edition,'no personal rounds or result archive were seeded');
    phase='captain draft';
    await draftFour(ctx,target);
    await revisitCup(p.member);
    await verifyObserverRosters(p.member,f,{status:'complete',cardinal:[f.players[0],f.players[2]],silver:[f.players[1],f.players[3]]});
    phase='organizer skills outcomes';
    const {snapshot:recordedSkills,keys:places}=await playSkillsOutcomes(f,p,ctx);
    phase='Friday publication';
    await adminTool(p.organizer,'friday',target);
    const groups=await publishFromEditor(f,p,recordedSkills); // publishing must leave the saved skills alone
    phase='Friday scoring';
    const friday=await finishFriday(ctx,target,groups);
    phase='canonical Singles and correction';
    const singles=await playSingles(ctx,target,f.course.id,f.tee.id,{target:true,
      score:(i,match,scores)=>postPlayerCard(pages[i],i,match,scores,f.tee.id,f.players[i].id,target),
      correct:async(match,original,reason)=>{await verifyPublicScore(p.public,f.tournament,'tied');await correctFront(p.organizer,target,match,original,reason);}});
    phase='same-year control';
    await draftFour(ctx,control);
    const legacy=await playSingles(ctx,control,f.course.id,f.tee.id,{target:false,score:async(i,match,scores)=>{
      const finalized=await golfers[i].save({userId:f.players[i].id,matchId:match,courseId:f.course.id,teeId:f.tee.id,courseHandicap:f.players[i].handicap,scores});
      fact(finalized===(i===2),'same-year uncapped match waits for the last assigned save');
    }});
    await noAwardLongDrive(ctx,control);
    const custom=await legacyCradleAwards(ctx,control,[1.5,1,0.5]);
    phase='standings and archive';
    const extras=await golfers[3].rpc('get_competition_totals',{target_tournament_id:target});
    fact(same(extras,{blue:4.5,white:3.5,event_count:3,pending_count:0}),'target extras exclude Texas, Singles and the other edition');
    await verifyPublicScore(p.public,f.tournament,'corrected');
    await finishArchive(f,p,[...friday,...places,...singles],singles,[...legacy,...custom]);
    fact(same(await history(),priorHistory),'recording skills, completing and replaying the Cup preserved earlier published editions and row versions');
    fact((await organizer.rows('legacy_editions','id',{source_tournament_id:control})).length===0,'the second 2027 tournament was never published');
  } catch (error) {
    // Playwright action errors may contain element markup or auth data; only labelling
    // the failed phase (or our own bounded check) is safe for the hosted line reporter.
    if (error?.message?.startsWith('2027 acceptance:')) throw error;
    throw new Error(`2027 acceptance: ${phase} did not verify.`);
  }
}
