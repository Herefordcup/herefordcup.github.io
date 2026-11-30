import test from 'node:test';
import assert from 'node:assert/strict';
import * as plan from '../src/friday-tee-sheet-model.js';
import { verifiedAttempt } from '../src/friday-tee-sheet-readback.js';

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const tournament = { id:uuid(10), status:'open', starts_on:'2027-03-18', ends_on:'2027-03-21' };
const players = ['Blue One','Blue Two','White One','White Two','Roster Only'].map((name,i) => ({
  id:uuid(i+1), name, team:i<2 ? 'cardinal' : 'silver', handicap:i-1,
}));
const draft = { tournament_id:tournament.id, status:'complete', writable:true, version:3, roster:players.map(({id,name,team})=>({id,name,team})),
  entries:players.slice(0,4).map((p,i)=>({id:p.id,name:p.name,side:p.team,is_captain:i%2===0,pick_no:i===1?1:i===3?2:null})) };

test('the draft defines the field, including a removed player and a player whose side changed', () => {
  const active = players.filter(p => p.name!=='Blue Two').map(p => p.name==='White One' ? {...p,team:'cardinal'} : p);
  const field = plan.draftField(tournament,draft,active);
  assert.deepEqual(field.people.map(p => p.id), draft.entries.map(p => p.id));
  assert.deepEqual(field.outside.map(p => p.name), ['Roster Only']);
  assert.match(field.issues.join('\n'), /Blue Two.*not active/);
  assert.match(field.issues.join('\n'), /White One.*White.*Blue/);
});

test('early closure lists unpicked people separately even after a manual assignment, without blocking confirmed players',()=>{
  const closed={...draft,status:'closed'};
  assert.deepEqual(plan.draftField(tournament,closed,players).issues,[]);
  const unpicked={id:players[4].id,name:'Unpicked from pool',side:null,is_captain:false,pick_no:null};
  const data={...closed,entries:[...closed.entries,unpicked]};
  const result=plan.draftField(tournament,data,players);
  assert.deepEqual(result.issues,[]);assert.deepEqual(result.people.map(p=>p.id),closed.entries.map(p=>p.id));
  assert.deepEqual(result.unpicked.map(p=>p.id),[unpicked.id]);assert.deepEqual(result.outside,[]);
  assert.match(plan.draftField(tournament,{...data,status:'complete'},players).issues.join('\n'),/no Cup side was recorded/);
  assert.match(plan.draftField(tournament,{...data,status:'open'},players).issues.join('\n'),/Finish the captain draft/);
  const duplicate={...closed,entries:[...closed.entries,closed.entries[0]]};
  assert.match(plan.draftField(tournament,duplicate,players).issues.join('\n'),/Blue One: missing or duplicate/);
});

const holes = Array.from({length:18},(_,i)=>({hole_number:i+1,stroke_index:i+1,par:4}));
const courses = [3,4].map(n=>({id:uuid(20+n),name:`Pinehurst No. ${n}`,active:true,available_from:null,unavailable_until:null,
  tees:[{id:uuid(30+n),name:'White',rating:71.2,slope:122,par:72,rating_category:'M',holes}]}));
const field = plan.draftField(tournament,draft,players);
function readyPlan() {
  const [a,b,c,d]=players.map(p=>p.id);
  return {date:'2027-03-19',texas:{course_id:uuid(23),tee_id:uuid(33),confirmed:true,required_tee_shots:'4'},
    pairs:{course_id:uuid(24),tee_id:uuid(34),confirmed:true,tie_rule:'split'}, groups:[
      {kind:'texas',time:'08:00',blue:[a,b],white:[]}, {kind:'texas',time:'08:10',blue:[],white:[c,d]},
      {kind:'pairs',time:'14:30',blue:[a,b],white:[c,d]}]};
}

