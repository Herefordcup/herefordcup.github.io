import {expect} from '@playwright/test';
import {readFridayEvidence} from './friday-readback.mjs';

// Called after the golfer follows Home's single action. These helpers never
// select a match, course or tee: doing so would hide a broken Home handoff.
const requireFact=(value,what)=>expect(Boolean(value),what).toBe(true);
const wait=(message,fn)=>expect.poll(fn,{message,timeout:15_000}).toBe(true);

export async function saveFridayTexasHole(page,cardId,hole,gross,driverId) {
  const row=page.locator('#teamScorecardRows .team-hole-row').nth(hole-1);
  requireFact(await row.isVisible() && await page.locator('#matchSelect').inputValue()===cardId && await row.locator('.hole-id').textContent()===String(hole),
    'the assigned golfer is entering this hole on this native Texas card');
  await row.getByRole('spinbutton').fill(String(gross));
  await row.getByRole('combobox').selectOption(driverId);
  await row.getByRole('button',{name:'Save hole',exact:true}).click();
  await wait('the submitted shared gross and drive are locked',async()=>{
    const lock=row.getByRole('button',{name:'Locked',exact:true});
    return await lock.count()===1 && await lock.isDisabled() && await row.locator('input').inputValue()===String(gross) && await row.locator('select').inputValue()===driverId;
  });
}

export function matchesPlayedTexasRows(edition,cardId,expected,native,visible) {
  const scores=native?.texas_scramble_hole_scores;
  if (!native?.id || native.match_id!==cardId || native.texas_scramble_sessions?.tournament_id!==edition || !expected.length
    || !Array.isArray(scores) || scores.length!==expected.length || visible.length!==expected.length || new Set(scores.map(s=>s.id)).size!==scores.length) return false;
  return expected.every(({hole,gross,actor,driver})=>{
    const score=scores.find(s=>s.hole_number===hole), ui=visible.find(row=>row.hole===`Hole ${hole}`);
    return Boolean(score?.id && score.squad_id===native.id && score.gross_score===gross && score.submitted_by===actor.id && score.tee_shot_player_id===driver.id
      && ui?.id===score.id && ui.kind==='texas_scramble_hole' && ui.value===`Gross ${gross} · tee shot: ${driver.name}`);
  });
}

export async function verifyPublishingTabHoles(page,publishingDocument,reader,edition,cardId,expected) {
  const sameDocument=()=>page.evaluate(doc=>doc===document,publishingDocument).catch(()=>false);
  requireFact(await sameDocument(),'use the document that published the sheet, not a fresh scorecard bookmark');
  const native=await reader.evaluate(async ({edition,cardId})=>{
    const {getSupabase}=await import('/src/supabase.js?v=weekend-flow-1');
    const {data,error}=await (await getSupabase()).from('texas_scramble_squads')
      .select('id,match_id,texas_scramble_sessions!inner(tournament_id),texas_scramble_hole_scores(id,squad_id,hole_number,gross_score,tee_shot_player_id,submitted_by)')
      .eq('match_id',cardId).eq('texas_scramble_sessions.tournament_id',edition).maybeSingle();
    if (error || !data) throw new Error('Assigned player could not read the native shared card.');
    return data;
  },{edition,cardId});
  await wait('publishing tab shows all saved holes, values, drivers and exact native correction IDs',async()=>{
    if (!await page.locator('#resultMatch').isVisible() || await page.locator('#resultMatch').inputValue()!==cardId) return false;
    const rows=await page.locator('#selectedScorecard .scorecard-hole:visible').evaluateAll(nodes=>nodes.map(node=>{
      const edit=node.querySelector('button[data-edit-hole]:not(:disabled)');
      return {id:edit?.dataset.entryId,kind:edit?.dataset.editHole,hole:node.querySelector('strong')?.textContent,value:node.querySelector('span')?.textContent};
    }));
    return matchesPlayedTexasRows(edition,cardId,expected,native,rows);
  });
  requireFact(await sameDocument(),'the publisher was not reloaded while checking its scored holes');
}

export async function playAssignedTexas(page,f,group,actor,{finish=false}={}) {
  await wait('Home opened this golfer’s exact Texas match, course and tee',async()=>
    await page.locator('#teamScorecard').isVisible() && await page.locator('#matchSelect').inputValue()===group.card_id &&
    await page.locator('#courseSelect').inputValue()===group.course_id && await page.locator('#teeSelect').inputValue()===group.tee_id);
  requireFact(!await page.locator('#saveRound').isVisible(),'personal score entry stays out of the team card');
  const ids=[...group.blue,...group.white], rows=page.locator('#teamScorecardRows .team-hole-row');
  requireFact(ids.length===2 && ids.includes(actor.id) && await rows.count()===18,'eighteen holes on the assigned two-person squad');
  const eligible=await rows.first().locator('select option').evaluateAll(nodes=>nodes.map(n=>n.value).filter(Boolean));
  requireFact(eligible.length===ids.length && ids.every(id=>eligible.includes(id)),'eligible tee shots come from this squad');
  const length=finish?18:1;
  for(let i=0;i<length;i++) await saveFridayTexasHole(page,group.card_id,i+1,4,ids[i%ids.length]);
  const {squads}=await readFridayEvidence(page,f.tournament.id),saved=squads.find(s=>s.match_id===group.card_id);
  requireFact(saved && saved.texas_scramble_hole_scores.length===length && Array.from({length},(_,i)=>i).every(i=>
    saved.texas_scramble_hole_scores.some(h=>h.hole_number===i+1 && h.gross_score===4 && h.tee_shot_player_id===ids[i%ids.length] && h.submitted_by===actor.id)),
    'the native Texas ledger matches this golfer, partners, every gross and every selected drive');
  if(finish)requireFact(saved.status==='final','the completed Texas card really settled');
}

export async function playAssignedBackNine(page,f,group,actor) {
  const card=page.locator(`[data-pair-card="${group.card_id}"]`);
  const color=group.blue.includes(actor.id)?'cardinal':group.white.includes(actor.id)?'silver':null;
  requireFact(color,'this golfer has a scoring side');
  await wait('Home opened the assigned native pair card, not the personal card picker',()=>card.isVisible());
  await card.getByRole('button',{name:'Back 9',exact:true}).click();
  const entry=card.locator(`[data-pair-entry="${color}"]`);
  await wait('the signed-in partner can score hole ten',async()=>(await entry.textContent())?.includes('Hole 10')===true);
  await entry.locator('[name=gross]').fill('5');await entry.getByRole('button',{name:'Save team gross'}).click();
  await wait('pair score receipt',async()=>(await page.locator('[data-competition-slot="pairs"] [data-pair-status]').textContent())?.includes('Gross saved.')===true);
  const {pairs}=await readFridayEvidence(page,f.tournament.id),match=pairs.find(m=>m.id===group.card_id),hole=match.holes.find(h=>h.hole===10);
  const saved=color==='cardinal'?hole.blue_score:hole.white_score;
  requireFact(match.my_side===color && saved?.gross===5 && saved.submitted_by===actor.id,'pair gross belongs to the expected card, side, nine and golfer');
  requireFact(!match.holes.filter(h=>h.hole<=9).some(h=>h.blue_score||h.white_score),'no score appeared on the front nine');
}
