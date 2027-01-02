import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';

const migration = new URL('../supabase/migrations/066_texas_correction_revision.sql', import.meta.url);
const oldSave = `select public.correct_team_score_entry('texas_scramble_hole',$1,$2,$3,$4,null) as saved`;
const save = `select public.correct_team_score_entry(target_type => 'texas_scramble_hole', target_id => $1,
  target_reason => $2, replacement_gross_score => $3, replacement_tee_shot_player_id => $4,
  replacement_winner => null, expected_revision => $5) as saved`;

async function card(t, size = 2, throughMigration) {
  const f = await createMixedEntryFixture({ throughMigration });
  t.after(() => f.db.close());
  const { db, as, admin, tournament, blue, bluePartner, white, whitePartner, tee } = f;
  const players = [blue, bluePartner, white, whitePartner].slice(0, size);
  await as(admin, "select public.set_tournament_member_role($1,$2,'admin')", [tournament, bluePartner]);
  for (const id of players) {
    if (id === white || id === whitePartner) await as(admin, "select public.set_tournament_member_team($1,$2,'cardinal')", [tournament,id]);
    await as(admin, 'select public.set_tournament_member_handicap($1,$2,0)', [tournament,id]);
  }
  // The disposable DB owner sets up the season; all actual scoring uses the players and organizer.
  await db.query("update public.tournaments set status='live',starts_on='2099-03-19',ends_on='2099-03-21' where id=$1", [tournament]);
  await as(admin, `insert into public.legacy_editions(edition_year,venue,destination,status,published)
    values(2099,'Fixture links','Fixture city','planned',false)`);
  const [{ id: session }] = await as(admin, 'select public.save_texas_scramble_plan($1,$2) id', [
    JSON.stringify({ tournament_id:tournament, name:'Team strokes', session_label:'Morning', starts_at:'2099-03-19T12:00Z',
      course_id:tee.course_id, tee_id:tee.id, start_hole:1, end_hole:18, required_tee_shots:4 }),
    JSON.stringify([{ label:'Blue', side:'cardinal', squad_number:1, player_ids:players }]),
  ]);
  const [{ id: squad, match_id: match }] = await as(blue, 'select id, match_id from public.texas_scramble_squads where session_id=$1', [session]);
  const post = (hole, gross) => as(blue, 'select public.submit_texas_scramble_hole($1,$2,$3,$4) result', [squad,hole,gross,players[(hole-1)%size]]);
  const read = async (actor, hole = 1) => (await as(actor, `select to_jsonb(s) entry from public.texas_scramble_hole_scores s
    where squad_id=$1 and hole_number=$2`,[squad,hole]))[0].entry;
  const snapshot = async () => (await db.query(`select to_jsonb(q) squad, to_jsonb(s) segment, to_jsonb(m) match,
    (select jsonb_agg(h order by h.hole_number) from public.texas_scramble_hole_scores h where h.squad_id=q.id) holes,
    (select jsonb_agg(a order by a.event_sequence) from public.team_score_correction_audit a where a.match_id=m.id) audit,
    (select jsonb_agg(a order by a.event_sequence) from public.match_result_audit a where a.match_id=m.id) results,
    public.get_public_tournament_preview()->'totals' totals
    from public.matches m join public.texas_scramble_squads q on q.match_id=m.id
    join public.match_segments s on s.id=q.segment_id where m.id=$1`,[match])).rows[0];
  const edit = async (actor, row, strokes, driver, why) => (await as(actor, save, [row.id,why,strokes,driver,row.revision]))[0].saved;
  return { ...f, read, post, edit, snapshot };
}

async function finish(f) {
  // Gross 69 on par 72, even allowances. Either driver choice on the first hole meets the minimum.
  for (let h=1; h<=18; h++) await f.post(h, h===1 ? 5 : h<=5 ? 3 : 4);
  const { squad, totals } = await f.snapshot();
  assert.deepEqual([squad.net_score,squad.status,totals.blue],[69,'final',3]);
}

test('a cached Texas editor cannot submit an unversioned driver change against a saved gross', async t => {
  const f=await card(t);
  await finish(f);
  const row=await f.read(f.bluePartner), before=await f.snapshot();
  await assert.rejects(f.as(f.bluePartner,oldSave,[row.id,'Driver only',row.gross_score,f.bluePartner]),/refresh/i);
  assert.deepEqual(await f.snapshot(),before);
});

