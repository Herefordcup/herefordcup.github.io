import { expect } from '@playwright/test';
import { isDeepStrictEqual as same } from 'node:util';
import { assertDisposableSupabaseUrl } from '../../scripts/e2e/safety.mjs';
import { publishFromEditor } from './friday-handoff.mjs';
import { CupMatchupCard } from './cup-matchups-journey.mjs';
import { verifyPublicSkillsAwards } from './competition-journey.mjs';
import { cradleAwards, draftFour, fact, finishFriday, noAwardLongDrive, playSingles, verifyArchiveSources } from './rules2027-ledger.mjs';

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
  return reply.request().postDataJSON();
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
  const fields=await submitAndRead(page,'correct_hole_score',()=>dialog.locator('#holeEditSave').click());
  fact(fields.expected_score_id===original.id && fields.target_round_id===original.round_id && fields.target_hole_number===1 && fields.target_gross_score===4 &&
    fields.target_reason===reason && fields.delete_score===false,'existing-score correction was sent for exactly this row');
  await has(page.locator('#resultMessage'),'Hole 1 corrected.');
}

async function confirmCradle(page,reader,decision) {
  const id=decision.target_tournament_id;
  await adminTool(page,'skills',id,{contest:'cradle'});
  const form=page.locator('[data-competition-slot="skills"] form[data-skills="podium"]');
  await wait('real Cradle placing decision opened',()=>form.isVisible());
  const places=[1,2,3].map(i=>form.locator(`[name=place_${i}]`));
  fact(same(await Promise.all(places.map(p=>p.inputValue())),['','','']),'opening the official decision did not choose finishers');
  // An official fixed allocation can be text or locked fields; never fill point values.
  // The actual confirm request below has to carry the sanctioned three values.
  const cup=form.locator('[name=cup_choice]'), preset=form.locator('[name=point_preset]');
  if(await cup.count() && await cup.isVisible() && await cup.isEnabled() && await cup.inputValue()!=='count') await cup.selectOption('count');
  if(await preset.count() && await preset.isVisible() && await preset.isEnabled()) {
    const choices=await preset.locator('option:enabled').evaluateAll(nodes=>nodes.map(n=>n.value).filter(Boolean));
    fact(same(choices,['1/0.5/0.5']),'the official Cradle cannot select a custom or alternate counted podium');
    if(await preset.inputValue()!=='1/0.5/0.5') await preset.selectOption('1/0.5/0.5');
  }
  for(const [i,p] of places.entries()) await p.selectOption(decision.podium_players[i]);
  await form.locator('[name=decision_note]').fill(decision.decision_note);
  const before=await reader.rpc('get_skills_contests',{target_tournament_id:id});
  const untouched=before.contests.find(e=>e.id===decision.target_event_id);
  fact(untouched.state==='running' && untouched.revision===decision.expected_revision && untouched.podium.length===0 &&
    (await reader.rows('skills_cup_rows','source_id',{tournament_id:id})).length===0,'drafted placings awarded nothing before explicit confirmation');
  const fields=await submitAndRead(page,'confirm_skills_podium',()=>button(form,'Confirm podium').click());
  fact(same(fields,decision),'the official form sent exactly 1 / 0.5 / 0.5 with the actual finishers and decision');
  await has(page.locator('[data-competition-slot="skills"] [role=status]'),'Podium confirmed.');
}

const publicScores = {
  tied:      { points:[4.5,4.5], labels:['4½','4½'] },
  corrected: { points:[4,5],     labels:['4','5'] },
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
    edition.expected_points===9 && edition.cardinal_total===4 && edition.silver_total===5 && edition.winner_name==='White' && edition.final_score==='Blue 4 - White 5',
    'nine reconciled points published against the exact canonical tournament');
  verifyArchiveSources(snapshot,expected,controlKeys);
  const [front,back]=singles.map(e=>results.find(r=>r.source_segment_id===e.id));
  fact(front.result==='White wins 1 Up' && front.cardinal_entry===f.players[0].name && front.silver_entry===f.players[1].name &&
    back.result==='Match Halved' && back.cardinal_entry===f.players[2].name && back.silver_entry===f.players[1].name,'archive names the right opponent and corrected result on each nine');
  await complete(true);await has(form.locator('#completionMessage'),'Completed tournament archive verified without changes.');
  fact(same(await f.read.archive(),snapshot),'replay preserved every generated row, source ID and timestamp');
  await p.public.goto('/past-trips.html');await p.public.locator('#legacy-tab-2027').click();
  await has(p.public.locator('#legacyDetails'),'Blue 4 - White 5');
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
    await adminTool(p.organizer,'skills',target);
    await wait('opened organizer skills before starting a contest',()=>button(p.organizer,'Start Long Drive').isVisible());
    for (const [id,applies] of [[target,true],[control,false]]) {
      fact(await golfers[3].rpc('is_hereford_cup_2027',{target_tournament:id})===applies,'JWT predicate distinguishes real same-year memberships by exact slug');
      const scope={target_tournament_id:id};
      const [skills,totals,sheet,draft]=await Promise.all(['get_skills_contests','get_competition_totals','get_friday_tee_sheet','get_captain_draft'].map(n=>golfers[3].rpc(n,scope)));
      fact(skills.contests.length===0 && same(totals,{blue:0,white:0,event_count:0,pending_count:0}) && sheet.sheet===null && draft.status==='not_started' &&
        (await organizer.rows('matches','id',{tournament_id:id})).length===0,'opening the tournament and its organizer tools created no draft, card, contest or award');
    }
    fact(!(await f.read.playerRounds()).length && !(await f.read.archive()).edition,'no personal rounds or result archive were seeded');
    phase='Friday publication';
    await draftFour(ctx,target);
    await adminTool(p.organizer,'friday',target);
    const groups=await publishFromEditor(f,p); // review, zero-write proof, explicit Publish, independent member/native readbacks
    phase='Friday scoring';
    const friday=await finishFriday(ctx,target,groups);
    phase='official skills decisions';
    await noAwardLongDrive(ctx,target);
    const places=await cradleAwards(ctx,target,[1,0.5,0.5],decision=>confirmCradle(p.organizer,golfers[3],decision));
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
    const custom=await cradleAwards(ctx,control,[1.5,1,0.5]);
    phase='standings and archive';
    const extras=await golfers[3].rpc('get_competition_totals',{target_tournament_id:target});
    fact(same(extras,{blue:2.5,white:1.5,event_count:3,pending_count:0}),'target extras exclude Texas, Singles and the other edition');
    await verifyPublicScore(p.public,f.tournament,'corrected');
    await finishArchive(f,p,[...friday,...places,...singles],singles,[...legacy,...custom]);
    fact((await organizer.rows('legacy_editions','id',{source_tournament_id:control})).length===0,'the second 2027 tournament was never published');
  } catch (error) {
    // Playwright action errors may contain element markup or auth data; only labelling
    // the failed phase (or our own bounded check) is safe for the hosted line reporter.
    if (error?.message?.startsWith('2027 acceptance:')) throw error;
    throw new Error(`2027 acceptance: ${phase} did not verify.`);
  }
}
