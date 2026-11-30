import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';
import { playExistingFormats } from '../scripts/e2e/competition-ledger-fixture.mjs';

const read = async (f, actor = f.bluePartner, edition = f.tournament, page = 1) =>
  (await f.as(actor, 'select public.get_organizer_attention(target_tournament_id => $1, page_number => $2) as sheet', [edition, page]))[0].sheet;
async function fixture(t, throughMigration = 48) {
  const f = await createMixedEntryFixture({ throughMigration });
  t.after(() => f.db.close());
  await f.as(f.admin, "select public.set_tournament_member_role($1,$2,'admin')", [f.tournament, f.bluePartner]);
  if (throughMigration >= 48) {
    for (const user of [f.admin,...f.players.map(p=>p.user_id)]) {
      await f.as(user,'update public.profiles set handicap_index=0 where id=$1',[user]);
    }
  }
  return f;
}
const start = async (f, kind, edition = f.tournament) =>
  (await f.as(f.admin, 'select public.start_skills_contest($1,$2) as id', [edition, kind]))[0].id;
const sheet = (edition, items, state = 'open') => ({ tournament_id: edition, state, page: 1, page_size: 25, total: items.length, items });
async function pair(f, name = 'Friday group') {
  const id = randomUUID();
  await f.as(f.admin, "select public.save_pair_scramble_match($1,$2,0,$3,$4,$5,$6,$7,'split',true)",
    [f.tournament,id,name,f.tee.course_id,f.tee.id,[f.blue,f.bluePartner],[f.white,f.whitePartner]]);
  return id;
}
const post = (f, id, player, side, hole, gross) => f.as(player,
  'select * from public.submit_pair_scramble_gross($1,$2,1,$3,$4,$5)', [f.tournament,id,side,hole,gross]);

test('bounded, deterministic pages include both independently started nines; shrinking a page cannot falsely clear the list', async t => {
  const f = await fixture(t), pairs = [];
  for (let i=0; i<24; i++) {
    const id = await pair(f, `Flight ${String(i+1).padStart(2,'0')}`);
    await post(f,id,f.blue,'cardinal',1,4);
    pairs.push([id,1]);
    if (i===0) { await post(f,id,f.white,'silver',10,4); pairs.push([id,2]); }
  }
  const cradle = await start(f,'cradle'), drive = await start(f,'long_drive');
  const first = await read(f), last = await read(f, f.bluePartner, f.tournament, 2);
  assert.deepEqual([first.total,first.page,first.items.length], [27,1,25]);
  assert.deepEqual(first.items.map(i=>[i.pair,i.nine]), pairs);
  assert.deepEqual([last.total,last.page,last.items], [27,2,[{kind:'skills',contest:'cradle'},{kind:'skills',contest:'long_drive'}]]);
  for (const id of [cradle,drive]) await f.as(f.admin,"select public.end_skills_without_points($1,$2,1,array[0,0,0]::numeric[],'Cancelled')", [f.tournament,id]);
  const after = await read(f, f.bluePartner, f.tournament, 2);
  assert.deepEqual([after.total,after.page,after.items], [25,1,first.items]);
  for (const page of [0,null,-1]) await assert.rejects(read(f,f.bluePartner,f.tournament,page), /page/i);
});

