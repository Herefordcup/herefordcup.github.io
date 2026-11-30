import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import * as evidence from '../e2e/helpers/friday-card-journey.mjs';

// Release-oracle test: the signed-in journey supplies real rows from a player
// and the organizer's retained screen. The text alone cannot identify a hole.
test('the publishing tab must show both exact correction targets, not stale values or another valid native row',()=>{
  assert.equal(typeof evidence.matchesPlayedTexasRows,'function','compare the native scores and the visible organizer rows');
  const captain={id:'w',name:'Captain'},partner={id:'wp',name:'Partner'};
  const expected=[{hole:1,gross:4,actor:captain,driver:captain},{hole:2,gross:5,actor:partner,driver:partner}];
  const native={id:'squad',match_id:'card',texas_scramble_sessions:{tournament_id:'cup'},texas_scramble_hole_scores:expected.map(e=>({
    id:`score-${e.hole}`,squad_id:'squad',hole_number:e.hole,gross_score:e.gross,submitted_by:e.actor.id,tee_shot_player_id:e.driver.id}))};
  const visible=expected.map(e=>({id:`score-${e.hole}`,kind:'texas_scramble_hole',hole:`Hole ${e.hole}`,value:`Gross ${e.gross} · tee shot: ${e.driver.name}`}));
  const valid=(db,shown)=>evidence.matchesPlayedTexasRows('cup','card',expected,db,shown);
  assert.equal(valid(native,visible),true);
  assert.equal(valid(native,visible.slice(0,1)),false,'a selected match ID does not guarantee its second saved hole is visible');
  for(const change of [([db])=>db.match_id='other',([db])=>db.texas_scramble_sessions.tournament_id='other',
    ([db])=>db.texas_scramble_hole_scores[1].squad_id='wrong',([db])=>db.texas_scramble_hole_scores[1].submitted_by=captain.id,
    ([db])=>db.texas_scramble_hole_scores[1].tee_shot_player_id=captain.id,([db])=>db.texas_scramble_hole_scores[1].gross_score=4,
    ([db])=>db.texas_scramble_hole_scores[1].id='score-1',([,v])=>v[1].id='other-score',([,v])=>v[1].hole='Hole 1',
    ([,v])=>v[1].kind='individual',([,v])=>v[1].value=v[0].value]) {
    const pair=structuredClone([native,visible]);change(pair);assert.equal(valid(...pair),false);
  }
});

test('a different tab or a reloaded publisher cannot certify same-document scorecard freshness',async t=>{
  const browser=await chromium.launch({channel:'chrome'});t.after(()=>browser.close());
  const context=await browser.newContext({serviceWorkers:'block'}), publisher=await context.newPage(), fresh=await context.newPage();
  const doc=await publisher.evaluateHandle(()=>document), noRead={evaluate(){throw Error('wrong document reached the score reader');}};
  const validate=page=>evidence.verifyPublishingTabHoles(page,doc,noRead,'cup','card',[]);
  await assert.rejects(validate(fresh),/use the document that published the sheet/);
  await publisher.goto('data:text/html,<title>Replacement document</title>');
  await assert.rejects(validate(publisher),/use the document that published the sheet/);
  await doc.dispose();
});
