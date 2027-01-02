import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createMixedEntryFixture } from '../../scripts/e2e/mixed-entry-fixture.mjs';

// One real publication. Do not seed matches or invent a second result source for the pairs.
export async function fridayField(t, options) {
  const f = await createMixedEntryFixture(options); t.after(() => f.db.close());
  const { db, tournament:cup, admin, as } = f;
  const rows = async (q, args=[]) => (await db.query(q,args)).rows;
  const rpc = async (user, expr, ...params) => (await as(user, `select public.${expr} as r`, [cup,...params]))[0].r;
  const preview = () => db.transaction(async tx => {
    await tx.exec('set local role anon');
    return (await tx.query('select public.get_public_tournament_preview() as p')).rows[0].p;
  });
  const status = value => rows('update tournaments set status=$2 where id=$1 returning status',[cup,value]);
  // Keep setup/open eligible for the public RPC even when the test runs after the trip.
  await db.query(`update tournaments set slug='hereford-cup-2027', edition_year=2027, status='setup',
    starts_on='2027-03-18', ends_on=greatest(date '2027-03-21', (now() at time zone 'America/New_York')::date) where id=$1`, [cup]);
  const more = () => Array.from({length:6}, () => randomUUID());
  const blue = [f.blue, f.bluePartner, ...more()], white = [f.white, f.whitePartner, ...more()];
  const names = new Map();
  for (const [i,id] of [...blue,...white].entries()) {
    if (!f.players.some(p=>p.user_id===id)) await db.query('insert into auth.users(id,email) values ($1,$2)', [id, `golfer${i}@local.test`]);
    await db.query(`insert into tournament_memberships(tournament_id,user_id,role,status) values($1,$2,'player','active')
      on conflict(tournament_id,user_id) do update set team=null,status='active',role='player'`, [cup,id]);
    const name = i===1 ? 'Casey MontgomeryWorthingtonExample' : `${i < 8 ? 'Pine' : 'Birch'} ${i+1}`;
    names.set(id, name);
    await db.query('update profiles set display_name=$2, handicap_index=0 where id=$1', [id,name]);
  }
  const pool = blue.slice(1).flatMap((id,i) => [id,white[i+1]]);
  let draft = await rpc(admin, "start_captain_draft($1,$2,$3,$4,'cardinal','alternating')", f.blue, f.white, pool);
  for (const [i,id] of pool.entries()) draft = await rpc(i%2 ? f.white : f.blue, 'pick_captain_draft($1,$2,$3)', id, draft.version);
  assert.equal(draft.status, 'complete');
  const venues = await rows(`select c.id as course_id, t.id as tee_id from courses c join tees t on t.course_id=c.id
    where c.name in ('Pinehurst No. 3','Pinehurst No. 4') and t.name='White' and t.rating_category='M' order by c.name`);
  assert.equal(venues.length,2);
  await db.query(`insert into tournament_events(tournament_id,title,event_type,course_id,starts_at,ends_at,is_competitive,notes) values
    ($1,'Pinehurst No. 3','golf',$2,'2027-03-19 08:00-04','2027-03-19 08:32-04',true,'Private note'),
    ($1,'Pinehurst No. 4','golf',$3,'2027-03-19 13:40-04','2027-03-19 14:20-04',true,'Private note')`, [cup,venues[0].course_id,venues[1].course_id]);
  const date = '2027-03-19';
  const slot = (kind,time,blue,white) => ({kind,starts_at:`${date}T${time}:00-04:00`,blue,white});
  const groups = [slot('texas','08:00',blue.slice(0,4),[]), slot('texas','08:10',[],white.slice(0,4)),
    slot('texas','08:21',blue.slice(4),[]), slot('texas','08:32',[],white.slice(4)),
    ...['13:40','13:53','14:06','14:20'].map((time,i) => slot('pairs',time,blue.slice(i*2,i*2+2).reverse(),white.slice(i*2,i*2+2).reverse()))];
  const payload = {date, texas:{...venues[0],required_tee_shots:4}, pairs:{...venues[1],tie_rule:'split'}, groups};
  const publish = async () => {
    const published = await rpc(admin,'publish_friday_tee_sheet($1,$2,$3,$4)', randomUUID(),draft.version,JSON.stringify(payload));
    assert.deepEqual(await rpc(f.whitePartner, 'get_friday_tee_sheet($1)'),published);
    return published.sheet.groups;
  };
  const post = async (group, first, last, blueGross, whiteGross) => {
    for (let h=first; h<=last; h++) {
      for (const [actor,side,score] of [[group.blue[0],'cardinal',blueGross],[group.white[0],'silver',whiteGross]]) {
        await rpc(actor,'submit_pair_scramble_gross($1,$2,1,$3,$4,$5)',group.card_id,side,h,score);
      }
    }
  };
  const ordinary = async () => {
    const [{id}] = await as(admin,'select public.save_match_plan_with_entry_modes($1,$2) id', [
      JSON.stringify({name:'Saturday Singles',tournament_id:cup,course_id:f.tee.course_id,session:'Morning',starts_at:'2027-03-20T14:12Z'}),
      JSON.stringify([{segment_number:1,start_hole:1,end_hole:9,format:'singles',scoring_mode:'net',handicap_allowance:100,
        entry_mode:'hole_outcomes',point_value:1,players:f.players.slice(0,2)}]),
    ]);
    const [{id:segment}] = await rows('select id from match_segments where match_id=$1',[id]);
    for (let h=1; h<=5; h++) await f.saveOutcome(f.white,segment,h,'silver');
  };
  return {...f,cup,rows,rpc,preview,status,publish,names,groups,post,ordinary};
}
