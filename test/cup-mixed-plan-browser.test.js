import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import { legacyField } from './fixtures/cup-legacy-setup.mjs';
import { openMixedPage } from './fixtures/cup-mixed-page.mjs';

let browser;
before(async()=>{browser=await chromium.launch({channel:'chrome',args:['--disable-background-networking']});});
after(async()=>{await browser?.close();});
const adminPath=f=>`admin.html?tool=matches&edition=${f.cup}`;
const pick=(page,id)=>page.locator(`[data-cup-match-id="${id}"]`);
const play=page=>page.locator('#memberNav').getByRole('button',{name:'Play',exact:true}).click();
const noSetup=page=>expect(page.locator('#scoreView .round-setup:visible,#scoreView #courseSelect:visible,#scoreView #teeSelect:visible,#scoreView #matchSelect:visible,#scoreView #handicapIndex:visible')).toHaveCount(0);
async function details(form,f,name){
  await form.locator('[name=matchName]').fill(name);await form.locator('[name=session]').fill('Saturday morning');
  await form.locator('[name=startsAt]').fill('2027-03-20T08:30');await form.locator('#matchCourse').selectOption(f.tee.course_id);
}
async function configure(nine,players,entry,format='fourball'){
  await nine.locator('[name=format]').selectOption(format);await nine.locator('[name=entryMode]').selectOption(entry);
  for(const [i,slot] of (await nine.locator('[data-player-select]').all()).entries())await slot.selectOption(players[i]?.user_id ?? '');
}
async function save(form){
  await form.getByRole('button',{name:'Save match plan'}).click();await expect(form.locator('#matchPlanMessage')).toHaveText('Match plan saved.');
  return form.locator('#matchPlanExisting').inputValue();
}
const plans=(f,scope)=>f.rows(`select m.id,m.cup_tee_id,s.id as segment,s.start_hole,s.end_hole,s.format,s.entry_mode,s.scoring_mode,
  s.handicap_allowance::int,s.point_value::int,m.course_id from public.matches m join public.match_segments s on s.match_id=m.id
  where m.tournament_id=$1 and m.name like $2 order by s.start_hole`,[f.cup,scope+'%']);

