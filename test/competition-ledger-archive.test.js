import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyLedger, edition, event, first, ledgerFixture, preview, result, totals } from '../scripts/e2e/competition-ledger-fixture.mjs';

const planned = async (f, year) => (await first(f.db, `insert into public.legacy_editions(edition_year,venue,destination,status,published,story)
  values ($1,'Test venue','Test destination','planned',false,'Keep this story') returning id`, [year])).id;
const archive = async (f, user, id) => (await f.as(user, 'select to_jsonb(public.complete_tournament_archive($1)) as edition', [id]))[0].edition;
const snapshot = async (db, id) => (await first(db, `select to_jsonb(e) as edition, (select coalesce(jsonb_agg(r order by r.sort_order,r.id),'[]')
  from public.legacy_results r where r.edition_id=e.id) as rows from public.legacy_editions e where e.id=$1`, [id]));

test('pending results block publication; a corrected extra-only Cup publishes each award and replays without writes', async t => {
  const f = await ledgerFixture();
  t.after(() => f.db.close());
  const id = await edition(f, 2095), editionId = await planned(f, 2095);
  await applyLedger(f.db);
  await assert.rejects(archive(f, f.white, id), /no tournament matches/i);
  const before = await snapshot(f.db, editionId);
  await event(f.db, 'pair_scramble', id, true);
  const skills = await event(f.db, 'skills', id, false);
  const longLabel = 'Back 9: ' + ['A'.repeat(65), 'B'.repeat(65)].join(' & ') + ' vs ' + ['C'.repeat(65), 'D'.repeat(65)].join(' & ');
  const front = await result(f.db, 'pair_scramble', id, 11, 'Friday pairs', 'Front 9: Ash & Jay vs Kai & Val', 1, 0);
  const back = await result(f.db, 'pair_scramble', id, 12, 'Friday pairs', longLabel, 0.5, 0.5);
  await assert.rejects(archive(f, f.white, id), /pending|unfinished/i);
  assert.deepEqual(await snapshot(f.db, editionId), before);
  assert.equal((await first(f.db, 'select status from public.tournaments where id=$1', [id])).status, 'live');
  await assert.rejects(archive(f, f.blue, id), /administrator/i);
  await f.db.query('update ledger_test.pair_scramble_cup_rows set blue_points=0,white_points=1 where source_id=$1', [front]);
  await f.db.query('update ledger_test.skills_cup_events set finished=true where event_id=$1', [skills]);
  const winners = [];
  for (const [rank, name, blue, white] of [[1,'First: Lin',0,3],[2,'Second: Jo',2,0],[3,'Third: Rae',0,1]]) {
    winners.push(await result(f.db, 'skills', id, rank, 'Long drive', name, blue, white));
  }
  assert.deepEqual(await totals(f, f.blue, id), { blue:2.5, white:5.5, event_count:2, pending_count:0 });
  assert.deepEqual((await preview(f.db)).totals, { blue:2.5, white:5.5, target:null });
  const saved = await archive(f, f.white, id);
  assert.deepEqual([saved.id,saved.source_tournament_id,saved.published,saved.status,saved.score_confidence,saved.story,
    saved.winner_name,saved.runner_up_name,saved.final_score,saved.expected_points,saved.cardinal_total,saved.silver_total],
    [editionId,id,true,'completed','confirmed','Keep this story','White','Blue','Blue 2.5 - White 5.5',8,2.5,5.5]);
  const after = await snapshot(f.db, editionId);
  assert.deepEqual(after.edition, saved);
  assert.deepEqual(after.rows.map(r => [r.source_type,r.source_id,r.source_display_order,r.event_group,r.label,r.points_available,r.cardinal_points,r.silver_points]), [
    ['pair_scramble',front,11,'Friday pairs','Front 9: Ash & Jay vs Kai & Val',1,0,1],
    ['pair_scramble',back,12,'Friday pairs',longLabel,1,0.5,0.5],
    ['skills',winners[0],1,'Long drive','First: Lin',3,0,3],
    ['skills',winners[1],2,'Long drive','Second: Jo',2,2,0],
    ['skills',winners[2],3,'Long drive','Third: Rae',1,0,1],
  ]);
  assert.ok(after.rows.every(r => r.public_visible && r.confidence === 'confirmed' && r.source_match_id === null && r.source_segment_id === null));
  assert.equal((await first(f.db, 'select count(*)::int as n from public.matches where tournament_id=$1',[id])).n, 0);
  assert.equal((await first(f.db, 'select count(*)::int as n from public.rounds')).n, 0);
  assert.deepEqual(await archive(f,f.admin,id), saved);
  assert.deepEqual(await snapshot(f.db, editionId), after, 'no result IDs or timestamps changed on replay');

  // Deliberately change ONLY disposable provider inputs, not the protected archive.
  // The totals still reconcile when front/back allocations are exchanged.
  await f.db.query(`update ledger_test.pair_scramble_cup_rows
    set blue_points=case when source_id=$1 then 0.5 else 0 end, white_points=case when source_id=$1 then 0.5 else 1 end
    where tournament_id=$2`, [front,id]);
  await assert.rejects(archive(f, f.white, id), /drift/i);
  await f.db.query(`update ledger_test.pair_scramble_cup_rows
    set blue_points=case when source_id=$1 then 0 else 0.5 end, white_points=case when source_id=$1 then 1 else 0.5 end
    where tournament_id=$2`, [front,id]);
  await f.db.query("update ledger_test.skills_cup_rows set result_label='Different entrant' where source_id=$1", [winners[0]]);
  await assert.rejects(archive(f, f.white, id), /drift/i);
  await f.db.query("update ledger_test.skills_cup_rows set result_label='First: Lin', display_order=0 where source_id=$1", [winners[0]]);
  await assert.rejects(archive(f, f.white, id), /drift/i, 'original order matters even when relative rank is unchanged');
  await f.db.query('update ledger_test.skills_cup_rows set display_order=1 where source_id=$1', [winners[0]]);
  const unexpected = await result(f.db,'skills',id,4,'Other contest','Zero but unexpected',0,0);
  await assert.rejects(archive(f, f.white, id), /drift/i);
  await f.db.query('delete from ledger_test.skills_cup_rows where source_id=$1', [unexpected]);
  assert.deepEqual(await archive(f,f.white,id), saved);
  assert.deepEqual(await snapshot(f.db, editionId), after);
});

