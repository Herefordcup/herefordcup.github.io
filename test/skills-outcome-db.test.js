import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';

const record = 'public.record_skills_outcome(target_tournament_id => $1, contest_kind => $2, target_event_id => $3, expected_revision => $4, podium_players => $5, place_points => $6)';
const migration = new URL('../supabase/migrations/057_skills_outcome_entry.sql', import.meta.url);
const upgrade = async f => f.db.exec(await readFile(migration,'utf8'));

async function field(t, throughMigration = 57) {
  const f = await createMixedEntryFixture({ throughMigration });
  t.after(() => f.db.close());
  const [{ id: cup }] = await f.as(f.admin, `insert into public.tournaments(name,slug,edition_year,status,created_by)
    values ('Synthetic Cup','hereford-cup-2027',2027,'live',$1) returning id`, [f.admin]);
  for (const [user, team, name] of [[f.blue,'cardinal','Blue One'], [f.white,'silver','White One'], [f.bluePartner,'cardinal','Blue Two']]) {
    await f.as(f.admin, "select public.set_tournament_membership_status($1,$2,'active','Fixture roster')", [cup,user]);
    await f.as(f.admin, 'select public.set_tournament_member_team($1,$2,$3)', [cup,user,team]);
    await f.as(user, 'update public.profiles set display_name=$2 where id=$1', [user,name]);
  }
  await f.as(f.admin, "select public.set_tournament_member_role($1,$2,'admin')", [cup,f.bluePartner]);
  const rpc = async (actor, expression, args) => (await f.as(actor, `select ${expression} as value`, args))[0].value;
  const save = (kind, players, points, { id = null, rev = null, actor = f.bluePartner, trip = cup } = {}) =>
    rpc(actor, record, [trip,kind,id,rev,players,points]);
  const sheet = (actor = f.bluePartner, trip = cup) => rpc(actor,'public.get_skills_contests($1)',[trip]);
  const totals = () => rpc(f.blue,'public.get_competition_totals($1)',[cup]);
  const rows = async (sql, params = []) => (await f.db.query(sql,params)).rows;
  const reopen = (id,rev,reason) => rpc(f.bluePartner,'public.reopen_skills_contest($1,$2,$3,$4)',[cup,id,rev,reason]);
  const ledger = () => f.as(f.blue,'select * from public.skills_cup_rows where tournament_id=$1 order by display_order',[cup]);
  return { ...f, cup, rpc, save, sheet, totals, rows, reopen, ledger };
}

const skillTables = ['skills_contests','skills_places','skills_entries','skills_contest_audit'];
async function snapshot(f, tables = skillTables) {
  const state = {};
  for (const table of tables) state[table] = (await f.rows(`select to_jsonb(r) as row from public.${table} r order by to_jsonb(r)`)).map(r => r.row);
  return state;
}

async function qualify(f, kind, trip = f.cup, actor = f.bluePartner) {
  const id = await f.rpc(actor,'public.start_skills_contest($1,$2)',[trip,kind]);
  const players = [f.blue,f.white,f.bluePartner];
  let rev = 1;
  for (const [i,player] of players.entries()) rev = await f.rpc(actor,"public.save_skills_entry($1,$2,$3,$4,'qualifying',$5,$6,null,null)",
    [trip,id,rev,player,kind === 'long_drive' ? [260-i] : null,kind === 'cradle' ? 21+i : null]);
  const confirm = (points = [1,0.5,0.5], counted = true, note = 'Verified final placings.', expected = rev) =>
    f.rpc(actor,'public.confirm_skills_podium($1,$2,$3,$4,$5,$6,$7)',[trip,id,expected,players,counted,points,note]);
  return { id,rev,players,confirm };
}

