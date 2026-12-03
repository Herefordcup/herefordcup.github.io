import test from 'node:test';
import assert from 'node:assert/strict';
import { readWeekendNext } from '../src/weekend-next.js';
import { readWeekendMatch } from '../src/weekend-next-cards.js';

import { uuid, edition, other, golfer, partner, rival, draft, at, native, pair, group } from './fixtures/weekend-next.mjs';
const scope = { edition, userId: golfer, member: true, organizer: false, globalOrganizer: false, hasItinerary: false };

function transport({ state = draft, editions = [], sheet = null, matches = [], pairs = [], role = { data: false } } = {}) {
  const calls = [];
  return { calls, rpc: async (name, args) => {
    calls.push(name); assert.deepEqual(args, { target_tournament_id: edition });
    if (name === 'get_captain_draft') return { data: state };
    if (name === 'is_tournament_admin') return role;
    assert.equal(name, 'get_friday_tee_sheet'); return { data: { tournament_id: edition, sheet } };
  }, from(table) {
    const filters = {}; let projection;
    const q = { select(f) { projection = f; return q; }, eq(k,v) { filters[k] = v; return q; },
      in(k,v) { filters[k] = v; return q; }, contains(k,v) { filters[k] = v; return q; }, limit(n) { filters.limit = n; return q; },
      then(resolve, reject) { calls.push({ table, projection, filters });
        const rows = { tournaments: editions, match_players: matches, pair_scramble_matches: pairs };
        assert.ok(Object.hasOwn(rows,table)); return Promise.resolve({ data: rows[table] }).then(resolve, reject); } };
    return q;
  } };
}

test('setup requires both exact edition authority and a verified current edition; a nonplaying organizer is never assigned play', async () => {
  const org = { ...scope, organizer: true, globalOrganizer: true, member: false, edition: null };
  const current = { id: edition, edition_year: 2027, status: 'setup' };
  for (const [editions, canStart, allowed] of [[[current],true,true], [[current],false,false], [[],true,false],
    [[current,{ ...current,id:other }],true,false], [[{...current,edition_year:2099}],true,false], [[{...current,status:'complete'}],true,false]]) {
    const client = transport({ state: { ...draft, can_start: canStart }, editions });
    const next = await readWeekendNext(client,org);
    assert.equal(next.label === 'Set up draft', allowed);
    if (allowed) assert.deepEqual([next.route,next.edition],['setup',edition]);
    assert.ok(!client.calls.some(c => c.table === 'match_players' || c === 'get_friday_tee_sheet'));
    const query = client.calls.find(c => c.table === 'tournaments');
    assert.equal(query.filters.edition_year,2027); assert.deepEqual(new Set(query.filters.status),new Set(['setup','open','live']));
  }
  assert.notEqual((await readWeekendNext(transport({state:{...draft,can_start:true}}),scope)).label,'Set up draft');
  assert.notEqual((await readWeekendNext(transport(),{...scope,organizer:true})).label,'Set up draft');
  await assert.rejects(readWeekendNext(transport({state:{...draft,tournament_id:other,can_start:true}}),{...scope,organizer:true}));
});

test('permission alone or a matching team does not make this member the on-turn captain', async () => {
  const open = { ...draft, status:'open', next_side:'cardinal', can_pick:true, entries:[{id:golfer,is_captain:true,side:'cardinal'}] };
  for (const change of [{can_pick:false}, {roster_conflict:true}, {next_side:null}]) {
    assert.equal((await readWeekendNext(transport({state:{...open,...change}}),scope)).label,'Follow the draft');
  }
  for (const change of [{entries:[{id:partner,is_captain:true,side:'cardinal'}]},
    {roster:[{id:golfer,team:'silver'}]}, {entries:[{id:golfer,side:'cardinal',is_captain:false}]}]) {
    const next=await readWeekendNext(transport({state:{...open,...change}}),scope);
    assert.deepEqual([next.route,next.label],['cup','View team rosters']);
  }
  assert.notEqual((await readWeekendNext(transport({state:{...open,writable:false}}),scope)).label,'Make your pick');
});