test('typed archive provenance cannot be forged, moved, changed or deleted by an administrator', async t => {
  const f = await ledgerFixture();
  t.after(() => f.db.close());
  const id = await edition(f, 2095), editionId = await planned(f, 2095), unrelated = await planned(f, 2094);
  await applyLedger(f.db);
  await event(f.db, 'skills', id, true);
  const award = await result(f.db, 'skills', id, 1, 'Putting', 'First: Ali', 1, 0);
  const insert = `insert into public.legacy_results(edition_id,label,result,source_type,source_id,source_display_order)
    values($1,'Spoof','Spoof','skills',$2,1)`;
  await assert.rejects(f.as(f.admin, insert, [unrelated,award]), /provenance|completion|generated/i);
  await assert.rejects(f.as(f.admin, insert, [editionId,award]), /provenance|completion|generated/i);
  const [{ id: manual }] = await f.as(f.admin, "insert into public.legacy_results(edition_id,label,result) values($1,'Manual','Result') returning id", [unrelated]);
  await assert.rejects(f.as(f.admin,"update public.legacy_results set source_type='skills',source_id=$2,source_display_order=1 where id=$1", [manual,award]), /provenance|completion|generated/i);
  await archive(f, f.white, id);
  const original = await snapshot(f.db, editionId), rowId = original.rows[0].id;
  for (const [sql,args] of [
    ['update public.legacy_results set edition_id=$2 where id=$1',[rowId,unrelated]],
    ["update public.legacy_results set label='Replacement' where id=$1",[rowId]],
    ['delete from public.legacy_results where id=$1',[rowId]],
    ["insert into public.legacy_results(edition_id,label,result) values ($1,'Extra','Forged')",[editionId]],
  ]) await assert.rejects(f.as(f.admin,sql,args), /generated|immutable/i);
  // Even a direct SQL session with a valid organizer JWT cannot forge the write context.
  await assert.rejects(f.db.transaction(async tx => {
    await tx.exec('set local role authenticated');
    await tx.query("select set_config('request.jwt.claim.sub',$1,true),set_config('app.completing_tournament_archive',$2,true)", [f.admin,id]);
    await tx.query("insert into public.legacy_results(edition_id,label,result) values ($1,'Extra','Forged')", [editionId]);
  }), /generated|completion|provenance/i);
  assert.deepEqual(await snapshot(f.db, editionId), original);
  assert.equal((await snapshot(f.db, unrelated)).rows.length, 1);
});