test('a fresh Long Drive winner earns the organizer-entered half-points without a qualifying entry', async t => {
  const f = await field(t);
  assert.deepEqual((await f.sheet()).contests, []);
  const receipt = await f.save('long_drive', [f.white], [2.5]);
  const { contests: [event] } = await f.sheet(f.blue);
  assert.deepEqual(receipt, { event_id:event.id, revision:event.revision });
  assert.deepEqual([event.kind,event.state,event.counts_for_cup,event.entries], ['long_drive','confirmed',true,[]]);
  assert.deepEqual(event.podium.map(p => [p.place,p.player_id,p.display_name,p.side,p.points]), [[1,f.white,'White One','silver',2.5]]);
  assert.deepEqual(await f.totals(), { blue:0, white:2.5, event_count:1, pending_count:0 });
});

test('reading a newly created canonical edition offers outcome entry without registering a contest', async t => {
  const f = await field(t);
  assert.deepEqual(await f.sheet(), { tournament_id:f.cup, editable:true, outcome_entry:true, contests:[] });
  assert.deepEqual(await f.sheet(f.blue), { tournament_id:f.cup, editable:false, outcome_entry:true, contests:[] });
  assert.deepEqual(await f.totals(), { blue:0, white:0, event_count:0, pending_count:0 });
  await f.db.query('update public.tournaments set edition_year=2027 where id=$1', [f.tournament]);
  assert.deepEqual(await f.sheet(f.admin,f.tournament), { tournament_id:f.tournament, editable:true, outcome_entry:false, contests:[] });
  await assert.rejects(f.save('cradle',[f.blue],[1],{actor:f.admin,trip:f.tournament}), /2027 Cup/i);
  await f.db.query('update public.tournaments set edition_year=2028 where id=$1', [f.cup]);
  assert.equal((await f.sheet()).outcome_entry, false, 'a matching slug in another year is not the canonical edition');
  await assert.rejects(f.save('cradle',[f.blue],[1]), /2027 Cup/i);
  assert.deepEqual((await f.sheet()).contests, []);
});

test('Cradle takes 1–3 contiguous, distinct places with explicit 0–1000 half-step points; no partial event on refusal', async t => {
  const f = await field(t), before = await snapshot(f);
  const players = [f.blue,f.white,f.bluePartner];
  for (const [ids, amounts] of [
    [[f.blue],[0.25]], [[f.blue],[-0.5]], [[f.blue],[1000.5]], [[f.blue],['NaN']], [[f.blue],['Infinity']],
    [[f.blue],null], [[f.blue],[]], [[f.blue],[null]], [[f.blue],[1,0]], [players,[1,0.5]],
    [null,[1]], [[],[]], [[null],[1]], [[f.blue,null,f.white],[1,0,0]], [[f.blue,f.blue],[1,0.5]],
    [[...players,f.whitePartner],[1,0.5,0,0]], [[[f.blue,f.white]],[[1,0]]],
  ]) {
    await assert.rejects(f.save('cradle',ids,amounts), /point|place|player/i);
    assert.deepEqual(await snapshot(f), before, 'a declined first Save must not leave a start, placing or audit');
  }
  const receipt = await f.save('cradle',players,[0,1000,3.5]);
  const [event] = (await f.sheet(f.blue)).contests;
  assert.deepEqual(receipt, { event_id:event.id, revision:event.revision });
  assert.deepEqual(event.podium.map(p => [p.place,p.player_id,p.points]), [[1,f.blue,0],[2,f.white,1000],[3,f.bluePartner,3.5]]);
  assert.deepEqual(event.entries, []);
  assert.deepEqual(await f.totals(), { blue:3.5, white:1000, event_count:1, pending_count:0 });
});