test('a populated 046 upgrade/replay preserves numeric handicap values, previously recorded play and all audits', async t => {
  const f = await fixture(t,46), id = await pair(f);
  await post(f,id,f.white,'silver',10,4);
  await start(f,'cradle');
  await f.db.query('update public.profiles set handicap_index=-2.4 where id=$1', [f.blue]);
  const snapshot = async () => {
    const data = {};
    for (const table of ['profiles','tournament_memberships','pair_scramble_matches','pair_scramble_nines','pair_scramble_scores','skills_contest_audit','skills_contests']) {
      const projection = table==='profiles' ? "to_jsonb(t)-'handicap_needs_entry'" : 'to_jsonb(t)';
      data[table] = (await f.db.query(`select ${projection} as r from public.${table} t order by ${projection}`)).rows;
    }
    return data;
  };
  const before = await snapshot();
  const physicalProfiles = async () => (await f.db.query(`select relfilenode::text, p.id, p.ctid::text, p.xmin::text
    from public.profiles p, pg_class c where c.oid='public.profiles'::regclass order by p.id`)).rows;
  const originalTuples = await physicalProfiles();
  // The released schema cannot distinguish an implicit zero from a player's entered scratch index.
  await assert.rejects(f.db.query('update public.profiles set handicap_index=null where id=$1',[f.blue]), {code:'23502'});
  const sql = await readFile(new URL('../supabase/migrations/048_organizer_attention.sql', import.meta.url), 'utf8');
  await f.db.exec(sql); await f.db.exec(sql);
  assert.deepEqual(await read(f),sheet(f.tournament,[{kind:'pair',pair:id,name:'Friday group',nine:2,played:0,started:true},{kind:'skills',contest:'cradle'}]));
  assert.deepEqual(await snapshot(),before);
  assert.deepEqual(await physicalProfiles(),originalTuples,'no table rewrite or historical profile update');
  assert.deepEqual((await f.db.query('select distinct handicap_needs_entry from public.profiles')).rows,[{handicap_needs_entry:false}]);
  const [signature] = (await f.db.query(`select provolatile,has_function_privilege('anon',oid,'execute') as anon,
    has_function_privilege('authenticated',oid,'execute') as signed_in,has_function_privilege('service_role',oid,'execute') as service
    from pg_proc where oid = 'public.get_organizer_attention(uuid,integer)'::regprocedure`)).rows;
  assert.deepEqual(signature,{provolatile:'s',anon:false,signed_in:true,service:false});
});

test('new signup becomes actionable only on approval; an explicit 0→0 handicap save resolves it, not a profile rename or marker edit', async t => {
  const f = await fixture(t), member = randomUUID(), other = randomUUID();
  await f.db.query("insert into public.tournaments(id,name,slug,edition_year,status,created_by) values ($1,'Other edition','other-roster',2098,'open',$2)",[other,f.admin]);
  await f.db.query('insert into auth.users(id,email,raw_user_meta_data) values($1,$2,$3)',[member,'new-golfer@local.test',JSON.stringify({name:'New Golfer'})]);
  await f.as(f.admin,"select public.set_tournament_membership_status($1,$2,'active','Fixture approval')",[other,member]);
  assert.deepEqual((await read(f,f.admin,other)).items,[{kind:'handicap',member,name:'New Golfer'}]);
  assert.deepEqual((await read(f)).items,[], 'pending members do not appear');
  await f.as(f.bluePartner,"select public.set_tournament_membership_status($1,$2,'active','Fixture approval')",[f.tournament,member]);
  assert.deepEqual((await read(f)).items,[{kind:'handicap',member,name:'New Golfer'}]);
  // Replay must not rewrite provenance for accounts created since the rollout.
  await f.db.exec(await readFile(new URL('../supabase/migrations/048_organizer_attention.sql',import.meta.url),'utf8'));
  await f.as(member,"update public.profiles set display_name='Renamed Golfer' where id=$1",[member]);
  assert.deepEqual(await f.as(f.blue,'update public.profiles set handicap_index=0 where id=$1 returning id',[member]),[], 'no cross-user confirmation');
  for (const who of [member,f.admin]) {
    await assert.rejects(f.as(who,'update public.profiles set handicap_needs_entry=false where id=$1',[member]), {code:'42501'});
    await assert.rejects(f.as(who,'update public.profiles set handicap_needs_entry=handicap_needs_entry where id=$1',[member]), {code:'42501'});
  }
  const own = async () => (await f.as(member,'select handicap_index::text as index,handicap_needs_entry as missing from public.profiles where id=$1',[member]))[0];
  assert.deepEqual(await own(),{index:'0.0',missing:true});
  assert.deepEqual((await read(f)).items,[{kind:'handicap',member,name:'Renamed Golfer'}]);
  await f.as(f.bluePartner,'select public.set_tournament_member_handicap($1,$2,0)',[f.tournament,member]);
  assert.deepEqual(await own(),{index:'0.0',missing:false});
  assert.deepEqual((await read(f)).items,[]);
  assert.deepEqual((await read(f,f.admin,other)).items,[],'the recorded profile index also resolves the same person in the other edition');
  await assert.rejects(f.as(member,'update public.profiles set handicap_needs_entry=true where id=$1',[member]),{code:'42501'});
});