test('manual history/edition conflicts fail atomically; publication and replay hold the correction lock', async t => {
  const f = await ledgerFixture();
  t.after(() => f.db.close());
  await applyLedger(f.db);
  const a = await edition(f,2093), b = await edition(f,2093,'open');
  await event(f.db,'skills',a,true);
  await result(f.db,'skills',a,1,'Putting','1st: Sam',1,0);
  await event(f.db,'skills',b,true);
  await result(f.db,'skills',b,1,'Another contest','1st: Lee',0,1);
  await assert.rejects(archive(f,f.white,a), /planned Past Trips edition/i);
  const editionId = await planned(f,2093);
  const [{id:manual}] = await f.as(f.admin,"insert into public.legacy_results(edition_id,label,result) values ($1,'Recorded history','Manual') returning id",[editionId]);
  const manualState = await snapshot(f.db,editionId);
  await assert.rejects(archive(f,f.white,a), /conflict/i);
  assert.deepEqual(await snapshot(f.db,editionId),manualState);
  await f.as(f.admin,'delete from public.legacy_results where id=$1',[manual]);
  const match = await first(f.db,`insert into public.matches(tournament_id,name,session,format,scoring_mode,status)
    values ($1,'Unplayed Singles','Morning','singles','gross','scheduled') returning id`,[a]);
  await assert.rejects(archive(f,f.white,a), /every tournament match/i);
  assert.equal((await snapshot(f.db,editionId)).rows.length,0);
  await f.db.query('delete from public.matches where id=$1',[match.id]);
  async function completeUnderLock() {
    return f.db.transaction(async tx => {
      await tx.exec('set local role authenticated');
      await tx.query("select set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','authenticated',true)",[f.white]);
      const saved = await first(tx,'select to_jsonb(public.complete_tournament_archive($1)) as edition',[a]);
      assert.deepEqual(await first(tx,`select exists(select 1 from pg_catalog.pg_locks
        where pid=pg_backend_pid() and locktype='advisory' and granted and mode='ExclusiveLock' and objsubid=1
          and ((classid::bigint << 32) | objid::bigint)=hashtextextended($1::text,0)) as locked`,[a]), {locked:true});
      return saved.edition;
    });
  }
  const saved = await completeUnderLock();
  assert.deepEqual(await completeUnderLock(),saved);
  await assert.rejects(archive(f,f.admin,b), /conflict/i);
  assert.equal((await first(f.db,'select status from public.tournaments where id=$1',[b])).status,'open');
  assert.deepEqual((await snapshot(f.db,editionId)).edition,saved);
  // Even if a broken provider moves a published source (rather than duplicating
  // it in both views), the immutable receipt must not be re-used by another edition.
  await f.db.query('delete from ledger_test.skills_cup_rows where tournament_id=$1',[b]);
  await f.db.query('update ledger_test.skills_cup_rows set tournament_id=$2 where tournament_id=$1',[a,b]);
  await assert.rejects(totals(f,f.admin,b), /ledger|conflict/i);
});