test('a lost Save reply can be retried only for the exact decision, actor and observed event version', async t => {
  const f = await field(t);
  const firstSave = () => f.save('long_drive',[f.white],[4.5]);
  const [drive, duplicate] = await Promise.all([firstSave(),firstSave()]); // serialized by PGlite
  assert.deepEqual(duplicate,drive);
  const before = await snapshot(f);
  assert.deepEqual(before.skills_contest_audit.map(a => [a.revision,a.action,a.actor_id]).sort((a,b) => a[0]-b[0]),
    [[1,'start',f.bluePartner],[2,'confirm',f.bluePartner]]);
  assert.equal(drive.revision,2);
  assert.equal(before.skills_places.length,1);
  const decline = /contest|revision|reopen/i;
  for (const [players,points,options] of [
    [[f.white],[4],{}], [[f.blue],[4.5],{}], [[f.white],[4.5],{actor:f.admin}],
    [[f.white],[4.5],{id:drive.event_id,rev:1}], [[f.white],[4.5],{id:drive.event_id,rev:2}],
    [[f.white],[4.5],{id:drive.event_id}], [[f.white],[4.5],{rev:1}],
  ]) await assert.rejects(f.save('long_drive',players,points,options),decline);
  assert.deepEqual(await snapshot(f),before);

  const start = () => f.rpc(f.bluePartner,'public.start_skills_contest($1,$2)',[f.cup,'cradle']);
  const id = await start();
  const elsewhere = await f.rpc(f.admin,'public.start_skills_contest($1,$2)',[f.tournament,'cradle']);
  const running = await snapshot(f);
  for (const options of [{}, {rev:1}, {id}, {id,rev:0}, {id:drive.event_id,rev:1}, {id:elsewhere,rev:1}]) {
    await assert.rejects(f.save('cradle',[f.blue,f.white],[1,0],options),decline);
  }
  await assert.rejects(f.save('putting',[f.blue],[1],{id,rev:1}), /kind/i);
  assert.deepEqual(await snapshot(f),running);
  const secondSave = () => f.save('cradle',[f.blue,f.white],[1,0],{id,rev:1});
  assert.deepEqual(await secondSave(),{event_id:id,revision:2});
  const both = await snapshot(f);
  assert.deepEqual(await secondSave(),{event_id:id,revision:2});
  await assert.rejects(f.save('cradle',[f.blue,f.white],[1,0]),decline,'an absent-event request is not an existing-event retry');
  await assert.rejects(f.save('cradle',[f.blue,f.white],[1,0],{id,rev:1,actor:f.admin}),decline);
  await assert.rejects(f.save('cradle',[f.blue,f.white],[2,0],{id,rev:1}),decline);
  assert.deepEqual(await snapshot(f),both);
  assert.deepEqual(await f.totals(),{blue:1,white:4.5,event_count:2,pending_count:0});
});

test('upgrading a real qualifying podium preserves its history; a reopened winner-only correction removes stale awards', async t => {
  const f = await field(t,56), old = await qualify(f,'cradle'), rev = await old.confirm();
  const before = await snapshot(f), organizer = await f.sheet(), player = await f.sheet(f.blue), oldLedger = await f.ledger();
  await upgrade(f); await upgrade(f);
  assert.deepEqual(await f.sheet(),{...organizer,outcome_entry:true});
  assert.deepEqual(await f.sheet(f.blue),{...player,outcome_entry:true});
  assert.deepEqual(await f.ledger(),oldLedger);
  assert.equal(await old.confirm(),rev,'an exact legacy retry stays a read');
  await assert.rejects(f.save('cradle',old.players,[1,0.5,0.5],{id:old.id,rev:old.rev}),/revision|reopen/i);
  assert.deepEqual(await snapshot(f),before);

  const next = await f.reopen(old.id,rev,'Corrected finishing order.');
  const [withdrawn] = (await f.sheet()).contests, [member] = (await f.sheet(f.blue)).contests;
  assert.deepEqual(withdrawn.previous_decision.podium,player.contests[0].podium);
  assert.deepEqual(member.podium,[]);
  assert.equal('previous_decision' in member || 'history' in member,false);
  assert.deepEqual(await f.as(f.blue,'select * from public.skills_places where event_id=$1',[old.id]),[]);
  assert.deepEqual(await f.ledger(),[]);
  assert.deepEqual(await f.totals(),{blue:0,white:0,event_count:1,pending_count:1});
  const withdrawnRows = await snapshot(f);
  await assert.rejects(f.save('cradle',[f.whitePartner],[8],{id:old.id,rev:next}),/active|team/i);
  assert.deepEqual(await snapshot(f),withdrawnRows,'a refused shorter podium must not discard the withdrawn slots');
  await assert.rejects(old.confirm([4,0.5,0.5],true,'Updated awards.',next),/2027|fixed|1st/i);
  await assert.rejects(f.save('cradle',[f.bluePartner],[8],{id:old.id,rev:old.rev}),/revision/i);
  await assert.rejects(f.save('cradle',[f.bluePartner],[8]),/contest|revision/i);
  const corrected = await f.save('cradle',[f.bluePartner],[8],{id:old.id,rev:next});
  const sourceIds = oldLedger.map(r => r.source_id);
  assert.deepEqual((await f.ledger()).map(r => [r.source_id,r.result_label,Number(r.blue_points)]),
    [[sourceIds[0],'1st · Blue Two · Blue',8]]);
  assert.deepEqual((await f.rows('select source_id from public.skills_places where event_id=$1',[old.id])).map(p=>p.source_id),[sourceIds[0]]);
  const now = await snapshot(f);
  assert.deepEqual(now.skills_entries,before.skills_entries,'qualifying entries belong to the historic score sheet');
  assert.deepEqual(now.skills_contest_audit.filter(a=>a.revision<=rev),before.skills_contest_audit);
  assert.deepEqual(now.skills_contest_audit.find(a=>a.action==='reopen').before_value.podium,player.contests[0].podium);
  assert.deepEqual(now.skills_contest_audit.find(a=>a.revision===corrected.revision).after_value.podium,(await f.sheet(f.blue)).contests[0].podium);
  const review = await f.reopen(old.id,corrected.revision,'Original score sheet reviewed.');
  await old.confirm([1,0.5,0.5],true,'All three legacy placings restored.',review);
  assert.deepEqual((await f.ledger()).map(p=>p.source_id),sourceIds,'the original RPC must also reuse a rank it restores');
});