test('a confirmed non-counting podium needs no action, while an audited reopening needs the exact contest again', async t => {
  const f = await fixture(t), id = await start(f,'long_drive');
  const podium = [f.blue,f.white,f.whitePartner]; let revision = 1;
  for (const [i,user] of podium.entries()) {
    const [saved] = await f.as(f.bluePartner,"select public.save_skills_entry($1,$2,$3,$4,'qualifying',$5,null,null,null) as rev",[f.tournament,id,revision,user,[240-i]]);
    revision=saved.rev;
  }
  assert.deepEqual((await read(f)).items,[{kind:'skills',contest:'long_drive'}], 'qualifying scores are not a podium');
  const [confirmed] = await f.as(f.bluePartner,"select public.confirm_skills_podium($1,$2,$3,$4,false,array[0,0,0]::numeric[],'Exhibition') as rev",[f.tournament,id,revision,podium]);
  assert.deepEqual((await read(f)).items,[]);
  await f.as(f.bluePartner,"select public.reopen_skills_contest($1,$2,$3,'Recheck places')",[f.tournament,id,confirmed.rev]);
  assert.deepEqual((await read(f)).items,[{kind:'skills',contest:'long_drive'}]);
});

test('one-sided starts count on the exact nine; the untouched nine surfaces only when it is the last one left', async t => {
  const f = await fixture(t), id = await pair(f);
  await pair(f); // Distinct card with identical name. Its planned nines are not issues.
  const rows = (...nines) => sheet(f.tournament, nines.map(([nine, started, played]) =>
    ({kind:'pair', pair:id, name:'Friday group', nine, started, played})));
  assert.deepEqual(await read(f), rows());
  await post(f,id,f.white,'silver',10,5); // Back can be played first. No winner for the hole yet.
  assert.deepEqual(await read(f), rows([2,true,0]));
  for (let h=10; h<=14; h++) {
    await post(f,id,f.blue,'cardinal',h,3);
    if (h!==10) await post(f,id,f.white,'silver',h,5);
  }
  assert.deepEqual(await read(f), rows([1,false,0]), 'the back nine is mathematically settled; front is outstanding, not started');
  await post(f,id,f.white,'silver',1,5);
  assert.deepEqual(await read(f), rows([1,true,0]));
  for (let h=1; h<=5; h++) {
    await post(f,id,f.blue,'cardinal',h,3);
    if (h!==1) await post(f,id,f.white,'silver',h,5);
  }
  assert.deepEqual(await read(f), rows());
  const {rows:[saved]} = await f.db.query("select id,revision from public.pair_scramble_scores where match_id=$1 and side='cardinal' and hole=5", [id]);
  await f.as(f.bluePartner, "select public.correct_pair_scramble_gross($1,$2,'cardinal',5,$3,$4,6,'Checked card')", [f.tournament,id,saved.id,saved.revision]);
  assert.deepEqual(await read(f), rows([1,true,5]), 'reopened by a real correction, not by rescheduling');
});

test('ordinary, hole-outcome and Texas cards require a posted score; links use the real nonfinal match ID', async t => {
  const f = await fixture(t);
  const {id:match, outcome} = await f.plan(), {id:cancelled} = await f.plan();
  const round = await f.openRound(f.blue, cancelled);
  const [{id:session}] = await f.as(f.admin, 'select public.save_texas_scramble_plan($1,$2) as id', [JSON.stringify({
    tournament_id:f.tournament, course_id:f.tee.course_id, tee_id:f.tee.id, name:'Friday Texas', session_label:'Morning',
    starts_at:'2099-03-20T13:00:00Z', start_hole:1, end_hole:2, required_tee_shots:1,
  }), JSON.stringify([{label:'Blue squad', side:'cardinal', squad_number:1, player_ids:[f.blue,f.bluePartner]}])]);
  const {rows:[squad]} = await f.db.query('select s.id,m.id as match,m.name from public.texas_scramble_squads s join public.matches m on m.id=s.match_id where s.session_id=$1', [session]);
  assert.deepEqual(await read(f), sheet(f.tournament, []), 'neither selecting a tee nor opening an empty round is submitted play');
  await f.saveScores(f.blue, round, [{hole_number:1,gross_score:4}]);
  const scorecard = (match, name) => ({kind:'scorecard', match, name});
  assert.deepEqual((await read(f)).items, [scorecard(cancelled,'Mixed entry')]);
  await f.db.query("update public.matches set status='cancelled' where id=$1", [cancelled]);
  assert.deepEqual((await read(f)).items, []);
  await f.saveOutcome(f.blue, outcome.id, 10, 'halved');
  assert.deepEqual((await read(f)).items, [scorecard(match,'Mixed entry')]);
  await f.as(f.blue,'select public.submit_texas_scramble_hole($1,1,3,$2)', [squad.id,f.blue]);
  assert.deepEqual(new Set((await read(f)).items.map(i=>i.match)), new Set([match,squad.match]));
  assert.deepEqual((await read(f)).items.find(i=>i.match===squad.match), scorecard(squad.match,squad.name));
  await f.as(f.bluePartner,'select public.submit_texas_scramble_hole($1,2,4,$2)', [squad.id,f.bluePartner]);
  assert.deepEqual((await read(f)).items, [scorecard(match,'Mixed entry')], 'the finalized squad card is gone');
});

