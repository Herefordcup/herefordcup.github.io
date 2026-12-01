import test from 'node:test';
import assert from 'node:assert/strict';
import { initialCupResults, nativeCupPoints, readCupResults } from '../src/cup-standings.js';

const nine = (id,start_hole) => ({ id,match_id:'group',start_hole,end_hole:start_hole+8,status:'final',format:'fourball',
  differential:start_hole===1 ? 2 : 0,holes_played:start_hole===1 ? 8 : 9,point_value:1 });
const match = { id:'group',tournament_id:'cup',name:'Morning group',starts_at:null,format:'fourball',course_id:'course',cup_tee_id:'tee',status:'final',match_segments:[nine('front',1),nine('back',10)] };
const known = new Map([[match.id,match]]);
const read = (rows,previous=known,receipts=new Map(),count=rows.length) => readCupResults({from(table){assert.equal(table,'matches');return {
  select(fields,opts){assert.doesNotMatch(fields,/\*|profiles|rounds|scores|match_players|roster/);assert.equal(opts.count,'exact');return this;},
  eq(k,v){assert.deepEqual([k,v],['tournament_id','cup']);return {data:rows,count};},
};}},'cup',previous,receipts);

test('standings accept only the complete exact match, tee and segment verdicts, including a real mathematical finish', async()=>{
  assert.equal((await read([match])).complete,true);
  const scheduled={...match,status:'scheduled',match_segments:match.match_segments.map(s=>({...s,status:'scheduled',differential:0,holes_played:0}))};
  for(const stale of [r=>r.splice(0),r=>r.push(r[0]),r=>r[0].tournament_id='other',r=>r[0].id='other',r=>r[0].cup_tee_id='other',
    r=>r[0].status='scheduled',r=>r[0].match_segments.pop(),r=>r[0].match_segments[0].match_id='other',r=>r[0].match_segments[1].id='front',
    r=>r[0].match_segments[0].status='live',r=>r[0].match_segments[1].start_hole=1,r=>r[0].match_segments[0].point_value=null,
    r=>r[0].match_segments[0].holes_played=2,r=>r[0].match_segments[0].id='replacement',r=>r[0].course_id='other']) {
    const received=structuredClone([match]);stale(received);
    // Independently exercise a previously verified final and a new explicit final receipt on a still-scheduled dashboard.
    for (const [prior,receipts] of [[known,new Map()],[new Map([[match.id,scheduled]]),known]]) {
      const checked=await read(received,prior,receipts);
      assert.equal(checked.complete,false);assert.ok(checked.unavailable.has(match.id));assert.equal(checked.rows.get(match.id),prior.get(match.id));
    }
  }
});

test('a narrow read preserves card metadata and nine order even if the embedded SQL rows arrive back-to-front', async()=>{
  const old=match.match_segments.map(s=>({...s,match_segment_players:[{user_id:'existing'}],status:'scheduled',holes_played:0,differential:0}));
  const other={id:'ordinary',match_id:'unrelated',status:'live'},card={...match,status:'scheduled'};
  const data={tournament:{id:'cup'},matches:[card],assignments:[{matches:{...card}}],segments:[...old,other],rounds:[{id:'personal'}]};
  const original=structuredClone(data),result=structuredClone(match);result.match_segments.reverse();
  const checked=await read([result],initialCupResults(data.matches,data.segments));assert.equal(checked.complete,true);
  const row=checked.rows.get(match.id);assert.equal(row.status,'final');
  assert.deepEqual(row.match_segments.map(s=>[s.id,s.differential,s.holes_played]),[['front',2,8],['back',0,9]]);
  assert.equal(row.match_segments[0].match_segment_players,old[0].match_segment_players);
  assert.deepEqual(data,original,'no standings read may install or change an assignment, segment binding, handicap or round');
  assert.equal(data.segments[0],old[0]);assert.ok(data.segments.includes(other));
});

test('an unplayed replacement can subsequently finish; a known final segment cannot revert even inside a live match',async()=>{
  const live={...match,status:'live',match_segments:[match.match_segments[0],{...nine('back',10),status:'scheduled',holes_played:0,differential:0}]};
  const prior=new Map([[match.id,live]]);
  const stale=structuredClone(live);Object.assign(stale.match_segments[0],{status:'live',differential:0,holes_played:0});
  assert.equal((await read([stale],prior)).complete,false);
  const scheduled={...stale,status:'scheduled'},replacement={...match,cup_tee_id:'new tee',match_segments:[nine('new front',1)]};
  const updated=await read([replacement],new Map([[match.id,scheduled]]));assert.equal(updated.complete,true);
  assert.deepEqual(updated.rows.get(match.id).match_segments.map(s=>s.id),['new front']);
});

test('only settled native points count: a Texas side award is not a head-to-head margin and a cancelled match awards nothing',async()=>{
  const texas={...match,id:'squad',format:'scramble',cup_tee_id:null,match_segments:[{...nine('team',1),match_id:'squad',format:'scramble',differential:-1,holes_played:9,point_value:4}]};
  const unfinished={...match,id:'waiting',status:'live',match_segments:[{...nine('partial',1),match_id:'waiting',status:'live'}]};
  const cancelled={...match,id:'off',status:'cancelled',match_segments:[{...nine('old',1),match_id:'off'}]};
  const practice={...match,id:'practice',match_segments:[]},prior=new Map([...known,[practice.id,practice]]);
  const result=await read([match,texas,unfinished,cancelled,practice],prior);assert.equal(result.complete,true);
  assert.deepEqual(nativeCupPoints(result.rows.values()),{cardinal:1.5,silver:4.5});
});

test('incomplete counts and a segment attributed to a different match do not poison a verified unrelated final',async()=>{
  const cap=await read([match],known,new Map(),2);assert.equal(cap.complete,false);assert.equal(cap.unavailable.size,0);
  const other={...match,id:'other',status:'scheduled',match_segments:[{...nine('back',10),match_id:'other',status:'scheduled',differential:0,holes_played:0}]};
  const conflict=await read([other,match]);assert.equal(conflict.complete,false,'a segment ID cannot move from its known parent to a new group');
  assert.deepEqual([...conflict.rows.keys()],['group']);assert.ok(!conflict.unavailable.has(match.id));
  const ambiguous=await read([other,match],new Map());assert.equal(ambiguous.complete,false);assert.equal(ambiguous.rows.size,0);
  const bad=await read([{...other,match_segments:[{...other.match_segments[0],id:'new',format:null}]},match]);
  assert.equal(bad.complete,false);assert.deepEqual([...bad.rows.keys()],['group']);
  const anonymous=await read([{tournament_id:'cup',match_segments:[null]},match],new Map());
  assert.equal(anonymous.complete,false);assert.equal(anonymous.rows.get('group').status,'final');
});