for (const grossFront of [true,false]) test(`new Cup Best Ball gross entry on the ${grossFront?'front':'back'} and hole winners on the other nine must be saved as separate playable plans`,async t=>{
  const f=await legacyField(t);await f.migrate(52,56);
  const writes=[], page=await openMixedPage(t,browser,f,f.admin,adminPath(f),writes),form=page.locator('#matchPlanForm');
  const cards=form.locator('.segment-card'),gross=cards.nth(grossFront?0:1),winner=cards.nth(grossFront?1:0);
  const submit=form.getByRole('button',{name:'Save match plan'}),title='Split example';
  await details(form,f,title);await configure(gross,f.players,'individual_scores');await configure(winner,f.players,'hole_outcomes');
  // Ordinary Save on the regressed version; even an implicit form submit must be harmless on the fixed version.
  if(await submit.isEnabled())await submit.click();else await form.evaluate(el=>el.requestSubmit());
  await expect(form.locator('#matchPlanMessage')).toContainText(/saved|separate/i);
  assert.deepEqual(await plans(f,title),[],'a submitted mixed draft must not persist either nine or silently create two cards');
  assert.deepEqual(writes,[]);await expect(submit).toBeDisabled();
  await expect(form.locator('#matchPlanState')).toContainText(/two separate.*nine|separate nine-hole/i);
  await expect(form.locator('#matchPlanState')).toContainText(/remove.*save.*new match plan/i);
  const expectedPlayers=f.players.map(p=>p.user_id);
  for (const card of await cards.all()) assert.deepEqual(await card.locator('[data-player-select]').evaluateAll(list=>list.map(x=>x.value)),expectedPlayers);
  // The hole-winner nine can also be Singles: different assignments do not make a tee bindable to half a match.
  await configure(winner,f.players.slice(0,2),'hole_outcomes','singles');await expect(submit).toBeDisabled();
  await form.evaluate(el=>el.requestSubmit());await expect(form.locator('#matchPlanMessage')).toContainText(/separate nine-hole/i);assert.deepEqual(writes,[]);

  await winner.locator('.remove-segment').click();await expect(submit).toBeEnabled();await form.locator('#matchTee').selectOption(f.tee.id);
  const individualId=await save(form);await form.locator('#matchPlanExisting').selectOption('');
  await details(form,f,title+' winners');await gross.locator('.remove-segment').click();await configure(cards.first(),f.players,'hole_outcomes');
  await expect(form.locator('#matchTee')).toBeHidden();const outcomeId=await save(form);assert.notEqual(outcomeId,individualId);
  const rows=await plans(f,title),ind=rows.find(r=>r.id===individualId),out=rows.find(r=>r.id===outcomeId);
  const indStart=grossFront?1:10,outStart=grossFront?10:1;
  assert.equal(rows.length,2);
  for(const [row,start,tee,method] of [[ind,indStart,f.tee.id,'individual_scores'],[out,outStart,null,'hole_outcomes']]) {
    assert.deepEqual([row.course_id,row.start_hole,row.end_hole,row.format,row.entry_mode,row.cup_tee_id,row.point_value,row.scoring_mode,row.handicap_allowance],
      [f.tee.course_id,start,start+8,'fourball',method,tee,1,'net',90]);
    assert.deepEqual((await f.rows('select user_id from public.match_segment_players where segment_id=$1 order by playing_order',[row.segment])).map(r=>r.user_id),expectedPlayers);
  }
  assert.deepEqual(writes.map(w=>w.name),['save_cup_side_match_plan','save_match_plan_with_entry_modes']);
  assert.deepEqual(await f.rows('select id from public.rounds where match_id=any($1::uuid[])',[[individualId,outcomeId]]),[]);

  const member=await openMixedPage(t,browser,f,f.whitePartner,'portal.html',writes);await play(member);
  await expect(member.locator('#cupMatchups [data-cup-match-id]')).toHaveCount(2);await noSetup(member);await expect(member.locator('[data-cup-card]')).toBeHidden();
  await pick(member,individualId).click();const side=member.locator('[data-cup-side-card]');await expect(side).toBeVisible();await noSetup(member);
  const strokes=side.locator('input');await expect(strokes).toHaveCount(2);await strokes.nth(0).fill('4');await strokes.nth(1).fill('5');
  await side.getByRole('button',{name:'Save hole',exact:true}).click();await expect(side.locator('[data-cup-progress]')).toContainText('1 of 9');
  await member.locator('[data-cup-back]').click();await pick(member,outcomeId).click();await noSetup(member);
  const hole=member.locator('#holeOutcomeRows .outcome-hole-row').first();await hole.getByLabel('Hole result').selectOption('halved');
  await hole.getByRole('button',{name:'Save hole'}).click();await expect(hole.getByRole('button',{name:'Locked'})).toBeDisabled();
  assert.deepEqual(await f.rows('select segment_id,hole_number,winner from public.match_hole_outcomes where segment_id=$1',[out.segment]),
    [{segment_id:out.segment,hole_number:outStart,winner:'halved'}]);
  assert.deepEqual(await f.rows(`select r.user_id,r.tee_id,h.hole_number,h.gross_score,h.submitted_by from public.rounds r join public.scores h on h.round_id=r.id
    where r.match_id=$1 order by h.gross_score`,[ind.id]),[f.white,f.whitePartner].map((id,i)=>({user_id:id,tee_id:f.tee.id,hole_number:indStart,gross_score:4+i,submitted_by:f.whitePartner})));
  assert.deepEqual(await f.rows('select id from public.rounds where match_id=$1',[out.id]),[]);

  // The actual Play writes above exercised both scorecards. Finish each using the
  // same participant RPCs and read back two independent final results and points.
  const postSide=(actor,side,hole,gross)=>f.as(actor,'select public.submit_cup_side_hole($1,$2,$3,$4,$5,$6)',[f.cup,ind.id,ind.segment,f.tee.id,hole,
    JSON.stringify(f.players.filter(p=>p.side===side).map(p=>({user_id:p.user_id,gross_score:gross})))]);
  for(let n=indStart;n<=indStart+8;++n){await postSide(f.blue,'cardinal',n,3);if(n!==indStart)await postSide(f.white,'silver',n,6);}
  for(let n=outStart+1;n<=outStart+5;++n)await f.saveOutcome(f.whitePartner,out.segment,n,'silver');
  assert.deepEqual(await f.rows('select m.id,s.id segment,m.status,s.status nine,sign(s.differential)::int winner from public.matches m join public.match_segments s on s.match_id=m.id where m.id=any($1::uuid[]) order by winner',[[ind.id,out.id]]),
    [{id:out.id,segment:out.segment,status:'final',nine:'final',winner:-1},{id:ind.id,segment:ind.segment,status:'final',nine:'final',winner:1}]);
  const [{points}]=await f.rows("select public.get_public_tournament_preview()->'totals' as points");assert.deepEqual([points.blue,points.white],[1,1]);
  assert.deepEqual(await f.rows('select id from public.rounds where match_id=$1',[out.id]),[]);
});

