import { expect } from '@playwright/test';
import { isDeepStrictEqual as same } from 'node:util';
import { openCaptainTools, revisitCup, submitCaptainPick, verifyObserverRosters } from './cup-rosters.mjs';
import { assertDisposableSupabaseUrl } from '../../scripts/e2e/safety.mjs';

// Members and organizers write through the UI. Their independent reads use
// their signed-in SDK; only the isolated fixture expands and inspects the queue.
const check=(condition,label)=>expect(Boolean(condition),label).toBe(true);
const wait=(label,fn)=>expect.poll(fn,{message:label,timeout:15_000}).toBe(true);
const named=(root,name)=>root.getByRole('button',{name,exact:true});
const has=(loc,text)=>wait(text,async()=>((await loc.textContent())||'').includes(text));
const slot=(page,key)=>page.locator(`[data-competition-slot="${key}"]`);
async function read(page,feature,id){
  return page.evaluate(async({feature,id})=>{
    const {getSupabase}=await import('/src/supabase.js?v=weekend-flow-1');
    const endpoints={pairs:['get_pair_scramble_cards',{p_tournament_id:id}],
      skills:['get_skills_contests',{target_tournament_id:id}],points:['get_competition_totals',{target_tournament_id:id}],
      draftEmail:['get_notification_preferences',{target_tournament_id:id}]};
    const {data,error}=await (await getSupabase()).rpc(...endpoints[feature]);
    if(error) throw new Error(`Member ${feature} readback failed (${error.code||'unknown'}).`);
    return feature==='draftEmail' ? data?.draft_pick_email_enabled : data;
  },{feature,id});
}
export async function saveDraftPickEmails(page,id,enabled,apiUrl=process.env.E2E_SUPABASE_URL){
  const endpoint=assertDisposableSupabaseUrl(apiUrl)+'/rest/v1/rpc/save_email_notification_preferences';
  const url=new URL(page.url());
  check(url.origin==='http://127.0.0.1:4173' && url.pathname==='/portal.html','draft preferences require the disposable member portal');
  await page.bringToFront();
  const nav=page.locator('#memberNav'); await named(nav,'More').click();
  const form=page.locator('#moreView #notificationPreferencesForm');
  const choice=form.getByRole('checkbox',{name:/^Draft pick emails\b/});
  check(await choice.count()===1 && await choice.getAttribute('name')==='draftPickEmailEnabled','one labeled draft email checkbox');
  check(await form.locator('input,select,textarea,button').evaluateAll(controls=>{
    const settings=controls.filter(c=>c.type!=='submit');
    return settings.length+1===controls.length && new Set(settings.map(c=>c.name)).size===settings.length && settings.every(c=>
      c.type==='checkbox' && ['remindersEnabled','scheduleUpdatesEnabled','newMemberAdminEnabled','draftPickEmailEnabled'].includes(c.name));
  }),'no phone, verification, consent or channel picker in Notifications');
  await wait('draft pick emails start enabled for a fresh golfer',()=>choice.isChecked());
  await choice.setChecked(enabled);
  const [reply]=await Promise.all([page.waitForResponse(r=>r.url()===endpoint && r.request().method()==='POST'),named(form,'Save notification settings').click()]);
  let acknowledged=false;
  try {
    const posted=reply.request().postDataJSON();
    acknowledged=reply.ok() && posted?.target_tournament_id===id && posted.target_draft_pick_email_enabled===enabled
      && (await reply.json())?.draft_pick_email_enabled===enabled;
  } catch { /* Do not include an unexpected request or response body in the report. */ }
  check(acknowledged,'the email preference save acknowledged the requested choice');
  check(await read(page,'draftEmail',id)===enabled,'member preference readback did not match the saved choice');
  await named(nav,'Home').click();
}
async function member(page,key){
  await page.bringToFront();
  const nav=page.locator('#memberNav');
  await named(nav,key==='pairs'?'Play':'Cup').click();
  const detail=page.locator(`details[data-competition-member="${key}"]`);
  if(!await detail.evaluate(el=>el.open)) await detail.locator(':scope > summary').click();
  return slot(page,key);
}
async function admin(page,key){
  await page.bringToFront();
  const chooser=page.locator('#adminTool');
  if(await chooser.isVisible()) await chooser.selectOption(key);
  else {
    const menu=page.locator('#adminSectionLinks');
    await menu.locator(`[data-admin-route="${({draft:'players',roster:'players',pairs:'rounds',skills:'tournament',completion:'tournament'})[key]}"]`).click();
    await menu.locator(`[data-admin-route="${key}"]`).click();
  }
  await wait(`organizer reached ${key}`,async()=>(await page.locator('#adminContent').getAttribute('data-admin-route'))===key);
  return key==='completion'?page.locator('#tournamentCompletionForm'):key==='roster'?page.locator('#activeMembers'):slot(page,key);
}
const presetSides=['silver','cardinal','cardinal','cardinal'];
async function hasDraftSides(f,sides){
  const rows=await f.read.memberships();
  return f.players.every((p,i)=>rows.some(m=>m.tournament_id===f.tournament.id && m.user_id===p.id && m.status==='active' && m.team===sides[i]));
}
// Used by the standalone hosted archive journey and offline Chrome/PGlite exercise.
export async function startFourPresetDraft(box,f){
  const [blue,white,...pool]=f.players;
  check(await hasDraftSides(f,presetSides),'expected four unchanged preseason teams');
  await named(box,'Refresh').click();
  for(const [label,value] of [['Blue captain',blue.id],['White captain',white.id],['First pick','cardinal'],['Pick order','alternating']]) await box.getByLabel(label,{exact:true}).selectOption(value);
  await box.locator('summary').filter({hasText:'Participating pool'}).click();
  for(const golfer of pool) await box.getByRole('checkbox',{name:`${golfer.name} · Team Blue`,exact:true}).check();
  const review=box.getByRole('group',{name:'Preset teams that will change'});
  check(await review.getByRole('listitem').count()===4 && await hasDraftSides(f,presetSides),'review did not move any of the four golfers');
  await named(box,'Start draft').click(); await has(box,"Pick 1: Blue's turn.");
  check(await hasDraftSides(f,['cardinal','silver',null,null]),'both captains changed sides and both pool golfers are available');
}
async function draft(f,p){
  const [blueCaptain,whiteCaptain,bluePartner,whitePartner]=f.players;
  const complete={status:'complete',cardinal:[blueCaptain,bluePartner],silver:[whiteCaptain,whitePartner]};
  const priorViewport=p.blue.viewportSize();
  await p.blue.setViewportSize({width:390,height:844});
  // Both independent phones are already on Cup before setup. A later real Cup visit
  // must discover captaincy without reloading the document or seeding a client role.
  for (const phone of [p.blue,p.white]) {
    await revisitCup(phone);
    await verifyObserverRosters(phone,f,{status:'not_started'});
  }
  // Visit pairs before anyone has a team, then return to the same mounted tool after picks.
  const pair=await admin(p.organizer,'pairs'); await wait('empty pair planner loaded',()=>named(pair,'New match').isVisible());
  const roster=await admin(p.organizer,'roster');
  for (const [i,golfer] of f.players.entries()) {
    const select=roster.locator('article').filter({has:p.organizer.getByText(golfer.name,{exact:true})}).getByRole('combobox',{name:'Tournament team',exact:true});
    await select.selectOption(presetSides[i]);
    await wait('fixture preset saved to the owned edition',async()=>(await f.read.memberships()).some(m=>m.user_id===golfer.id && m.team===presetSides[i]));
  }
  await revisitCup(p.member);
  await verifyObserverRosters(p.member,f,{status:'not_started',cardinal:[whiteCaptain,bluePartner,whitePartner],silver:[blueCaptain]});
  const box=await admin(p.organizer,'draft');
  await startFourPresetDraft(box,f);
  const white=await openCaptainTools(p.white); await has(white,"Pick 1: Blue's turn.");
  check(!(await named(white,'Confirm pick').count()),'off-turn captain has no pick control');
  const blue=await openCaptainTools(p.blue); await submitCaptainPick(blue,bluePartner); await has(blue,"Pick 2: White's turn.");
  const first=await f.read.memberships(); check(first.find(m=>m.user_id===f.players[2].id)?.team==='cardinal','first pick persisted to membership');
  await revisitCup(p.member);
  await verifyObserverRosters(p.member,f,{status:'open',cardinal:[blueCaptain,bluePartner],silver:[whiteCaptain]});
  await openCaptainTools(p.white); await named(white,'Refresh').click();
  await submitCaptainPick(white,whitePartner);
  await verifyObserverRosters(p.white,f,complete);
  await revisitCup(p.member);
  const board=await verifyObserverRosters(p.member,f,complete),members=await f.read.memberships();
  check(board.status==='complete' && board.entries.length===4 && board.version===3,'two separate captains completed one draft');
  check(board.entries.some(e=>e.id===f.players[2].id&&e.pick_no===1&&e.side==='cardinal')&&board.entries.some(e=>e.id===f.players[3].id&&e.pick_no===2&&e.side==='silver'),'member sees exact pick history');
  check(f.players.every((player,i)=>members.some(m=>m.user_id===player.id&&m.role==='player'&&m.status==='active'&&m.team===(i%2?'silver':'cardinal'))),'all four drafted memberships match; captaincy did not promote roles');
  await p.blue.setViewportSize(priorViewport);
  // Neither session reloads. One made a pick; the other was picked remotely.
  for(const [page,ownTeam] of [[p.white,'White'],[p.member,'Blue']]) {
    await page.bringToFront();const nav=page.locator('#memberNav');await named(nav,'More').click();
    await wait('Players directory agrees with all four persisted sides',async()=>{
      const directory=await page.locator('#playersList .player-directory-identity').evaluateAll(nodes=>nodes.map(n=>[
        n.querySelector('strong')?.textContent,n.querySelector('small')?.textContent?.split(' · ')[0]]));
      return f.players.every((golfer,i)=>directory.some(([name,side])=>name===golfer.name && side===(i%2?'White':'Blue')));
    });
    await named(nav,'Home').click();await wait('Home shows the signed-in player’s newly drafted side',async()=>(await page.locator('#homeTeam').textContent())===ownTeam);
  }
}
async function score(f,p){
  const organizer=await admin(p.organizer,'pairs'); await named(organizer,'New match').click();
  const plan=organizer.locator('[data-pair-plan]');
  await plan.locator('[name=matchName]').fill('Friday pair scorecard');
  for(const [field,i] of [['blue1',0],['blue2',2],['white1',1],['white2',3]]) await plan.locator(`[name=${field}]`).selectOption(f.players[i].id);
  await plan.locator('[name=course]').selectOption(f.course.id);await plan.locator('[name=tee]').selectOption(f.tee.id);
  await plan.locator('[name=tieRule]').selectOption('split');await plan.locator('[name=teeConfirmed]').check();await named(plan,'Save match').click();
  await has(organizer.locator('[data-pair-status]'),'Match saved.');
  const pageFor=[p.blue,p.white,p.member,p.partner],cards=[];
  for(const page of pageFor){const root=await member(page,'pairs');await named(root,'Refresh cards').click();await wait('player has the new scorecard',()=>root.locator('[data-pair-card]').isVisible());cards.push(root);}
  const [setup]=await read(p.member,'pairs',f.tournament.id);
  check(setup.blue_handicap===3&&setup.white_handicap===7&&setup.holes.every((h,i)=>h.white_strokes===(i<4?1:0)&&h.blue_strokes===0),'rated tee snapshot and 35/15 net allocation');
  const expected=[];
  for(const hole of [1,2,3,4,5,6,7,10,11,12,13,14,15,16,17,18]){
    for(const [who,side,gross] of [[hole%2?0:2,'cardinal',hole===4?3:4],[hole%2?3:1,'silver',4]]){
      const page=pageFor[who],root=cards[who]; await page.bringToFront();
      const [reply]=await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname==='/rest/v1/rpc/get_pair_scramble_cards' && r.request().method()==='POST'),named(root,'Refresh cards').click()]);
      check(reply.ok(),'partner card refresh');await reply.finished();await has(root.locator('[data-pair-status]'),'Cards refreshed.');
      await named(root,hole<10?'Front 9':'Back 9').click();const entry=root.locator(`[data-pair-entry="${side}"]`);
      await has(entry,`Hole ${hole} ·`);await entry.locator('[name=gross]').fill(String(gross));
      await named(entry,'Save team gross').click();await has(root.locator('[data-pair-status]'),'Gross saved.');
      expected.push([hole,side,gross,f.players[who].id]);
    }
  }
  const [saved]=await read(p.blue,'pairs',f.tournament.id);
  check(same(saved.nines.map(n=>[n.played,n.lead,n.blue_points,n.white_points]),[[7,-3,0,1],[9,0,0.5,0.5]]),'White wins front 3 & 2 on net; back halved');
  const rows=saved.holes.flatMap(h=>[h.blue_score,h.white_score].filter(Boolean).map(s=>[s.hole,s.side,s.gross,s.submitted_by]));
  check(same(rows,expected),'32 exact shared scores and submitting partners, with no manufactured final holes');
  check(!(await f.read.matches()).length && !(await f.read.playerRounds()).length,'no ordinary matches or personal rounds were created');
  return saved.nines.map(n=>n.id);
}
async function openForm(root,task){const form=root.locator(`form[data-skills="${task}"]`);const detail=form.locator('..');if(!await detail.evaluate(e=>e.open)) await detail.locator(':scope > summary').click();return form;}
async function contests(f,p){
  const box=await admin(p.organizer,'skills');
  const winners={long_drive:[0,1,2],cradle:[3,2,1]},sources=[];
  for(const [kind,title,points] of [['long_drive','Long Drive',[1,0.5,0.5]],['cradle','The Cradle',[1.5,1,0.5]]]){
    await p.organizer.bringToFront();await box.locator('[name=contest_kind]').selectOption(kind);await named(box,`Start ${title}`).click();
    const entrants=winners[kind];
    for(const [place,i] of entrants.entries()){
      const form=await openForm(box,'entry');await form.locator('[name=stage]').selectOption('qualifying');await form.locator('[name=entrant]').selectOption(f.players[i].id);
      if(kind==='long_drive') await form.locator('[name=drive_attempts]').fill(`X, ${249-place}, ${250-place}`);
      else await form.locator('[name=qualifying_strokes]').fill(String(place<2?21:23));
      await named(form,'Save entry').click();await has(box.locator('[role=status]'),'Entry saved.');
    }
    const decider=await openForm(box,'entry');await decider.locator('[name=stage]').selectOption(kind==='cradle'?'tiebreak':'final');await decider.locator('[name=entrant]').selectOption(f.players[entrants[0]].id);
    if(kind==='long_drive') await decider.locator('[name=drive_attempts]').fill('271, X, 265');
    await decider.locator('[name=result_note]').fill(kind==='cradle'?'Won the chip-off':'Won the final');await named(decider,'Save entry').click();await has(box.locator('[role=status]'),'Entry saved.');
    const pointsBefore=await read(p.member,'points',f.tournament.id);
    check(same([pointsBefore.blue,pointsBefore.white,pointsBefore.pending_count],kind==='long_drive'?[0.5,1.5,1]:[2,2,1]),'provisional qualifying and knockout scores award nothing');
    const form=await openForm(box,'podium');await form.locator('[name=cup_choice]').selectOption('count');
    // The organizer opened Skills before the draft. The real workflow must not
    // require a manual refresh to make the just-drafted qualifiers selectable.
    await wait('drafted qualifying players are selectable for Cup places without refreshing',async()=>{
      const available=await form.locator('[name=place_1] option:enabled').evaluateAll(options=>options.map(o=>o.value));
      return entrants.every(i=>available.includes(f.players[i].id));
    });
    await form.locator('[name=point_preset]').selectOption(points.join('/'));
    for(const [place,i] of entrants.entries()) await form.locator(`[name=place_${place+1}]`).selectOption(f.players[i].id);
    await form.locator('[name=decision_note]').fill(kind==='cradle'?'Chip-off decided first place.':'Final round verified.');await named(form,'Confirm podium').click();await has(box.locator('[role=status]'),'Podium confirmed.');
    const viewer=await member(p.member,'skills');await named(viewer,'Refresh results').click();await viewer.locator('[name=contest_kind]').selectOption(kind);
    await has(viewer.locator('[data-skills=official]'),'Counts toward the Cup.');check(!(await viewer.locator('form').count()),'ordinary member can see, not change, official results');
    const sheet=await read(p.member,'skills',f.tournament.id),event=sheet.contests.find(e=>e.kind===kind);
    check(!sheet.editable&&event.state==='confirmed'&&same(event.podium.map(i=>[i.player_id,i.points]),entrants.map((id,i)=>[f.players[id].id,points[i]])),'exact three official awards and recipients');
    sources.push(...event.podium.map(row=>row.source_id));
  }
  return sources;
}
// Verify the rendered public cards, not just the archive table: second and
// third place earn points for a team but do not make that team the winner.
export async function verifyPublicSkillsAwards(page,results) {
  const cards=await page.locator('#legacyDetails .legacy-result-group').evaluateAll(groups=>groups.flatMap(group=>
    [...group.querySelectorAll('.legacy-results article')].map(row=>({
      group:group.querySelector('summary > span')?.textContent,label:row.querySelector('strong')?.textContent,
      outcome:row.querySelector(':scope > span:not(.legacy-result-points)')?.textContent,
      points:row.querySelector('.legacy-result-points')?.textContent,
    }))));
  const expected=results.filter(r=>r.source_type==='skills');
  check(expected.length>0,'a real confirmed podium is required');
  for(const award of expected) {
    // Past Trips normalizes middle-dot separators to hyphens; keep every word of the official place/name/side.
    const displayLabel=award.label.replace(/\s+[·–—]\s+/g,' - ');
    const matches=cards.filter(row=>row.group===award.event_group && (row.label===displayLabel || row.label===award.label));
    check(matches.length===1,'public archive includes each actual skills placing exactly once');
    const [row]=matches;
    check(row.outcome && !/\b(won|wins|winner)\b/i.test(row.outcome) && /award|earn|point/i.test(row.outcome)
      && row.points===`Blue ${award.cardinal_points} - White ${award.silver_points}`,'public podium row must credit its award, not declare a match winner');
  }
}
export async function playCompetitionWeekend(f,p){
  check(f.archiveLane,'mutation journey requires its own empty disposable stack');
  await saveDraftPickEmails(p.member,f.tournament.id,false);
  await saveDraftPickEmails(p.partner,f.tournament.id,true);
  await draft(f,p);
  await f.expandAndVerifyDraftEmails();
  console.log('Draft alerts verified: one pending player welcome and two private captain rosters. The other player opted out. Nothing was sent.');
  const nines=await score(f,p);const awards=await contests(f,p);
  const totals=await read(p.member,'points',f.tournament.id);check(same(totals,{blue:3,white:4,event_count:3,pending_count:0}),'confirmed total: Blue 3, White 4');
  await p.member.bringToFront();await named(p.member.locator('#memberNav'),'Home').click();
  await wait('member Home matches independent Cup calculation',async()=>same(await p.member.locator('#cupScorePreview strong').allTextContents(),['3','4']));
  await p.public.goto('/index.html');await has(p.public.locator('#tournamentMeta'),f.tournament.name);
  await wait('signed-out public scoreboard matches the same Cup',async()=>same(await p.public.locator('#cardinalTotal,#silverTotal').allTextContents(),['3','4']));
  const finish=await admin(p.organizer,'completion');await finish.locator('#completionTournament').selectOption(f.tournament.id);await named(finish,'Refresh competition status').click();
  await has(finish.locator('#completionReadiness'),'3 competition events are final');
  const phrase=finish.locator('#completionConfirmation'),submit=finish.locator('button[type=submit]');await phrase.fill('COMPLETE 2027 HEREFORD CUP');await submit.click();
  await has(finish.locator('#completionMessage'),'Tournament completed and Past Trips published.');
  const snapshot=await f.read.archive();check(snapshot.edition?.source_tournament_id===f.tournament.id&&snapshot.edition.published&&snapshot.edition.final_score==='Blue 3 - White 4'&&snapshot.edition.winner_name==='White','published edition matches the live and member scores');
  const rows=snapshot.results,ids=[...nines,...awards];
  check(rows.length===8 && ids.every(id=>rows.filter(r=>r.source_id===id).length===1),'exactly two nines and six places with original provenance');
  check(same(rows.map(r=>[r.cardinal_points,r.silver_points]),[[0,1],[0.5,0.5],[1,0],[0,0.5],[0.5,0],[0,1.5],[1,0],[0,0.5]]),'eight correct per-source allocations');
  await phrase.fill('COMPLETE 2027 HEREFORD CUP'); await submit.click();await has(finish.locator('#completionMessage'),'Completed tournament archive verified without changes.');
  check(same(await f.read.archive(),snapshot),'archive replay preserved every row, ID and timestamp');
  await p.public.goto('/past-trips.html');await p.public.locator('#legacy-tab-2027').click();const past=p.public.locator('#legacyDetails');
  for(const text of ['Blue 3 - White 4','Friday pair scorecard','White wins 3 & 2','Long Drive','The Cradle']) await has(past,text);
  await verifyPublicSkillsAwards(p.public,rows);
  check(!(await f.read.playerRounds()).length,'cup points did not create an individual round');
  console.log('Competition verified: two captain picks, four partners, 32 saved scores, two nines, six confirmed placings; public, member and eight archive rows agree at Blue 3 - White 4. Replay unchanged.');
}