test('the honest fallback opens the actual itinerary only if published, otherwise the match center', async () => {
  const noDraft = await readWeekendNext(transport(),scope);
  assert.equal(noDraft.route,'cup'); assert.match(noDraft.detail,/draft has not started/i);
  const completed = await readWeekendNext(transport({state:{...draft,status:'complete'}}),{...scope,hasItinerary:true});
  assert.equal(completed.route,'itinerary'); assert.match(completed.detail,/tee sheet.*not.*posted/i);
});

const beforeTee = Date.parse('2027-03-19T11:00:00Z');
test('only a verified organizer gets the exact Friday builder after a finished draft with no sheet; assigned play comes first', async () => {
  const org={...scope,organizer:true};
  const state={...draft,status:'closed'}; const verified={data:true};
  for (const status of ['complete','closed']) {
    const client=transport({state:{...state,status},role:verified});
    const next=await readWeekendNext(client,org,beforeTee);
    assert.deepEqual([next.route,next.edition,next.label],['friday',edition,'Build Friday pairings']); assert.ok(client.calls.includes('is_tournament_admin'));
  }
  for (const options of [{state,role:{data:false}}, {state,role:{data:true,error:{message:'unverified'}}},
    {state,role:verified,sheet:{groups:[]}}, {state:{...state,writable:false},role:verified},
    {state:{...state,status:'open'},role:verified}, {state:draft,role:verified}]) {
    assert.notEqual((await readWeekendNext(transport(options),org,beforeTee)).route,'friday');
  }
  assert.notEqual((await readWeekendNext(transport({state,role:verified}),scope,beforeTee)).route,'friday');
  const due=native('texas',30,at('10')); const player=transport({state,role:verified,matches:[due]});
  assert.equal((await readWeekendNext(player,org,beforeTee)).cardId,due.matches.id); assert.ok(!player.calls.includes('is_tournament_admin'));
  const global=transport({state,role:verified,editions:[{id:edition,edition_year:2027,status:'open'}]});
  assert.equal((await readWeekendNext(global,{...org,member:false,edition:null,globalOrganizer:true},beforeTee)).route,'friday');
  assert.ok(!global.calls.some(c=>['match_players','pair_scramble_matches'].includes(c.table)));
});

test('a playing organizer gets the due manual Texas card even before its first score, not draft setup', async () => {
  const texas = native('texas', 30, '2027-03-19T13:00:00Z');
  const client = transport({ state: { ...draft, can_start: true }, matches: [texas] });
  const organizer = { ...scope, organizer: true };
  const due = await readWeekendNext(client, organizer, Date.parse('2027-03-19T13:01:00Z'));
  assert.deepEqual([due.label, due.cardId], ['Open scorecard', texas.matches.id]);
  assert.doesNotMatch(due.detail, /in play/i, 'a due tee time does not prove a posted hole');
  const early = await readWeekendNext(client, organizer, Date.parse('2027-03-15T13:01:00Z'));
  assert.deepEqual([early.label, early.watch], ['Set up draft', true]);
});

test('current play beats following a draft, but not a verified captain’s turn; future play does not hide draft day', async () => {
  const state = { ...draft, status: 'open', next_side: 'cardinal', entries: [{ id: partner, is_captain: true, side: 'cardinal' }] };
  const texas = native('texas', 30, at('12'));
  const client = transport({ state, matches: [texas] });
  const future = await readWeekendNext(client, scope, Date.parse('2027-03-15T12:00:00Z'));
  assert.deepEqual([future.label, future.watch], ['View team rosters', true]);
  texas.matches.texas_scramble_squads.texas_scramble_hole_scores = [{ count: 1 }];
  assert.equal((await readWeekendNext(client, scope, beforeTee)).cardId, texas.matches.id);
  state.entries[0].id = golfer; state.can_pick = true;
  assert.equal((await readWeekendNext(client, scope, beforeTee)).label, 'Make your pick');
  assert.ok(!client.calls.includes('get_pair_scramble_cards'));
});

