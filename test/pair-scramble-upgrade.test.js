import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';

// Start at the released 042 baseline with a genuinely scored *neighboring* Texas card.
// This also verifies archive-compatible transactions without weakening legacy extension constraints.
test('populated 042 upgrade/replay keeps real neighboring Texas points separate and holds the exact archive lock for every paired mutation', async t=>{
  const f=await createMixedEntryFixture({throughMigration:42}); t.after(()=>f.db.close());
  const p={tournament_id:f.tournament,name:'Neighboring Texas',session_label:'Morning',starts_at:'2099-03-20T13:00Z',
    start_hole:1,end_hole:2,required_tee_shots:1,course_id:f.tee.course_id,tee_id:f.tee.id};
  const [{id:session}]=await f.as(f.admin,'select public.save_texas_scramble_plan($1,$2) as id',[JSON.stringify(p),
    JSON.stringify([{label:'Blue squad',side:'cardinal',squad_number:1,player_ids:[f.blue,f.bluePartner]}])]);
  const [{id:squad}]=await f.as(f.blue,'select id from public.texas_scramble_squads where session_id=$1',[session]);
  await f.as(f.blue,'select public.submit_texas_scramble_hole($1,1,3,$2)',[squad,f.blue]);
  await f.as(f.bluePartner,'select public.submit_texas_scramble_hole($1,2,3,$2)',[squad,f.bluePartner]);
  const neighbor=async()=> (await f.db.query(`select to_jsonb(q) as squad,to_jsonb(m) as match,to_jsonb(s) as segment,
    (select jsonb_agg(to_jsonb(h) order by hole_number) from public.texas_scramble_hole_scores h where h.squad_id=q.id) as holes,
    (select count(*)::int from public.matches where tournament_id=$2) as matches,(select count(*)::int from public.rounds) as individual_rounds
    from public.texas_scramble_squads q join public.matches m on m.id=q.match_id join public.match_segments s on s.id=q.segment_id where q.id=$1`,[squad,f.tournament])).rows[0];
  const original=await neighbor(); assert.equal(original.squad.points,2); assert.equal(original.matches,1); assert.equal(original.individual_rounds,0);
  const migration=await readFile(new URL('../supabase/migrations/044_pair_scramble.sql',import.meta.url),'utf8');
  await f.db.exec(migration);
  assert.deepEqual(await neighbor(),original);
  assert.deepEqual(await f.as(f.blue,'select * from public.pair_scramble_cup_events'),[]);
  const match=randomUUID();
  const locked=(actor,sql,args)=>f.db.transaction(async tx=>{
    await tx.exec('set local role authenticated');
    await tx.query("select set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','authenticated',true)",[actor]);
    const reply=await tx.query(sql,args);
    const [{held}]=(await tx.query(`select exists(select 1 from pg_locks where pid=pg_backend_pid() and locktype='advisory' and granted
      and mode='ExclusiveLock' and objsubid=1 and ((classid::bigint << 32) | objid::bigint)=hashtextextended($1,0)) as held`,[f.tournament])).rows;
    assert.equal(held,true,'use the same 64-bit transaction lock as tournament archive'); return reply.rows[0];
  });
  await locked(f.admin,`select public.save_pair_scramble_match($1,$2,0,'Head to head',$3,$4,$5,$6,'split',true)`,
    [f.tournament,match,f.tee.course_id,f.tee.id,[f.blue,f.bluePartner],[f.white,f.whitePartner]]);
  let first;
  for(let h=1;h<=5;h++) {
    const s=await locked(f.blue,"select * from public.submit_pair_scramble_gross($1,$2,1,'cardinal',$3,3)",[f.tournament,match,h]);
    first??=s;
    await locked(f.white,"select * from public.submit_pair_scramble_gross($1,$2,1,'silver',$3,5)",[f.tournament,match,h]);
  }
  await locked(f.admin,`select * from public.correct_pair_scramble_gross($1,$2,'cardinal',1,$3,1,2,'Confirmed shared gross')`,[f.tournament,match,first.id]);
  const ownState=async()=>({cards:await f.as(f.blue,'select public.get_pair_scramble_cards($1) as cards',[f.tournament]),
    awards:await f.as(f.blue,'select * from public.pair_scramble_cup_rows where tournament_id=$1',[f.tournament]),
    audit:await f.as(f.admin,'select * from public.pair_scramble_audit where match_id=$1',[match])});
  const before=await ownState(); assert.equal(before.awards.length,1); assert.equal(Number(before.awards[0].blue_points),1);
  assert.equal(before.audit.length,1);
  await f.db.exec(migration); // No baseline awards or audit rewrites, even on a populated replay.
  assert.deepEqual(await ownState(),before); assert.deepEqual(await neighbor(),original);
});
