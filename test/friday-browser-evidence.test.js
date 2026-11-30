import test from 'node:test';
import assert from 'node:assert/strict';

// The hosted journey must verify the time, the scoring provider and the actual
// partners independently. Equally long rosters or a nonempty card are not proof.
test('Friday browser evidence rejects a different native card, side, partner, tee or Eastern time',async()=>{
  const {checkFridayEvidence}=await import('../e2e/helpers/friday-readback.mjs').catch(()=>({}));
  assert.equal(typeof checkFridayEvidence,'function','the hosted Friday readback must reconcile three real cards');
  const people=['b','bp','w','wp'];
  const expected=[{kind:'texas',starts_at:'2027-03-19T12:00:00Z',blue:people.slice(0,2),white:[]},
    {kind:'texas',starts_at:'2027-03-19T12:12:00Z',blue:[],white:people.slice(2)},
    {kind:'pairs',starts_at:'2027-03-19T17:40:00Z',blue:people.slice(0,2),white:people.slice(2)}];
  const groups=expected.map((g,i)=>({...g,card_id:'card'+i,course_id:'course'+g.kind,tee_id:'tee'+g.kind,
    course_name:'Pinehurst No. '+(i===2?4:3),tee_name:'White'}));
  const matches=groups.slice(0,2).map(g=>({id:g.card_id,tournament_id:'cup',starts_at:g.starts_at,match_players:[...g.blue,...g.white].map(user_id=>({user_id,team:g.blue.length?'cardinal':'silver'}))}));
  const squads=groups.slice(0,2).map(g=>({match_id:g.card_id,side:g.blue.length?'cardinal':'silver',texas_scramble_sessions:{tournament_id:'cup',course_id:g.course_id,tee_id:g.tee_id,starts_at:g.starts_at},
    texas_scramble_squad_players:[...g.blue,...g.white].map(user_id=>({user_id}))}));
  const pair=groups[2],pairs=[{id:pair.card_id,tournament_id:'cup',course_id:pair.course_id,tee_id:pair.tee_id,roster:people.map((user_id,i)=>({user_id,side:i<2?'cardinal':'silver'})),nines:[{nine:1},{nine:2}]}];
  const good={readback:{tournament_id:'cup',sheet:{id:'sheet',date:'2027-03-19',groups}},matches,squads,pairs};
  assert.equal(checkFridayEvidence(good,'cup','2027-03-19',expected).length,3);
  for(const change of [s=>s.readback.tournament_id='other',s=>s.readback.sheet.groups[2].card_id='card0',s=>s.matches[0].starts_at='2027-03-19T09:00:00Z',
    s=>s.matches[0].match_players[0].team='silver',s=>s.squads[0].texas_scramble_sessions.tee_id='other',s=>s.squads[0].texas_scramble_squad_players[0].user_id='wrong',
    s=>s.pairs[0].roster[0].side='silver',s=>s.pairs[0].nines.pop()]) {
    const bad=structuredClone(good);change(bad);assert.throws(()=>checkFridayEvidence(bad,'cup','2027-03-19',expected),/Friday evidence:/);
  }
});
