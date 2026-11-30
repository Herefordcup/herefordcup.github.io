import test from 'node:test';
import assert from 'node:assert/strict';
import {nextAssignedCard} from '../src/weekend-next-cards.js';
import {edition,golfer,roster,native,pair,group,at} from './fixtures/weekend-next.mjs';

test('at the first tee, an assigned card stays reachable after its start, even before anyone has posted hole one',()=>{
  const texas=native('texas',30,at('12')),pm=pair(31);
  const sheet={date:'2027-03-19',groups:[group('texas',texas.matches,at('12')),group('pairs',pm,at('18'))]};
  const input={sheet,matches:[texas],pairs:[pm]}, scope={edition,userId:golfer,people:new Map(roster.map(p=>[p.id,p]))};
  const next=when=>nextAssignedCard(input,scope,Date.parse(when));
  // 08:16 and 14:16 Pinehurst time. The preselected Texas tee alone is not a posted gross.
  assert.equal(next('2027-03-19T12:17:00Z').cardId,texas.matches.id,'a minute late must not send a golfer to the afternoon course');
  assert.equal(next('2027-03-19T18:17:00Z').cardId,pm.id,'the afternoon tee is now the most recent unstarted assignment');
  assert.equal(next('2027-03-20T01:00:00Z').cardId,pm.id,'Friday in North Carolina even when the ISO date is Saturday');
  assert.equal(next('2027-03-20T05:00:00Z'),null,'yesterday’s untouched schedule is not an active round');
  texas.matches.texas_scramble_squads.texas_scramble_hole_scores=[{count:1}];
  assert.equal(next('2027-03-19T18:17:00Z').cardId,texas.matches.id,'actual scoring takes precedence over the clock');
  pm.started_at='2027-03-19T18:17:00Z';
  assert.equal(next('2027-03-19T18:18:00Z').ambiguous,true,'two genuinely live cards need a choice, not a guess');
});
