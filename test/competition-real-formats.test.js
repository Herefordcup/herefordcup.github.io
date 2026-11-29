import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';
import { first, playExistingFormats, preview, totals } from '../scripts/e2e/competition-ledger-fixture.mjs';

// Draft, scoring, contest and archive calls use authenticated actors. Database
// owner writes are limited to fixture setup and rollback-only drift probes.
async function cup(t) {
  const f = await createMixedEntryFixture();
  t.after(() => f.db.close());
  const {db,tournament} = f;
  await db.query(`insert into public.legacy_editions(edition_year,venue,destination,status,published)
    values(2099,'Test venue','Test destination','planned',false)`);
  for (const [i,p] of f.players.entries()) await db.query('update public.profiles set display_name=$2 where id=$1',[p.user_id,['River North','White Captain','Blue Partner','White Partner'][i]]);
  const rpc = async (who, expression, ...args) => (await f.as(who,`select ${expression} as value`,[tournament,...args]))[0].value;
  const archive = () => rpc(f.admin,'to_jsonb(public.complete_tournament_archive($1))');
  const lines = async () => (await db.query(`select to_jsonb(r) as line from public.legacy_results r join public.legacy_editions e on e.id=r.edition_id
    where e.edition_year=2099 order by r.sort_order,r.id`)).rows.map(x=>x.line);
  const start = kind => rpc(f.admin,'public.start_skills_contest($1,$2)',kind);
  async function qualify(kind,id,podium,counts,points) {
    let rev=1;
    for (const [i,player] of podium.entries()) rev=await rpc(f.admin,'public.save_skills_entry($1,$2,$3,$4,\'qualifying\',$5,$6,null,null)',
      id,rev,player,kind==='long_drive'?[null,250-i,245-i]:null,kind==='cradle'?21+i:null);
    return rpc(f.admin,'public.confirm_skills_podium($1,$2,$3,$4,$5,$6,$7)',id,rev,podium,counts,points,'Organizer verified the final placings.');
  }
  return {f,rpc,archive,lines,start,qualify};
}

async function renameParticipants(f) {
  for (const [member, name] of [[f.blue, 'New Blue Name'], [f.white, 'New White Name']]) {
    assert.deepEqual(await f.as(member, 'update public.profiles set display_name=$2 where id=$1 returning display_name', [member, name]),
      [{display_name: name}], 'the member changed their own profile');
  }
}

async function assertRowDrift(f, change, params) {
  // Model a changed source, never edit the protected archive or replace its providers.
  // Each probe rolls back independently, even if replay unexpectedly succeeds.
  await assert.rejects(f.db.transaction(async tx => {
    const changed = await tx.query(`${change} returning 1`, params);
    assert.ok(changed.rows.length > 0);
    await tx.exec('set local role authenticated');
    await tx.query("select set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claim.role','authenticated',true)", [f.admin]);
    await tx.query('select public.complete_tournament_archive($1)', [f.tournament]);
    assert.fail('Replay accepted a changed source row');
  }), {code:'P0001', message:'Tournament archive has drifted from authoritative result rows'});
}

test('match-only archive replay preserves the published Singles and Texas names after profile renames', async t => {
  const {f,archive,lines} = await cup(t);
  const {ordinary,texas} = await playExistingFormats(f);
  const edition = await archive(), published = await lines();
  assert.deepEqual(published.map(r => [r.source_segment_id,r.cardinal_entry,r.silver_entry]), [
    [ordinary.individual.id,'River North','White Captain'], [ordinary.outcome.id,'River North','White Captain'],
    [texas.segment_id,'River North & Blue Partner',null],
  ]);
  await renameParticipants(f);
  assert.deepEqual(await archive(), edition);
  assert.deepEqual(await lines(), published, 'all result fields, including row IDs and timestamps, stay unchanged');
});