test('a shared-side Foursomes nine cannot strand Singles or Best Ball; two hole-winner nines and another edition keep the general planner',async t=>{
  const f=await legacyField(t);await f.migrate(52,56);
  await f.rows('update public.tournaments set edition_year=2027 where id=$1',[f.tournament]); // Same year, different slug.
  const writes=[],page=await openMixedPage(t,browser,f,f.admin,adminPath(f),writes),form=page.locator('#matchPlanForm');
  const cards=form.locator('.segment-card'),submit=form.getByRole('button',{name:'Save match plan'});
  await details(form,f,'Two outcome nines');
  for(const [slot,ordinaryFormat] of [[0,'singles'],[1,'fourball']]) {
    const ordinary=cards.nth(slot),shared=cards.nth(1-slot);
    await configure(ordinary,ordinaryFormat==='singles'?f.players.slice(0,2):f.players,'individual_scores',ordinaryFormat);
    await configure(shared,f.players,'individual_scores','foursomes');
    await expect(submit).toBeDisabled();await expect(form.locator('#matchPlanState')).toContainText(/separate nine-hole/i);
  }
  for(const card of await cards.all())await card.locator('[name=entryMode]').selectOption('hole_outcomes');
  await expect(submit).toBeEnabled();await expect(form.locator('#matchTee')).toBeHidden();const pure=await save(form);
  assert.deepEqual(await f.rows('select entry_mode from public.match_segments where match_id=$1',[pure]),[{entry_mode:'hole_outcomes'},{entry_mode:'hole_outcomes'}]);
  const another=await openMixedPage(t,browser,f,f.admin,`admin.html?tool=matches&edition=${f.tournament}`,writes),other=another.locator('#matchPlanForm');
  await details(other,f,'Other edition mixed');const controls=other.locator('.segment-card');
  await configure(controls.first(),f.players,'individual_scores');await configure(controls.last(),f.players,'hole_outcomes');
  await expect(other.locator('#matchTee')).toBeHidden();await expect(other.locator('#matchPlanState')).not.toContainText(/separate nine-hole/i);
  const mixed=await save(other);
  assert.deepEqual(await f.rows('select m.tournament_id,m.cup_tee_id,s.entry_mode from public.matches m join public.match_segments s on s.match_id=m.id where m.id=$1 order by s.start_hole',[mixed]),
    ['individual_scores','hole_outcomes'].map(entry_mode=>({tournament_id:f.tournament,cup_tee_id:null,entry_mode})));
  assert.deepEqual(writes.map(w=>w.name),['save_match_plan_with_entry_modes','save_match_plan_with_entry_modes']);
});