test('a later correction restores the identity of an omitted rank without restoring a withdrawn award', async t => {
  const f = await field(t), players = [f.blue,f.white,f.bluePartner], amounts = [3,0.5,0];
  const first = await f.save('long_drive',players,amounts), id = first.event_id, initial = await f.ledger();
  await f.as(f.admin,"select public.set_tournament_member_team($1,$2,'cardinal')",[f.cup,f.white]);
  await f.as(f.white,"update public.profiles set display_name='Renamed Player' where id=$1",[f.white]);
  assert.deepEqual(await f.save('long_drive',players,amounts),first);
  assert.deepEqual(await f.ledger(),initial,'a retransmission must not resnapshot names or teams');
  let rev = await f.reopen(id,first.revision,'Only the winner was awarded.');
  const winner = await f.save('long_drive',[f.white],[4.5],{id,rev});
  assert.deepEqual((await f.ledger()).map(p=>[p.source_id,p.result_label,Number(p.blue_points)]),
    [[initial[0].source_id,'1st · Renamed Player · Blue',4.5]]);
  rev = await f.reopen(id,winner.revision,'Two optional awards confirmed.');
  assert.deepEqual(await f.ledger(),[]);
  await f.save('long_drive',[f.bluePartner,f.blue,f.white],[0,2.5,1],{id,rev});
  const final = await f.ledger();
  assert.deepEqual(final.map(p=>p.source_id),initial.map(p=>p.source_id));
  assert.deepEqual(final.map(p=>[p.result_label,Number(p.blue_points)]),
    [['1st · Blue Two · Blue',0],['2nd · Blue One · Blue',2.5],['3rd · Renamed Player · Blue',1]]);
  await assert.rejects(f.save('long_drive',players,amounts),/revision|reopen/i,'the superseded create receipt cannot settle a new version');
  assert.deepEqual(await f.totals(),{blue:3.5,white:0,event_count:1,pending_count:0});
});