test('closed and source-archived editions have no actions; absent edition is not an empty edition', async t => {
  const f = await fixture(t);
  const cradle = await start(f, 'cradle');
  for (const status of ['complete','archived']) {
    await f.as(f.admin, 'update public.tournaments set status=$2 where id=$1', [f.tournament,status]);
    assert.deepEqual(await read(f), sheet(f.tournament, [], 'closed'));
  }
  await f.as(f.admin,"update public.tournaments set status='live' where id=$1", [f.tournament]);
  await f.as(f.admin,"select public.end_skills_without_points($1,$2,1,array[0,0,0]::numeric[],'Cancelled')", [f.tournament,cradle]);
  await playExistingFormats(f);
  await f.db.exec("insert into public.legacy_editions(edition_year,venue,destination,status,published) values (2099,'Test venue','Test city','planned',false)");
  await f.as(f.bluePartner,'select public.complete_tournament_archive($1)', [f.tournament]);
  await f.as(f.admin,"update public.tournaments set status='live' where id=$1", [f.tournament]);
  assert.deepEqual(await read(f), sheet(f.tournament, [], 'closed'), 'source link freezes work even after a status regression');
  await assert.rejects(read(f, f.admin, randomUUID()), /unavailable/i);
});

test('only the exact active organizer or global admin sees a compact list of running, undecided contests', async t => {
  const f = await fixture(t);
  assert.ok((await f.db.query("select to_regprocedure('public.get_organizer_attention(uuid,integer)') as reader")).rows[0].reader,
    'the scoped organizer reader must exist');
  assert.deepEqual(await read(f), sheet(f.tournament, [])); // Itinerary alone is not a running contest.
  const other = randomUUID();
  await f.db.query("insert into public.tournaments(id,name,slug,edition_year,status,created_by) values ($1,'Other edition','another-edition',2098,'open',$2)", [other, f.admin]);
  await start(f, 'cradle', other);
  const drive = await start(f, 'long_drive');
  const onlyDrive = sheet(f.tournament, [{kind:'skills', contest:'long_drive'}]);
  assert.deepEqual(await read(f), onlyDrive);
  assert.deepEqual(await read(f, f.admin), onlyDrive);
  const readOnly = await f.db.transaction(async tx => {
    await tx.exec('set transaction read only; set local role authenticated');
    await tx.query("select set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','authenticated',true)",[f.bluePartner]);
    return (await tx.query('select public.get_organizer_attention($1) as sheet',[f.tournament])).rows[0].sheet;
  });
  assert.deepEqual(readOnly,onlyDrive);
  for (const [user, target] of [[f.blue, f.tournament], [f.bluePartner, other], [null, f.tournament]]) {
    await assert.rejects(read(f, user, target), { code: '42501' });
  }
  for (const [role,status] of [['captain','active'],['admin','pending']]) {
    await f.db.query('update public.tournament_memberships set role=$3,status=$4 where tournament_id=$1 and user_id=$2',[f.tournament,f.blue,role,status]);
    await assert.rejects(read(f,f.blue), {code:'42501'});
  }
  await assert.rejects(f.db.transaction(async tx => {
    await tx.exec('set local role anon');
    return tx.query('select public.get_organizer_attention($1)', [f.tournament]);
  }), {code:'42501'});
  await f.as(f.admin, "select public.end_skills_without_points($1,$2,1,array[0,0,0]::numeric[],'Called off')", [f.tournament, drive]);
  assert.deepEqual(await read(f), sheet(f.tournament, []), 'explicitly cancelled is not an undecided podium');
});