test('a saved mixed card keeps its native winners; an explicit organizer tee setup unlocks gross scores for the same ordinary golfer',async t=>{
  const f=await legacyField(t),ball={...f.nine,format:'fourball',handicap_allowance:90,players:f.players};
  const id=await f.plan([ball,{...ball,segment_number:2,start_hole:10,end_hole:18,entry_mode:'hole_outcomes'}],{name:'Existing mixed group'});
  await f.migrate(52,56);
  const native=()=>f.rows('select id,entry_mode,format,start_hole,end_hole,point_value,status from public.match_segments where match_id=$1 order by segment_number',[id]);
  const original=await native(),writes=[];
  const golfer=await openMixedPage(t,browser,f,f.whitePartner,'portal.html',writes);await play(golfer);
  await expect(golfer.locator('#cupMatchups [data-cup-match-id]')).toHaveCount(1);await expect(golfer.locator('[data-cup-card]')).toBeHidden();
  await pick(golfer,id).click();await noSetup(golfer);await expect(golfer.locator('#scorecard')).toBeHidden();
  await expect(golfer.locator('#saveMessage')).toContainText(/organizer.*individual scorecard/i);
  const winner=golfer.locator('#holeOutcomeRows .outcome-hole-row').first();await winner.getByLabel('Hole result').selectOption('silver');
  await winner.getByRole('button',{name:'Save hole'}).click();await expect(winner.getByRole('button',{name:'Locked'})).toBeDisabled();
  const outcomeRows=()=>f.rows('select * from public.match_hole_outcomes where segment_id=$1 order by hole_number',[original[1].id]);
  const posted=await outcomeRows(),beforeSetup=await native();assert.equal(posted.length,1);assert.equal(posted[0].winner,'silver');
  const admin=await openMixedPage(t,browser,f,f.admin,adminPath(f),writes),form=admin.locator('#matchPlanForm');
  await form.locator('#matchPlanExisting').selectOption(id);
  await expect(form.locator('#matchSetupTee')).toBeHidden();await expect(form.locator('#matchTee')).toBeHidden();
  await expect(form.locator('#matchPlanState')).not.toContainText(/two separate/i);
  await form.locator('[name=matchName]').fill('Renamed mixed group');assert.equal(await save(form),id);
  assert.deepEqual(await native(),beforeSetup);assert.deepEqual(await outcomeRows(),posted);
  const rounds=()=>f.rows('select * from public.rounds where match_id=$1 order by user_id',[id]);assert.deepEqual(await rounds(),[]);

  const panel=admin.locator('#legacyRoundSetup'),finish=panel.getByRole('button',{name:'Finish tee setup',exact:true});
  await expect(finish).toBeVisible();await expect(finish).toBeDisabled();await expect(panel.getByLabel('Tee for missing rounds')).toHaveValue('');
  for(const name of ['First Blue','First White','Cup Organizer','Second White'])await expect(panel.locator('[data-missing]')).toContainText(name);
  assert.deepEqual(writes.map(w=>w.name),['submit_match_hole_outcome','save_match_plan_with_entry_modes']);
  await panel.getByLabel('Tee for missing rounds').selectOption(f.tee.id);await finish.click();await expect(panel.locator('[role=status]')).toContainText(/ready/i);
  const opened=await rounds();assert.equal(opened.length,4);assert.deepEqual(opened.map(r=>r.user_id).sort(),f.players.map(p=>p.user_id).sort());
  assert.ok(opened.every(r=>r.course_id===f.tee.course_id && r.tee_id===f.tee.id && r.cup_handicap_index===null));
  assert.deepEqual(await f.rows('select cup_tee_id from public.matches where id=$1',[id]),[{cup_tee_id:null}]);
  assert.deepEqual(await f.rows('select id from public.scores where round_id=any($1::uuid[])',[opened.map(r=>r.id)]),[]);
  assert.deepEqual(await native(),beforeSetup);assert.deepEqual(await outcomeRows(),posted);

  await golfer.locator('[data-cup-back]').click();await pick(golfer,id).click();await noSetup(golfer);
  const own=golfer.getByLabel('Hole 1 gross score',{exact:true});await expect(own).toBeEditable();
  await expect(golfer.locator('#scorecard input')).toHaveCount(9);await expect(winner.getByLabel('Hole result')).toHaveValue('silver');
  await expect(winner.getByRole('button',{name:'Locked'})).toBeDisabled();await own.fill('5');await golfer.locator('#saveRound').click();
  await expect(own).toHaveAttribute('readonly','');const myRound=opened.find(r=>r.user_id===f.whitePartner);
  assert.deepEqual(await f.rows('select round_id,user_id,hole_number,gross_score,submitted_by from public.scores where round_id=any($1::uuid[])',[opened.map(r=>r.id)]),
    [{round_id:myRound.id,user_id:f.whitePartner,hole_number:1,gross_score:5,submitted_by:null}]);
  assert.deepEqual(await outcomeRows(),posted);
});
