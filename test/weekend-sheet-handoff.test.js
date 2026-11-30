import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createMixedEntryFixture} from '../scripts/e2e/mixed-entry-fixture.mjs';

// Contract shared by the draft UI, Friday editor, Home, and the two independent
// scoring providers. Never use a production roster or manufacture scored rounds.
test('a reviewed Friday sheet connects each drafted golfer to the exact time, partners and playable native card',async t=>{
  const f=await createMixedEntryFixture();t.after(()=>f.db.close());const {db,as,tournament,admin,blue,white,bluePartner,whitePartner}=f;
  const ids=[blue,white,bluePartner,whitePartner];
  await db.query("update public.tournaments set starts_on='2099-03-19',ends_on='2099-03-22' where id=$1",[tournament]);
  await db.query('update public.tournament_memberships set team=null where tournament_id=$1 and user_id=any($2)',[tournament,ids]);
  for(const [i,id] of ids.entries())await db.query('update public.profiles set display_name=$2,handicap_index=$3 where id=$1',[id,['Kim','Jo','Drew','Lee'][i],[4,0,9,13][i]]);
  const rpc=async(actor,expr,extra=[]) => (await as(actor,`select ${expr} as r`,[tournament,...extra]))[0].r;
  const start=await rpc(admin,"public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating')",[blue,white,[bluePartner,whitePartner]]);
  const turn=await rpc(blue,'public.pick_captain_draft($1,$2,$3)',[bluePartner,start.version]);
  const done=await rpc(white,'public.pick_captain_draft($1,$2,$3)',[whitePartner,turn.version]);assert.equal(done.status,'complete');
  const venues=(await db.query(`select c.id course_id,t.id tee_id,c.name from public.courses c join public.tees t on t.course_id=c.id where c.name in ('Pinehurst No. 3','Pinehurst No. 4') and t.name='White' and t.rating_category='M' order by c.name`)).rows;
  assert.equal(venues.length,2);
  const groups=[{kind:'texas',starts_at:'2099-03-20T12:00:00Z',blue:[blue,bluePartner],white:[]},
    {kind:'texas',starts_at:'2099-03-20T12:12:00Z',blue:[],white:[white,whitePartner]},
    {kind:'pairs',starts_at:'2099-03-20T17:40:00Z',blue:[blue,bluePartner],white:[white,whitePartner]}];
  const payload={date:'2099-03-20',texas:{course_id:venues[0].course_id,tee_id:venues[0].tee_id,required_tee_shots:4},
    pairs:{course_id:venues[1].course_id,tee_id:venues[1].tee_id,tie_rule:'split'},groups};
  const before=await db.query("select to_regprocedure('public.get_friday_tee_sheet(uuid)') is not null as available");
  assert.equal(before.rows[0].available,true,'Friday publication must expose the same member readback used by Home');
  const read=who=>rpc(who,'public.get_friday_tee_sheet($1)');assert.equal((await read(blue)).sheet,null);
  const key=randomUUID(), publish=()=>rpc(admin,'public.publish_friday_tee_sheet($1,$2,$3,$4)',[key,done.version,JSON.stringify(payload)]);
  const posted=await publish();assert.equal(posted.tournament_id,tournament);assert.equal(posted.sheet.id,key);assert.equal(posted.sheet.date,payload.date);
  const member=await read(bluePartner);assert.deepEqual(posted.sheet,member.sheet);assert.equal(member.sheet.groups.length,groups.length);
  const byTime=(a,b)=>Date.parse(a.starts_at)-Date.parse(b.starts_at), saved=[...member.sheet.groups].sort(byTime);
  assert.deepEqual(saved.map(g=>[g.kind,Date.parse(g.starts_at),g.blue,g.white]),groups.map(g=>[g.kind,Date.parse(g.starts_at),g.blue,g.white]));
  assert.equal(new Set(saved.map(g=>g.card_id)).size,groups.length);
  for(const group of saved.filter(g=>g.kind==='texas')){
    const matches=await as(blue,'select id,starts_at from public.matches where tournament_id=$1 and id=$2',[tournament,group.card_id]);
    assert.equal(matches.length,1);assert.equal(Date.parse(matches[0].starts_at),Date.parse(group.starts_at));
    const members=await as(blue,'select user_id from public.match_players where match_id=$1',[group.card_id]);
    assert.deepEqual(new Set(members.map(m=>m.user_id)),new Set([...group.blue,...group.white]));
    assert.equal(group.course_name,'Pinehurst No. 3');assert.equal(group.tee_name,'White');
  }
  const pairs=await rpc(white,'public.get_pair_scramble_cards($1)');assert.equal(pairs.length,1);assert.equal(pairs[0].id,saved[2].card_id);assert.equal(pairs[0].my_side,'silver');
  assert.deepEqual(new Set(pairs[0].roster.map(p=>p.user_id)),new Set(ids));assert.equal(saved[2].course_name,'Pinehurst No. 4');
  assert.deepEqual((await publish()).sheet,member.sheet,'duplicate delivery does not create another plan');
  assert.equal((await db.query('select count(*)::int as n from public.rounds where user_id=any($1)',[ids])).rows[0].n,0);
  const totals=await rpc(blue,'public.get_competition_totals($1)');assert.deepEqual([totals.blue,totals.white],[0,0]);
});