test('other editions retain their native decision constraints, custom awards and non-counting podiums', async t => {
  const f = await field(t,56), other = f.tournament;
  const custom = await qualify(f,'cradle',other,f.admin), amounts = [0.5,4,0];
  const rev = await custom.confirm(amounts);
  // The trusted fixture loader should also reject an incomplete legacy row, as 045 did.
  const missingNote = () => f.rows("insert into public.skills_contests(tournament_id,kind,state,counts_for_cup) values ($1,'long_drive','confirmed',true)",[other]);
  await assert.rejects(missingNote(),/check constraint/i);
  const old = await f.sheet(f.blue,other), before = await snapshot(f);
  await upgrade(f);
  assert.deepEqual(await f.sheet(f.blue,other),{...old,outcome_entry:false});
  assert.equal(await custom.confirm(amounts),rev);
  await assert.rejects(f.save('cradle',custom.players,amounts,{trip:other,actor:f.admin,id:custom.id,rev}),/2027 Cup/i);
  await assert.rejects(missingNote(),/note|2027|constraint/i);
  assert.deepEqual(await snapshot(f),before);
  const exhibition = await qualify(f,'long_drive',other,f.admin);
  await exhibition.confirm([0,0,0],false,'Exhibition.');
  const [drive] = (await f.sheet(f.blue,other)).contests;
  assert.deepEqual([drive.counts_for_cup,drive.decision_note,drive.podium.map(p=>p.points)],[false,'Exhibition.',[0,0,0]]);
});

test('a different migration installer leaves the outcome RPC with the native scoring owner and authenticated-only grant', async t => {
  const f = await field(t,56);
  // A separate NOLOGIN installer in this in-memory database, not an app identity.
  await f.db.exec('create role fixture_installer nologin superuser; set role fixture_installer');
  try { await upgrade(f); } finally { await f.db.exec('reset role'); }
  const signature = 'public.record_skills_outcome(uuid,text,uuid,integer,uuid[],numeric[])';
  const [rights] = await f.rows(`select n.proowner=old.proowner as native, n.prosecdef as definer,
    has_function_privilege('authenticated',n.oid,'execute') as member,
    has_function_privilege('anon',n.oid,'execute') as anonymous, has_function_privilege('service_role',n.oid,'execute') as service,
    has_function_privilege('authenticated','public.restore_skills_place_source()','execute') as helper
    from pg_proc n, pg_proc old where n.oid=$1::regprocedure and old.oid='public.confirm_skills_podium(uuid,uuid,integer,uuid[],boolean,numeric[],text)'::regprocedure`,[signature]);
  assert.deepEqual(rights,{native:true,definer:true,member:true,anonymous:false,service:false,helper:false});
  for (const table of skillTables) assert.deepEqual(await f.rows("select has_table_privilege('authenticated',$1,'INSERT,UPDATE,DELETE,TRUNCATE') as direct",[table]),[{direct:false}]);
  await f.db.exec('drop role fixture_installer');
  const r = await f.save('cradle',[f.blue,f.white],[1,0.5]);
  assert.equal(r.event_id,(await f.sheet()).contests[0].id);
});

