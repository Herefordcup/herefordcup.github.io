import { isDeepStrictEqual as same } from 'node:util';

// Standings after a second, independent change. Every write is a real organizer or player click.
const fact = (ok, label) => { if (!ok) throw new Error(`Cup Play acceptance: ${label}.`); };
const button = (root,name) => root.getByRole('button',{name,exact:true});

export function verifyOutcomeAward(back,reporter,receiptIds,{outcomes,segments,audits}) {
  const s=segments[0], a=audits[0];
  fact(receiptIds.length===5 && new Set(receiptIds).size===5 && outcomes.length===5 && outcomes.every((r,i)=>
    r.id && r.id===receiptIds[i] && r.segment_id===back.segment && r.hole_number===10+i && r.winner==='silver' && r.submitted_by===reporter),
    'the five actual White hole-winner entries retain their IDs and reporter');
  fact(segments.length===1 && s.id===back.segment && s.match_id===back.match && s.start_hole===10 && s.end_hole===18 &&
    s.entry_mode==='hole_outcomes' && s.status==='final' && s.holes_played===5 && s.differential===-5 && s.point_value===1 &&
    audits.length===1 && a.id && a.match_id===back.match && a.segment_id===s.id && a.action==='finalized' && a.new_status==='final' &&
    a.changed_by===reporter && a.new_holes_played===5 && a.new_differential===-5, 'the second nine pays exactly one native point to White');
}

async function changeUnplayedTee(page,f,other,{actionReply,wait}) {
  const form=page.locator('#matchPlanForm'), pick=form.locator('#matchPlanExisting'), tee=form.locator('#matchTee');
  if(await pick.inputValue()!==other.match)await pick.selectOption(other.match);
  await wait('the organizer reopened the other scheduled match on its original tee',async()=>await tee.isEnabled() && await tee.inputValue()===f.tee.id);
  const alternatives=(await tee.locator('option:not([value=""]):enabled').evaluateAll(all=>all.map(o=>o.value))).filter(v=>v!==f.tee.id);
  fact(alternatives.length===1,'the organizer has one different eligible tee');
  const previous=await f.read.segments(other.match),lineup=await f.read.lineup(other.segment);
  await tee.selectOption(alternatives[0]);
  const reply=await actionReply(page,'save_cup_side_match_plan',()=>button(form,'Save match plan').click());
  fact(reply.ok() && await reply.json()===other.match,'tee-only change kept the original match');
  await wait('organizer read the changed tee back',async()=>await pick.inputValue()===other.match && await tee.inputValue()===alternatives[0] && (await form.locator('#matchPlanMessage').textContent())==='Match plan saved.');
  const saved=(await f.read.matches()).find(m=>m.id===other.match);
  fact(saved?.tournament_id===f.tournament.id && saved.status==='scheduled' && saved.course_id===f.course.id && saved.cup_tee_id===alternatives[0] &&
    same(await f.read.segments(other.match),previous) && same(await f.read.lineup(other.segment),lineup), 'the new tee, original nines and lineup were read independently');
}