test('one next published physical card, Eastern tee time and partners; completion moves on to the exact pair', async () => {
  const texas = native('texas', 30, at('12')), pairs = pair(31), another = pair(32);
  const sheet = { id:uuid(40), date:'2027-03-19', groups:[group('pairs',pairs,at('18')),group('texas',texas.matches,at('12'))] };
  another.started_at = at('10'); another.roster[0].user_id = uuid(800);
  const client = transport({state:{...draft,status:'complete'},sheet,matches:[texas],pairs:[another,pairs]});
  const next = await readWeekendNext(client,scope,beforeTee);
  assert.deepEqual([next.route,next.cardId],['match',texas.matches.id]);
  assert.match(next.detail,/Texas Scramble/i); assert.match(next.detail,/Pinehurst No\. 3/);
  assert.match(next.detail,/8:16 AM ET/); assert.match(next.detail,/Partner/); assert.doesNotMatch(next.detail,/Opponent|underway|in play/i);
  texas.matches.status='final';
  const later = await readWeekendNext(client,scope,beforeTee);
  assert.deepEqual([later.route,later.cardId],['pairs',pairs.id]);
  assert.match(later.detail,/2v2 Scramble/); assert.match(later.detail,/Pinehurst No\. 4/);
  assert.match(later.detail,/2:16 PM ET/); assert.match(later.detail,/Partner/); assert.doesNotMatch(later.detail,/Opponent|Golfer/);
  pairs.pair_scramble_nines.forEach(n => { n.settled=true; });
  assert.equal((await readWeekendNext(client,scope,beforeTee)).route,'cup');
  assert.ok(!client.calls.includes('get_pair_scramble_cards'));
  for (const q of client.calls.filter(c => typeof c==='object')) {
    assert.doesNotMatch(q.projection,/gross_score|stroke_indexes|hole_pars|hole_number|\(\*\)/,'no scoring rows for Home');
    if(q.table==='pair_scramble_matches') { assert.equal(q.filters.tournament_id,edition); assert.deepEqual(JSON.parse(q.filters.roster),[{user_id:golfer}]); }
    if(q.table==='match_players') { assert.equal(q.filters.user_id,golfer); assert.equal(q.filters['matches.tournament_id'],edition); }
  }
});

test('real underway play wins over setup or a preconfigured Texas tee without a draft or itinerary', async () => {
  const texas=native('texas',30,at('12')), older=native('ordinary',32,at('10')), foreign=native('ordinary',33,at('09'));
  older.matches.status=foreign.matches.status='live'; foreign.matches.tournament_id=other;
  const client=transport({state:{...draft,can_start:true}, matches:[texas,foreign,older]});
  const next=await readWeekendNext(client,{...scope,organizer:true},beforeTee);
  assert.deepEqual([next.route,next.cardId],['match',older.matches.id]);
  assert.match(next.detail,/6:16 AM ET/); assert.match(next.detail,/Partner/); assert.doesNotMatch(next.detail,/Opponent/);
  older.matches.status='final'; assert.equal((await readWeekendNext(client,{...scope,organizer:true},beforeTee)).route,'setup');
  texas.matches.texas_scramble_squads.texas_scramble_hole_scores=[{count:1}];
  assert.equal((await readWeekendNext(client,{...scope,organizer:true},beforeTee)).cardId,texas.matches.id);
  texas.matches.status='cancelled'; assert.equal((await readWeekendNext(client,scope,beforeTee)).route,'cup');
});

test('unassigned, wrong-side, settled and non-enterable cards do not masquerade as an assignment', async () => {
  const m=native('ordinary',30,at('12')), p=pair(31);
  const client=transport({state:{...draft,status:'closed'},matches:[m],pairs:[p],sheet:{id:uuid(65),groups:[group('pairs',p,at('18'))]}});
  m.user_id=rival; p.roster.find(r=>r.user_id===golfer).side='silver';
  assert.equal((await readWeekendNext(client,scope,beforeTee)).route,'cup');
  m.user_id=golfer; m.matches.match_segments[0].status='final';
  assert.equal((await readWeekendNext(client,scope,beforeTee)).route,'cup');
  const s=m.matches.match_segments[0]; s.status='scheduled'; s.format='foursomes';
  assert.equal((await readWeekendNext(client,scope,beforeTee)).route,'cup','individual input is disabled for this format');
  s.entry_mode='hole_outcomes'; assert.equal((await readWeekendNext(client,scope,beforeTee)).cardId,m.matches.id);
  s.match_segment_players=s.match_segment_players.filter(r=>r.user_id!==golfer);
  assert.equal((await readWeekendNext(client,scope,beforeTee)).route,'cup');
});