test('review produces only the exact RPC sheet, with each organizer-entered ET time converted to an instant', () => {
  const edit=readyPlan(), {payload,issues}=plan.reviewSheet(edit,field,tournament,courses);
  assert.deepEqual(issues,[]);
  assert.deepEqual(payload,{date:'2027-03-19',texas:{course_id:uuid(23),tee_id:uuid(33),required_tee_shots:4},
    pairs:{course_id:uuid(24),tee_id:uuid(34),tie_rule:'split'},groups:edit.groups.map(({time,...g})=>({...g,
      starts_at:`2027-03-19T${{'08:00':'12:00','08:10':'12:10','14:30':'18:30'}[time]}:00.000Z`}))});
});

test('review names duplicate, missing, wrong-side golfers and conflicting tee times', () => {
  const edit=readyPlan(); edit.groups[0].blue=[players[0].id,players[0].id];
  edit.groups[2].blue[1]=players[2].id; edit.groups[1].time=edit.groups[0].time;
  const {payload,issues}=plan.reviewSheet(edit,field,tournament,courses);
  assert.equal(payload,null);
  for(const re of [/Blue One.*more than once/, /Blue Two.*not assigned/, /White One.*White.*Blue/, /08:00.*already/]) assert.match(issues.join('\n'),re);
});


test('a blank layout infers only an unambiguous in-trip Friday, never players, tees, rules or tee times', () => {
  const edit = plan.newLayout(tournament,field);
  assert.equal(edit.date,'2027-03-19');
  for (const range of [{starts_on:null},{ends_on:'2027-03-26'},{starts_on:'2027-03-20'}]) assert.equal(plan.newLayout({...tournament,...range},field).date,'');
  for (const k of ['texas','pairs']) {
    assert.equal(edit[k].tee_id,''); assert.equal(edit[k].course_id,''); assert.equal(edit[k].confirmed,false);
  }
  assert.equal(edit.texas.required_tee_shots,''); assert.equal(edit.pairs.tie_rule,'');
  assert.deepEqual(edit.groups.map(g=>[g.kind,g.blue.length,g.white.length]),[['texas',2,0],['texas',0,2],['pairs',2,2]]);
  assert.ok(edit.groups.every(g=>!g.time && ![...g.blue,...g.white].some(Boolean)));
});

test('review rejects a non-trip Friday, unconfirmed/unrated tees, impossible drive counts and an unchosen tie rule', () => {
  const c=structuredClone(courses); c[1].tees[0].holes[0].stroke_index=2;
  const e=readyPlan(); e.date='2027-03-26'; e.texas.confirmed=false; e.texas.required_tee_shots=''; e.pairs.tie_rule='';
  const problems=()=>plan.reviewSheet(e,field,tournament,c).issues.join('\n');
  for(const re of [/trip dates/,/confirm.*tee/i,/required drives/i,/rated.*tee/i,/tied nine/i]) assert.match(problems(),re);
  e.date='2027-03-20'; e.texas.required_tee_shots='9'; e.groups[0].blue.push(players[0].id,players[1].id);
  assert.match(problems(),/Friday/);assert.match(problems(),/18 holes/);
  e.texas.required_tee_shots='0'; assert.doesNotMatch(problems(),/required drives/i);
  c[0].tees[0].rating=null; assert.match(problems(),/Texas Scramble.*rated.*tee/i);
});