async function planBackNine(page,f,{wait,actionReply}) {
  const form=page.locator('#matchPlanForm'),pick=form.locator('#matchPlanExisting'),name='Saturday hole winners';
  await pick.selectOption('');await form.locator('[name=matchName]').fill(name);await form.locator('[name=session]').fill('Saturday afternoon');
  await form.locator('[name=startsAt]').fill('2027-03-20T13:15');await form.locator('#matchCourse').selectOption(f.course.id);
  const nines=form.locator('#segmentRows .segment-card');await nines.first().locator('.remove-segment').click();
  fact(await nines.count()===1 && await nines.locator('[name=startHole]').inputValue()==='10','only the back nine remains');
  await nines.locator('[name=format]').selectOption('singles');await nines.locator('[name=entryMode]').selectOption('hole_outcomes');
  for(const [i,p] of f.players.slice(0,2).entries())await nines.locator('[data-player-select]').nth(i).selectOption(p.id);
  const reply=await actionReply(page,'save_match_plan_with_entry_modes',()=>button(form,'Save match plan').click());
  fact(reply.ok(),'organizer saved a separate outcome-only nine');const match=await reply.json();
  await wait('organizer opened the saved back-nine plan',async()=>await pick.inputValue()===match && (await form.locator('#matchPlanMessage').textContent())==='Match plan saved.');
  const matches=await f.read.matches(), row=matches.find(m=>m.id===match), segments=await f.read.segments(match), s=segments[0];
  fact(matches.length===3 && row?.name===name && row.tournament_id===f.tournament.id && row.course_id===f.course.id && row.cup_tee_id===null && row.status==='scheduled' &&
    segments.length===1 && s.match_id===match && s.start_hole===10 && s.end_hole===18 && s.entry_mode==='hole_outcomes' && s.format==='singles' && s.point_value===1 &&
    same((await f.read.lineup(s.id)).map(p=>p.user_id),f.players.slice(0,2).map(p=>p.id)),'independent readback found the two assigned golfers and the separate point-bearing nine');
  return {match,segment:s.id,name};
}

export async function playHeldStandings(f,p,group,other,original,ui) {
  const {wait,actionReply,verifyScorerViews,noPlayerSetup,checkPublic}=ui;
  fact(original.length===2 && original[0][0]===p.blue && original[1][0]===p.white,'retained the original two scorer pages');
  const readPhones=async outcome=>{
    for(const [page,doc] of original)await verifyScorerViews(page,doc,group.name,other.name,15_000,outcome);
  };
  await readPhones();
  await changeUnplayedTee(p.organizer,f,other,ui);
  await readPhones();
  // The new original-scorecard nine must appear without reloading either reporter's portal.
  const back=await planBackNine(p.organizer,f,ui), scheduled={...back,final:false};
  await readPhones(scheduled);await checkPublic(scheduled);
  const white=p.white,view=white.locator('#scoreView');await button(white.getByRole('navigation',{name:'Member portal'}),'Play').click();
  const choice=view.locator(`#cupMatchups [data-cup-match-id="${back.match}"]`);await wait('only the assigned back nine remains playable',async()=>await choice.isVisible() && await view.locator('#cupMatchups [data-cup-match-id]:visible').count()===1);
  await choice.click();await noPlayerSetup(view);
  const ids=[];
  for(let n=10;n<=14;n++){
    const selector=`select[data-card-draft="outcome:${back.segment}:${n}"]`;
    const row=view.locator('#holeOutcomeRows .outcome-hole-row').filter({has:white.locator(selector)});
    await row.locator(selector).selectOption('silver');
    const reply=await actionReply(white,'submit_match_hole_outcome',()=>button(row,'Save hole').click());
    fact(reply.ok() && same(reply.request().postDataJSON(),{target_segment_id:back.segment,target_hole_number:n,target_winner:'silver'}),'the outcome save reached the selected back-nine hole');
    const r=await reply.json(), h=r.outcome;
    fact(h?.id && h.segment_id===back.segment && h.hole_number===n && h.submitted_by===f.players[1].id && h.winner==='silver' &&
      r.finalized===(n===14) && r.match_finalized===(n===14),'only the decisive outcome finalizes this separate match');ids.push(h.id);
    if(n<14)await wait('the accepted hole winner is locked',()=>view.locator(`#holeOutcomeRows select[data-card-saved="outcome:${back.segment}:${n}"]`).isDisabled());
  }
  const read=async()=>({outcomes:await f.read.outcomes(back.segment),segments:await f.read.segments(back.match),audits:await f.read.audits(back.match)});
  const ledger=await read();verifyOutcomeAward(back,f.players[1].id,ids,ledger);
  const finished={...back,final:true};await readPhones(finished);await checkPublic(finished);
  fact(same(await read(),ledger),'viewing both finals changed no outcomes or awards');
}