for (const size of [2,4]) test(`a stale driver edit cannot restore a Cup point on a ${size}-player Texas card`, async t => {
  const f=await card(t,size);
  await finish(f);
  const fresh=await f.read(f.admin), old=await f.read(f.bluePartner);
  assert.deepEqual(fresh,old);
  assert.equal(fresh.revision,1);
  const receipt=await f.edit(f.admin,fresh,6,f.blue,'Checked strokes');
  const after=await f.snapshot();
  assert.deepEqual([receipt.revision,after.squad.net_score,after.segment.point_value,after.totals.blue],[2,70,2,2]);
  assert.deepEqual(after.audit.map(a=>[a.before_value,a.after_value,a.corrected_by]),[[fresh,receipt,f.admin]]);
  for (const revision of [old.revision,0,3,null]) {
    await assert.rejects(f.edit(f.bluePartner,{...old,revision},old.gross_score,f.bluePartner,'Driver only'),/refresh/i);
    assert.deepEqual(await f.snapshot(),after,'a rejected correction must not change the score, result, standings or either audit');
  }
  const second=await f.read(f.bluePartner);
  assert.deepEqual(second,receipt);
  await assert.rejects(f.edit(f.blue,second,6,f.bluePartner,'Not an organizer'),/administrator/i);
  assert.deepEqual(await f.snapshot(),after);
  const credited=await f.edit(f.bluePartner,second,second.gross_score,f.bluePartner,'Verified drive');
  assert.deepEqual([credited.revision,credited.gross_score,credited.tee_shot_player_id,credited.submitted_by],[3,6,f.bluePartner,f.blue]);
  const corrected=await f.snapshot();
  assert.deepEqual(corrected.totals,after.totals);
  assert.deepEqual(corrected.holes.slice(1),after.holes.slice(1));
  assert.deepEqual(corrected.audit.map(a=>[a.before_value,a.after_value,a.corrected_by]),
    [[fresh,receipt,f.admin],[receipt,credited,f.bluePartner]]);
  await assert.rejects(f.edit(f.admin,second,7,f.blue,'Old driver'),e=>e.code==='HC066');
  assert.deepEqual(await f.snapshot(),corrected);
  const [{ published }]=await f.as(f.admin,'select (public.complete_tournament_archive($1)).published',[f.tournament]);
  assert.equal(published,true);
  const closed=await f.snapshot();
  await assert.rejects(f.edit(f.admin,credited,5,f.blue,'Too late'),/completed|archived/i);
  assert.deepEqual(await f.snapshot(),closed);
});

test('a linked archive blocks a current Texas revision and hole winners after a reset to live', async t => {
  const f = await card(t, 2, 67);
  await finish(f);
  await f.edit(f.admin, await f.read(f.admin), 6, f.blue, 'Checked strokes');
  const held = await f.read(f.bluePartner);
  const [{ id: match }] = await f.as(f.admin, 'select public.save_match_plan_with_entry_modes($1,$2) id', [
    JSON.stringify({ tournament_id:f.tournament, course_id:f.tee.course_id, name:'Singles', session:'Morning', starts_at:'2099-03-20T12:00Z' }),
    JSON.stringify([{ segment_number:1, start_hole:1, end_hole:18, format:'singles', scoring_mode:'gross',
      entry_mode:'hole_outcomes', point_value:1, players:f.players.slice(0,2) }]),
  ]);
  const [{ id: segment }] = await f.as(f.blue, 'select id from public.match_segments where match_id=$1', [match]);
  for (let h = 1; h <= 18; h++) await f.saveOutcome(f.blue, segment, h, 'halved');
  await f.as(f.admin, 'select public.complete_tournament_archive($1)', [f.tournament]);
  assert.deepEqual(await f.as(f.admin, `update public.tournaments set status='live'
    where id=$1 and status='complete' returning status`, [f.tournament]), [{ status:'live' }]);

  const state = async () => ({
    texas: await f.snapshot(),
    ...(await f.db.query(`select to_jsonb(e) edition, to_jsonb(m) match, to_jsonb(s) segment,
      (select jsonb_agg(o order by o.hole_number) from public.match_hole_outcomes o where o.segment_id=s.id) outcomes,
      (select jsonb_agg(a order by a.event_sequence) from public.team_score_correction_audit a where a.match_id=m.id) audit,
      (select jsonb_agg(a order by a.event_sequence) from public.match_result_audit a where a.match_id=m.id) results,
      (select jsonb_agg(l order by l.sort_order) from public.competition_archive_lines l where l.tournament_id=m.tournament_id) ledger,
      (select jsonb_agg(r order by r.sort_order) from public.legacy_results r where r.edition_id=e.id) archived
      from public.matches m join public.match_segments s on s.match_id=m.id
      join public.legacy_editions e on e.source_tournament_id=m.tournament_id where s.id=$1`, [segment])).rows[0],
  });
  const before = await state();
  assert.deepEqual(before.texas.holes[0], held);
  assert.deepEqual([before.edition.source_tournament_id, before.edition.published, held.revision], [f.tournament, true, 2]);
  const { squad, segment: texas, totals } = before.texas;
  assert.deepEqual([squad.net_score, squad.points, texas.point_value, totals.blue, totals.white], [70, 2, 2, 2.5, 0.5]);
  for (const rows of [before.ledger, before.archived]) {
    assert.deepEqual(rows.map(r => [r.source_segment_id, r.cardinal_points, r.silver_points]), [[texas.id, 2, 0], [segment, 0.5, 0.5]]);
  }
  const refused = async (attempt, label) => {
    await assert.rejects(attempt, { code:'P0001', message:'Cannot correct team scores for a completed or archived tournament' }, label);
    assert.deepEqual(await state(), before, label);
  };
  await refused(f.edit(f.bluePartner, held, 5, f.blue, 'Checked card'), 'current-revision Texas');
  await refused(f.as(f.admin, oldSave, [held.id, 'Checked card', 5, f.blue]), 'unversioned Texas');
  const winner = before.outcomes[0].id;
  await refused(f.as(f.admin, `select public.correct_team_score_entry('match_hole_outcome',$1,'Late winner',null,null,'silver')`,
    [winner]), 'six-argument hole winner');
  await refused(f.as(f.bluePartner, `select public.correct_team_score_entry('match_hole_outcome',$1,'Late winner',null,null,'silver',null)`,
    [winner]), 'seven-argument hole winner');
});