test('only an authorized organizer can post named active players with a team in this exact edition', async t => {
  const f = await field(t), before = await snapshot(f);
  await f.as(f.admin,"select public.set_tournament_member_role($1,$2,'admin')",[f.tournament,f.whitePartner]);
  // White Two is active and assigned in the other edition, but is pending here.
  await assert.rejects(f.sheet(f.whitePartner),/active tournament access/i);
  await assert.rejects(f.save('cradle',[f.blue],[1],{actor:f.whitePartner}),/administrator/i);
  await assert.rejects(f.save('cradle',[f.blue],[1],{actor:f.white}),/administrator/i);
  await assert.rejects(f.save('cradle',[f.blue],[1],{actor:''}),/authentication/i);
  await assert.rejects(f.save('cradle',[f.blue],[1],{trip:null}),/tournament/i);
  await assert.rejects(f.save('cradle',[f.blue,f.whitePartner],[1,0]),/active|team/i);
  await f.as(f.admin,'select public.set_tournament_member_team($1,$2,null)',[f.cup,f.white]);
  await assert.rejects(f.save('cradle',[f.blue,f.white],[1,0]),/team/i,'zero-point places still need a team');
  await f.as(f.admin,"select public.set_tournament_member_team($1,$2,'silver')",[f.cup,f.white]);
  for (const invalid of [' \t ', 'x'.repeat(121)]) {
    await f.as(f.white,'update public.profiles set display_name=$2 where id=$1',[f.white,invalid]);
    await assert.rejects(f.save('cradle',[f.blue,f.white],[1,0]),/name/i);
  }
  await f.as(f.white,"update public.profiles set display_name='  White One  ' where id=$1",[f.white]);
  await f.as(f.admin,"select public.delete_tournament_membership($1,$2,'Synthetic roster change')",[f.cup,f.blue]);
  await assert.rejects(f.save('cradle',[f.blue],[1]),/active|team/i);
  assert.deepEqual(await snapshot(f),before);

  // Check the actual tournament publication fence before commit (one PGlite session).
  const receipt = await f.db.transaction(async tx => {
    await tx.exec('set local role authenticated');
    await tx.query("select set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','authenticated',true)",[f.bluePartner]);
    const [{r}] = (await tx.query(`select ${record} as r`,[f.cup,'long_drive',null,null,[f.white],[1.5]])).rows;
    const [{held}] = (await tx.query(`select exists(select from pg_locks where pid=pg_backend_pid() and granted and locktype='advisory'
      and mode='ExclusiveLock' and objsubid=1 and ((classid::bigint << 32) | objid::bigint)=hashtextextended($1::text,0)) as held`,[f.cup])).rows;
    assert.equal(held,true);
    const locks = (await tx.query(`select distinct c.relname from pg_locks l join pg_class c on c.oid=l.relation
      where l.pid=pg_backend_pid() and l.granted and l.mode='RowShareLock' and c.relname in ('tournaments','skills_contests','tournament_memberships','profiles')
      order by c.relname`)).rows;
    assert.deepEqual(locks.map(x=>x.relname),['profiles','skills_contests','tournament_memberships','tournaments']);
    return r;
  });
  const [member] = (await f.sheet(f.white)).contests;
  assert.deepEqual([member.id,member.revision,member.decision_note,member.podium[0].display_name],[receipt.event_id,receipt.revision,null,'White One']);
  assert.equal('history' in member || 'previous_decision' in member,false);
  assert.deepEqual(await f.as(f.white,'select * from public.skills_contest_audit where event_id=$1',[member.id]),[]);
  assert.deepEqual(await f.as(f.whitePartner,'select * from public.skills_cup_rows where tournament_id=$1',[f.cup]),[]);
  await f.as(f.admin,"select public.set_tournament_member_role($1,$2,'player')",[f.cup,f.bluePartner]);
  await assert.rejects(f.save('long_drive',[f.white],[1.5]),/administrator/i,'a receipt cannot grant a revoked organizer access');
});

const cardTables = ['matches','match_segments','match_players','match_segment_players','rounds','scores','score_correction_audit',
  'match_result_audit','match_hole_outcomes','texas_scramble_squads','pair_scramble_matches',
  'tournament_events','friday_tee_sheets','friday_tee_groups','notification_jobs'];
const archiveTables = ['legacy_editions','legacy_results','legacy_photos'];
const archive = (f, trip = f.cup, actor = f.bluePartner) => f.rpc(actor,'to_jsonb(public.complete_tournament_archive($1))',[trip]);
const anonymously = (f, sql, args = []) => f.db.transaction(async tx => {
  await tx.exec('set local role anon');
  return (await tx.query(sql,args)).rows;
});