test('a later Cup-side change does not move a published Texas squad; pairs keep their native side rule', async () => {
  const state={...structuredClone(draft),status:'complete'}, m=native('texas',30,at('12')), p=pair(31);
  const client=transport({state,matches:[m],pairs:[p],sheet:{groups:[group('texas',m.matches,at('12')),group('pairs',p,at('18'))]}});
  const squad=m.matches.texas_scramble_squads; squad.texas_scramble_hole_scores=[{count:1}]; p.started_at=at('18');
  for (const team of ['silver',null]) {
    state.roster.find(r=>r.id===golfer).team=team;
    const next=await readWeekendNext(client,scope,beforeTee);
    assert.deepEqual([next.route,next.cardId,next.squadId],['match',m.matches.id,squad.id]);
    assert.equal(next.choices,undefined,'the paired card is no longer enterable');
  }
  const mate={...scope,userId:partner};
  assert.equal((await readWeekendNext(client,mate,beforeTee)).cardId,p.id,'the other authorized partner can continue the started pair');
  p.started_at=null;
  assert.notEqual((await readWeekendNext(client,mate,beforeTee)).cardId,p.id,'the native pair requires all four current sides to start play');
  state.roster=state.roster.filter(r=>r.id!==golfer);
  assert.equal((await readWeekendNext(client,scope,beforeTee)).cardId,undefined,'removed member cannot open even the saved Texas lineup');
});

test('Texas discovery and open bind the exact current match, squad, native roster and edition, never an old squad under the same match', async () => {
  for (const change of [ s=>{s.match_id=other;}, s=>{s.texas_scramble_sessions.tournament_id=other;},
    s=>{s.session_id=other;}, s=>{s.texas_scramble_squad_players.find(p=>p.user_id===golfer).squad_id=other;},
    s=>{s.texas_scramble_squad_players=s.texas_scramble_squad_players.filter(p=>p.user_id!==golfer);} ]) {
    const row=native('texas',30,at('12')); change(row.matches.texas_scramble_squads);
    assert.equal((await readWeekendNext(transport({matches:[row]}),scope,beforeTee)).cardId,undefined);
  }
  const row=native('texas',30,at('12')), target={edition,kind:'texas',cardId:row.matches.id,squadId:other};
  const query={select(){return this;},eq(){return this;},maybeSingle(){return {data:row};}};
  await assert.rejects(readWeekendMatch({from:()=>query},target,golfer),/scorecard changed/);
});

test('an already-started legacy pair has no invented tee time, and two equally plausible live cards never default to the first', async () => {
  const p=pair(31), m=native('ordinary',30,at('10')); p.started_at=at('10'); m.matches.status='live';
  const pairOnly=await readWeekendNext(transport({pairs:[p]}),scope,beforeTee);
  assert.equal(pairOnly.cardId,p.id); assert.match(pairOnly.detail,/tee time not posted/i); assert.doesNotMatch(pairOnly.detail,/6:16/);
  const both=await readWeekendNext(transport({pairs:[p],matches:[m]}),scope,beforeTee);
  assert.equal(both.cardId,undefined); assert.match(both.detail,/more than one/i);
  assert.deepEqual(both.choices?.map(c => [c.route,c.edition,c.cardId]), [['match',edition,m.matches.id],['pairs',edition,p.id]]);
});

test('equal tee times offer every tied assignment but not a later booking or somebody else’s squad', async () => {
  const [a,b,c,later,foreign] = [30,31,32,33,34].map(n => native('texas',n,at(n===33?'18':'12')));
  foreign.user_id = rival;
  const client = transport({ matches:[a,foreign,b,later,c] });
  for (const when of [beforeTee, Date.parse('2027-03-19T13:00:00Z')]) {
    const next = await readWeekendNext(client,scope,when);
    assert.deepEqual(next.choices?.map(c=>c.cardId),[a,b,c].map(row=>row.matches.id));
  }
});