test('review enforces both trip bounds, exact available venues, both SI permutations and Eastern noon',()=>{
  const problems=(change,expected)=>{
    const e=readyPlan(),cs=structuredClone(courses),trip={...tournament};change(e,cs,trip);
    const r=plan.reviewSheet(e,field,trip,cs);assert.equal(r.payload,null);assert.match(r.issues.join('\n'),expected);
  };
  for(const key of ['starts_on','ends_on']) problems((e,c,t)=>{t[key]=null;},/trip start and end dates/i);
  for(const [i,kind] of ['texas','pairs'].entries()) {
    const venue=new RegExp(`Pinehurst No\\. ${i+3}`);
    problems((e,c)=>{e[kind].course_id=c[1-i].id;e[kind].tee_id=c[1-i].tees[0].id;},venue);
    problems((e,c)=>{c[i].active=false;},venue);
    problems((e,c)=>{c[i].available_from='2027-03-20';},venue);
    problems((e,c)=>{c[i].unavailable_until='2027-03-19';},venue);
    problems((e,c)=>{c[i].tees[0].holes[0].stroke_index=2;},/18 distinct stroke indexes/i);
    problems((e,c)=>{c[i].tees[0].rating_category='F';},/rated/i);
    problems((e,c)=>{e[kind].tee_id=c[1-i].tees[0].id;},/rated/i);
  }
  problems(e=>{e.groups[0].time='12:00';},/Texas.*before noon/i);
  problems(e=>{e.groups[2].time='11:59';},/2v2.*noon or later/i);
  problems(e=>{e.groups.push(...Array(62).fill(e.groups[0]));},/64 tee times/i);
  const e=readyPlan(),cs=structuredClone(courses);e.groups[2].time='12:00';e.groups[0].time='11:59';
  cs[0].available_from=e.date;cs[1].unavailable_until='2027-03-18';assert.deepEqual(plan.reviewSheet(e,field,tournament,cs).issues,[]);
});

test('047 confirmation checks request, version, native IDs, time, member slots and rules', () => {
  const {payload}=plan.reviewSheet(readyPlan(),field,tournament,courses);
  const savedGroup=(kind,time,id,blue,white)=>({kind,starts_at:`2027-03-19T${time}:00+00:00`,card_id:uuid(id),
    course_id:uuid(kind==='texas'?23:24),tee_id:uuid(kind==='texas'?33:34),course_name:`Pinehurst No. ${kind==='texas'?3:4}`,tee_name:'White',blue:blue.map(uuid),white:white.map(uuid)});
  const sheet={id:uuid(65),draft_version:3,date:'2027-03-19',texas:{course_id:uuid(23),tee_id:uuid(33),required_tee_shots:4},
    pairs:{course_id:uuid(24),tee_id:uuid(34),tie_rule:'split'},groups:[savedGroup('texas','12:00',50,[1,2],[]),savedGroup('texas','12:10',51,[],[3,4]),savedGroup('pairs','18:30',52,[1,2],[3,4])]};
  const read=s=>plan.readSheet({tournament_id:tournament.id,sheet:s},tournament.id);
  assert.ok(plan.matchesReview(read(sheet),payload));
  const attempt={requestId:uuid(65),version:3,payload};assert.equal(verifiedAttempt(read(sheet),attempt),true);
  for(const change of [s=>{s.groups[2].starts_at='2027-03-19T18:31:00Z';},s=>{s.groups[2].starts_at='2027-03-19T18:30:00.000001Z';},s=>{s.groups[2].white.reverse();},
    s=>{s.pairs.tee_id=s.groups[2].tee_id=uuid(99);},s=>{s.pairs.tie_rule='no_award';},s=>{s.draft_version=4;},s=>{s.id=uuid(77); }]) {
    const other=structuredClone(sheet);change(other);assert.equal(verifiedAttempt(read(other),attempt),false);
  }
  const ack=structuredClone(sheet);[ack.groups[0].card_id,ack.groups[1].card_id]=[ack.groups[1].card_id,ack.groups[0].card_id];
  assert.equal(verifiedAttempt(read(sheet),{...attempt,receipt:read(ack)}),false);
  for(const change of [s=>{delete s.texas.required_tee_shots;},s=>{delete s.draft_version;},s=>{s.groups[0].tee_id=uuid(99);},
    s=>{s.groups[2].white[0]=uuid(9);},s=>{[s.groups[2].blue,s.groups[2].white]=[s.groups[2].white,s.groups[2].blue];},s=>{s.groups.pop();}]) {
    const broken=structuredClone(sheet);change(broken);assert.throws(()=>read(broken));
  }
  assert.throws(()=>plan.readSheet({tournament_id:uuid(999),sheet},tournament.id));
  assert.throws(()=>read({...sheet,groups:[sheet.groups[0],sheet.groups[0]]}));
});