for (const [kind,label,award] of [['cradle','The Cradle',2.5],['long_drive','Long Drive',0]]) {
  test(`${label}: the winner alone archives at ${award} points without inventing a match, another finisher or the other contest`, async t => {
    const f = await field(t);
    await f.as(f.admin,"update public.tournaments set starts_on='2027-03-18',ends_on='2027-03-21' where id=$1",[f.cup]);
    const untouched = await snapshot(f,cardTables);
    let target, firstSource;
    if (award > 0) {
      const old = await f.save(kind,[f.blue,f.white,f.bluePartner],[8,1,0.5]);
      firstSource = (await f.ledger())[0].source_id;
      target = {id:old.event_id,rev:await f.reopen(old.event_id,old.revision,'Only first place was awarded.')};
    }
    const save = () => f.save(kind,[f.white],[award],target);
    const receipt = await save(), [p] = await f.ledger();
    if (firstSource) assert.equal(p.source_id,firstSource);
    const [{preview}] = await anonymously(f,'select public.get_public_tournament_preview() as preview');
    assert.deepEqual([preview.tournament.name,preview.totals.blue,preview.totals.white,preview.matches],['Synthetic Cup',0,award,[]]);
    assert.deepEqual(await f.totals(),{blue:0,white:award,event_count:1,pending_count:0});
    const edition = await archive(f);
    assert.deepEqual([edition.source_tournament_id,edition.expected_points,edition.cardinal_total,edition.silver_total,edition.winner_name,edition.published],
      [f.cup,award,0,award,award ? 'White' : null,true]);
    const published = () => anonymously(f,`select source_type,source_id,source_match_id,source_segment_id,label,event_group,result,
      cardinal_points::float8 as blue,silver_points::float8 as white from public.legacy_results where edition_id=$1 order by sort_order`,[edition.id]);
    const lines = await published();
    assert.deepEqual(lines,[{source_type:'skills',source_id:p.source_id,source_match_id:null,source_segment_id:null,
      label:'1st · White One · White',event_group:label,result:award ? 'White awarded points' : 'No points awarded',blue:0,white:award}]);
    assert.deepEqual(await snapshot(f,cardTables),untouched);
    const stored = await snapshot(f,[...archiveTables,...skillTables]);
    await upgrade(f);
    assert.deepEqual(await archive(f),edition);
    assert.deepEqual(await published(),lines);
    for (const status of ['complete','archived','live']) {
      await f.as(f.admin,'update public.tournaments set status=$2 where id=$1',[f.cup,status]);
      assert.equal((await f.sheet()).editable,false);
      await assert.rejects(save(),/completed|archived/i);
      await assert.rejects(f.save(kind === 'cradle' ? 'long_drive' : 'cradle',[f.blue],[1]),/completed|archived/i);
      await assert.rejects(f.reopen(receipt.event_id,receipt.revision,'Late correction.'),/completed|archived/i);
    }
    assert.deepEqual(await snapshot(f,[...archiveTables,...skillTables]),stored);
  });
}

test('a legacy no-points closure needs an explicit audited Reopen before it can have a winner', async t => {
  const f = await field(t,56);
  const id = await f.rpc(f.bluePartner,'public.start_skills_contest($1,$2)',[f.cup,'long_drive']);
  const end = () => f.rpc(f.bluePartner,'public.end_skills_without_points($1,$2,1,$3,$4)',[f.cup,id,[0,0,0],'Contest called off.']);
  const closed = await end(), before = await snapshot(f);
  await upgrade(f);
  assert.equal(await end(),closed);
  await assert.rejects(f.save('long_drive',[f.white],[0],{id,rev:closed}),/reopen/i);
  await assert.rejects(f.save('long_drive',[f.white],[0]),/revision|reopen/i);
  await assert.rejects(f.reopen(id,closed,''),/reason/i);
  assert.deepEqual(await snapshot(f),before);
  const next = await f.reopen(id,closed,'Found the recorded winner.');
  assert.deepEqual((await f.sheet()).contests[0].previous_decision,{state:'closed_no_points',counts_for_cup:false,decision_note:'Contest called off.',podium:[]});
  await assert.rejects(archive(f),/pending/i);
  const r = await f.save('long_drive',[f.white],[0],{id,rev:next});
  assert.deepEqual(r,{event_id:id,revision:next+1});
  assert.equal((await f.ledger()).length,1,'an explicit zero is a confirmed placing, not a cancellation');
  const after = await snapshot(f);
  assert.deepEqual(after.skills_contest_audit.filter(a=>a.revision<=closed),before.skills_contest_audit);
});