test('ending an actual skills event without Cup awards does not erase match points or block their archive',async t=>{
  const {f,rpc,archive,lines,start,qualify}=await cup(t);
  await playExistingFormats(f);
  const baseline=(await preview(f.db)).totals;
  assert.deepEqual(baseline,{blue:1.5,white:2.5,target:null});
  const long=await start('long_drive'), short=await start('cradle');
  await assert.rejects(archive(),/pending/i);
  await rpc(f.admin,'public.end_skills_without_points($1,$2,1,$3,$4)',long,[0,0,0],'Range closed for weather.');
  assert.deepEqual(await totals(f,f.blue,f.tournament),{blue:0,white:0,event_count:2,pending_count:1});
  await qualify('cradle',short,[f.white,f.blue,f.bluePartner],false,[0,0,0]);
  assert.deepEqual(await totals(f,f.blue,f.tournament),{blue:0,white:0,event_count:2,pending_count:0});
  assert.deepEqual((await preview(f.db)).totals,baseline);
  const saved=await archive(), before=await lines();
  assert.deepEqual([saved.cardinal_total,saved.silver_total],[baseline.blue,baseline.white]);
  assert.equal(before.length,3); assert.ok(before.every(r=>r.source_segment_id && !r.source_type));
  // Existing match-derived rows keep their published immutability contract;
  // even a no-op update must be refused without changing their timestamps.
  await assert.rejects(f.as(f.admin,'update public.legacy_results set cardinal_points=cardinal_points where id=$1',[before[0].id]),
    {code:'P0001',message:'Generated Past Trips results cannot be changed or deleted'});
  assert.deepEqual(await lines(),before);
  assert.deepEqual(await archive(),saved); assert.deepEqual(await lines(),before);
});

