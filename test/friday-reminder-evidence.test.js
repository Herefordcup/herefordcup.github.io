import test from 'node:test';
import assert from 'node:assert/strict';
import * as evidence from '../e2e/helpers/friday-readback.mjs';

// Unit checks for the release oracle. The Chrome/PGlite runner and the
// standalone signed-in journey exercise it against the real notification queue.
test('Friday release evidence requires one correctly timed queued reminder per future Texas card and no false notice',()=>{
  assert.equal(typeof evidence.checkFridayReminders,'function','verify the match outbox, not only the published scorecards');
  const matches=[{id:'early',starts_at:'2027-03-19T12:00:00Z',created_at:'2027-03-18T16:00:00Z'},
    {id:'late',starts_at:'2027-03-19T12:12:00Z',created_at:'2027-03-18T16:00:00Z'}];
  const queued=[{source_id:'late',notification_type:'reminder',status:'queued',scheduled_for:'2027-03-19T00:12:00Z'},
    {source_id:'early',notification_type:'reminder',status:'queued',scheduled_for:'2027-03-18T20:00:00-04:00'}];
  const check=(jobs,native=matches)=>evidence.checkFridayReminders(native,jobs);
  assert.doesNotThrow(()=>check(queued));
  for(const jobs of [[],queued.slice(1),[queued[0],queued[0]], [...queued,{...queued[0],notification_type:'schedule_change'}],
    [queued[0],{...queued[1],status:'cancelled'}],[queued[0],{...queued[1],source_id:'wrong-card'}],
    [queued[0],{...queued[1],scheduled_for:queued[0].scheduled_for}]]) {
    assert.throws(()=>check(jobs),/Friday evidence:/);
  }
  const historic=matches.map(m=>({...m,created_at:'2027-03-20T14:00:00Z'}));
  assert.doesNotThrow(()=>check([],historic),'do not manufacture reminders for past tee times');
  assert.throws(()=>check(queued,historic),/Friday evidence:/);
  assert.throws(()=>check([],matches.map(m=>({...m,created_at:null}))),/Friday evidence:/);
});

test('Pinehurst Friday has one day notice shared by all groups, never another per-match reminder',()=>{
  const cards=['08:00','08:12'].map((start,i)=>({id:`T${i}`,starts_at:`2027-03-19T${start}:00-04:00`,created_at:'2027-03-18T15:00:00Z'}));
  const daily={source_id:'pinehurst',source_type:'itinerary_day',notification_type:'reminder',status:'queued',scheduled_for:'2027-03-18T22:00:00Z'};
  const check=(jobs,native=cards)=>evidence.checkFridayReminders(native,jobs,'pinehurst');
  assert.doesNotThrow(()=>check([daily]));
  for(const jobs of [[],[daily,daily],[{...daily,source_id:'other'}],[{...daily,source_type:'match'}],
    [{...daily,status:'cancelled'}],[{...daily,notification_type:'schedule_change'}],[{...daily,scheduled_for:'2027-03-18T18:00:00Z'}]]) {
    assert.throws(()=>check(jobs),/Friday evidence:/);
  }
  const late=cards.map(c=>({...c,created_at:'2027-03-18T23:00:00Z'}));
  assert.doesNotThrow(()=>check([],late));
  assert.throws(()=>check([daily],late),/Friday evidence:/);
});