test('056 upgrade and read-only review preserve a played Cup card, a personal round, an existing archive and a running score sheet', async t => {
  const f = await field(t,56);
  const fields = { tournament_id:f.cup,course_id:f.tee.course_id,name:'Synthetic Singles',session:'Saturday',starts_at:'2027-03-20T13:00:00Z' };
  const nine = { segment_number:1,start_hole:1,end_hole:9,format:'singles',scoring_mode:'net',handicap_allowance:100,
    entry_mode:'individual_scores',point_value:1,players:f.players.slice(0,2) };
  const match = await f.rpc(f.admin,'public.save_match_plan_with_entry_modes($1,$2)',[JSON.stringify(fields),JSON.stringify([nine])]);
  const round = await f.openRound(f.blue,match), practice = await f.openRound(f.white,null);
  await f.saveScores(f.blue,round,[{hole_number:1,gross_score:4}]);
  await f.saveScores(f.white,practice,[{hole_number:1,gross_score:6}]);
  await f.as(f.admin,"select public.correct_hole_score($1,1,'Marker checked the card',5,false)",[round]);
  const archived = await qualify(f,'cradle',f.tournament,f.admin);
  await archived.confirm([2.5,0,1.5]);
  await f.as(f.admin,"insert into public.legacy_editions(edition_year,venue,destination,status,published) values(2099,'Test venue','Test destination','planned',false)");
  const past = await archive(f,f.tournament,f.admin);
  const id = await f.rpc(f.bluePartner,'public.start_skills_contest($1,$2)',[f.cup,'long_drive']);
  const rev = await f.rpc(f.bluePartner,"public.save_skills_entry($1,$2,1,$3,'qualifying',$4,null,null,null)",[f.cup,id,f.white,[251.5]]);

  const protectedTables = [...cardTables,...archiveTables,'tournament_rules'];
  const protectedRows = await snapshot(f,protectedTables), oldSkills = await snapshot(f), oldRead = await f.sheet(f.blue);
  assert.deepEqual(protectedRows.rounds.map(r=>r.id).sort(),[round,practice].sort());
  assert.equal(protectedRows.scores.length,2);
  assert.equal(protectedRows.score_correction_audit.length,1);
  assert.equal(protectedRows.legacy_results.filter(r=>r.edition_id===past.id).length,3);
  await upgrade(f); await upgrade(f);
  assert.deepEqual(await f.sheet(f.blue),{...oldRead,outcome_entry:true});
  assert.deepEqual((await f.sheet()).contests[0].entries,oldRead.contests[0].entries);
  assert.deepEqual(await archive(f,f.tournament,f.admin),past);
  assert.deepEqual(await snapshot(f),oldSkills);
  assert.deepEqual(await snapshot(f,protectedTables),protectedRows);

  await f.save('long_drive',[f.blue],[3.5],{id,rev}); // winner was never a qualifier
  assert.deepEqual((await f.sheet(f.blue)).contests[0].entries,oldRead.contests[0].entries);
  assert.deepEqual(await snapshot(f,protectedTables),protectedRows);
});

test('a pre-052 canonical custom podium and exhibition remain exact historical decisions after 057 and archive replay', async t => {
  const f = await field(t,51), drive = await qualify(f,'long_drive'), cradle = await qualify(f,'cradle');
  await drive.confirm([2.5,0,3]);
  await cradle.confirm([0,0,0],false,'Exhibition only.');
  const edition = await archive(f);
  const dir = new URL('../supabase/migrations/', import.meta.url);
  for (const file of (await readdir(dir)).sort()) if (parseInt(file,10)>51 && parseInt(file,10)<=56) await f.db.exec(await readFile(new URL(file,dir),'utf8'));
  const tables = [...skillTables,...archiveTables], prior = await snapshot(f,tables), player = await f.sheet(f.blue), rows = await f.ledger();
  await upgrade(f); await upgrade(f);
  assert.deepEqual(await f.sheet(f.blue),{...player,outcome_entry:true});
  assert.deepEqual(await f.ledger(),rows);
  assert.deepEqual(await archive(f),edition);
  assert.deepEqual(await snapshot(f,tables),prior);
});