test('066 rejects a revision-aware writer missing the archive link guard on replay', async t => {
  const { db } = await createMixedEntryFixture({ throughMigration: 67 });
  t.after(() => db.close());
  const [{ ddl }] = (await db.query(`select pg_get_functiondef(
    'public.correct_team_score_entry(text,uuid,text,integer,uuid,text,integer)'::regprocedure) ddl`)).rows;
  // Retain the revision check and owner but compare against the wrong edition key.
  await db.exec(ddl.replace('source_tournament_id', 'id'));
  await assert.rejects(db.exec(await readFile(migration, 'utf8')), /Unexpected revision-aware correction definition/);
  await db.exec('rollback');
});

test('upgrading populated 065 preserves shared holes and audit history, then versions live edits independently',async t=>{
  const f=await card(t,2,65);
  await f.post(1,5); await f.post(2,4);
  const original=await f.read(f.admin);
  await f.as(f.admin,oldSave,[original.id,'Before upgrade',6,f.blue]);
  const before=await f.snapshot(), sql=await readFile(migration,'utf8');
  // As in a hosted push, the installer's role is disposable. No dependency may follow it.
  await f.db.exec('create role release_installer nologin; grant postgres to release_installer; set role release_installer');
  await f.db.exec(sql);
  await f.db.exec('reset role; drop role release_installer');
  const upgraded=await f.snapshot();
  assert.deepEqual(upgraded,{...before,holes:before.holes.map(h=>({...h,revision:1}))});
  const first=await f.read(f.bluePartner), second=await f.read(f.bluePartner,2);
  await assert.rejects(f.as(f.admin,oldSave,[original.id,'Old tab',5,f.bluePartner]),/refresh/i);
  assert.deepEqual(await f.snapshot(),upgraded);
  const drive=await f.edit(f.bluePartner,first,6,f.bluePartner,'Drive checked');
  assert.equal(drive.revision,2);
  const other=await f.edit(f.bluePartner,second,3,f.bluePartner,'Second hole');
  assert.equal(other.revision,2);
  const current=await f.snapshot();
  await assert.rejects(f.edit(f.admin, first, 7, f.blue, 'Older revision'), e => e.code === 'HC066');
  assert.deepEqual(await f.snapshot(), current);
  await f.db.exec(sql);
  assert.deepEqual(await f.snapshot(),current);
  const [{allowed,anon,same_owner}]=(await f.db.query(`select has_function_privilege('authenticated', v.oid,'execute') allowed,
    has_function_privilege('anon',v.oid,'execute') anon, v.proowner=old.proowner same_owner from pg_proc v, pg_proc old
    where v.oid='public.correct_team_score_entry(text,uuid,text,integer,uuid,text,integer)'::regprocedure
    and old.oid='public.correct_team_score_entry(text,uuid,text,integer,uuid,text)'::regprocedure`)).rows;
  assert.deepEqual([allowed,anon,same_owner],[true,false,true]);
  const [{direct, service, signatures}] = (await f.db.query(`select
    has_column_privilege('authenticated','public.texas_scramble_hole_scores','revision','update') direct,
    has_function_privilege('service_role','public.correct_team_score_entry(text,uuid,text,integer,uuid,text,integer)','execute') service,
    (select count(*)::int from pg_proc where pronamespace='public'::regnamespace and proname='correct_team_score_entry') signatures`)).rows;
  assert.deepEqual([direct, service, signatures], [false, false, 2]);
});