test('drafted sides carry through both real score providers, public totals and mixed archive replay after profile renames',async t=>{
  const {f,rpc,archive,lines,start,qualify}=await cup(t);
  const roster=[f.blue,f.white,f.bluePartner,f.whitePartner];
  await f.db.query('update public.tournament_memberships set team=null where tournament_id=$1 and user_id=any($2)',[f.tournament,roster]);
  const names=['North','South','East','West'].map(s=>'River Montgomery '.repeat(5)+s);
  for(const [i,player] of roster.entries()) await f.db.query('update public.profiles set display_name=$2 where id=$1',[player,names[i]]);
  for (const field of ['cardinal_entry','silver_entry']) await assert.rejects(f.as(f.admin,
    `insert into public.legacy_results(edition_id,label,result,${field}) select id,'Manual result','Recorded',$1 from public.legacy_editions where edition_year=2099`,
    ['x'.repeat(161)]), err=>err.code==='23514' && err.constraint===`legacy_results_${field}_check`);
  const draft=await rpc(f.admin,"public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating')",f.blue,f.white,roster.slice(2));
  const firstPick=await rpc(f.blue,'public.pick_captain_draft($1,$2,$3)',f.bluePartner,draft.version);
  const done=await rpc(f.white,'public.pick_captain_draft($1,$2,$3)',f.whitePartner,firstPick.version);
  assert.equal(done.status,'complete');
  const members=await f.as(f.blue,'select user_id,team from public.tournament_memberships where tournament_id=$1 and user_id=any($2)',[f.tournament,roster]);
  const side=team=>members.filter(p=>p.team===team).map(p=>p.user_id);
  assert.deepEqual(new Set(side('cardinal')),new Set([f.blue,f.bluePartner]));
  assert.deepEqual(new Set(side('silver')),new Set([f.white,f.whitePartner]));
  const {ordinary,texas} = await playExistingFormats(f);
  assert.deepEqual((await preview(f.db)).totals,{blue:1.5,white:2.5,target:null});
  const baseRounds=await first(f.db,'select count(*)::int as n from public.rounds');
  await f.db.query('update public.profiles set handicap_index=case when id=$1 then 20.2 else 4.2 end where id=any($2)',[f.blue,side('cardinal')]);
  const match=await rpc(f.admin,"public.save_pair_scramble_match($1,$2,0,'Friday No. 4',$3,$4,$5,$6,'split',true)",randomUUID(),f.tee.course_id,f.tee.id,side('cardinal'),side('silver'));
  for(const h of [1,2,3,4,5,6,7,10,11,12,13,14,15,16,17,18]){
    await rpc(h%2?f.blue:f.bluePartner,"public.submit_pair_scramble_gross($1,$2,1,'cardinal',$3,$4)",match,h,4);
    await rpc(h%2?f.whitePartner:f.white,"public.submit_pair_scramble_gross($1,$2,1,'silver',$3,$4)",match,h,[4,5].includes(h)?3:4);
  }
  const [card]=await rpc(f.white,'public.get_pair_scramble_cards($1)');
  assert.deepEqual(card.nines.map(n=>[n.played,n.blue_points,n.white_points]),[[7,1,0],[9,0.5,0.5]]);
  assert.deepEqual(await first(f.db,'select count(*)::int as n from public.rounds'),baseRounds);
  const ld=await start('long_drive'), cr=await start('cradle');
  await qualify('long_drive',ld,[f.blue,f.white,f.whitePartner],true,[1,0.5,0.5]);
  await assert.rejects(archive(),/pending/i); assert.deepEqual(await lines(),[]);
  await qualify('cradle',cr,[f.whitePartner,f.bluePartner,f.white],true,[1.5,1,0.5]);
  assert.deepEqual(await totals(f,f.blue,f.tournament),{blue:3.5,white:3.5,event_count:3,pending_count:0});
  assert.deepEqual((await preview(f.db)).totals,{blue:5,white:6,target:null});
  const saved=await archive(), published=await lines();
  assert.deepEqual([saved.cardinal_total,saved.silver_total,saved.winner_name,saved.final_score],[5,6,'White','Blue 5 - White 6']);
  assert.equal(published.length,11);
  assert.deepEqual(published.filter(r=>r.source_segment_id).map(r=>[r.source_segment_id,r.cardinal_entry,r.silver_entry]), [
    [ordinary.individual.id,names[0],names[1]], [ordinary.outcome.id,names[0],names[1]],
    [texas.segment_id,`${names[0]} & ${names[2]}`,null],
  ]);
  assert.deepEqual(published.filter(r=>r.source_type==='pair_scramble').map(r=>[r.source_id,r.cardinal_points,r.silver_points]),card.nines.map(n=>[n.id,n.blue_points,n.white_points]));
  const pairLines=published.filter(r=>r.source_type==='pair_scramble');
  for (const row of pairLines) {
    for (const name of names) assert.ok(row.label.includes(name),'archive keeps all four complete names from the confirmed card');
    assert.ok(row.label.length>240 && row.result.length<=240,'full names belong in the generated label, not the short result');
  }
  assert.deepEqual(published.filter(r=>r.source_type==='skills').map(r=>[r.event_group,r.cardinal_points,r.silver_points]),[
    ['Long Drive',1,0],['Long Drive',0,0.5],['Long Drive',0,0.5],['The Cradle',0,1.5],['The Cradle',1,0],['The Cradle',0,0.5]]);
  await renameParticipants(f);
  assert.deepEqual(await archive(),saved); assert.deepEqual(await lines(),published);

  for (const [field, change, params] of [
    ['Texas result text', 'update public.texas_scramble_squads set par_total=par_total+1 where id=$1', [texas.id]],
    ['confirmed pair label', `update public.pair_scramble_matches
      set roster=jsonb_set(roster,'{0,name}',to_jsonb('Different partner'::text)) where id=$1`, [match]],
    ['confirmed skills label', "update public.skills_places set display_name='Different winner' where event_id=$1 and place=1", [ld]],
    ['skills source ID', 'update public.skills_places set source_id=$2 where event_id=$1 and place=1', [ld,randomUUID()]],
    ['swapped White allocations with the same Cup totals', `update public.skills_places
      set half_points=case place when 1 then 1 else 3 end where event_id=$1 and place in (1,3)`, [cr]],
  ]) await t.test(`replay rejects drift in ${field}`, () => assertRowDrift(f, change, params));
  assert.deepEqual(await archive(),saved);
  assert.deepEqual(await lines(),published, 'no successful or rejected replay rewrote a result');
});
