import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';
import { applyLedger, event, first, ledgerFixture, playExistingFormats, preview, result, totals } from '../scripts/e2e/competition-ledger-fixture.mjs';

test('046 requires the installed providers; a combined checkout upgrades their real empty feeds untouched', async t => {
  const files = await readdir(new URL('../supabase/migrations/', import.meta.url));
  const f = await createMixedEntryFixture({ throughMigration: 45 });
  t.after(() => f.db.close());
  const haveProviders = ['044_', '045_'].every(prefix => files.some(file => file.startsWith(prefix)));
  if (!haveProviders) {
    await assert.rejects(applyLedger(f.db), /relation .*_cup_(rows|events).* does not exist/i);
    await f.db.exec('rollback');
    assert.deepEqual(await first(f.db,"select to_regprocedure('public.get_competition_totals(uuid)') as rpc"), {rpc:null});
    return;
  }
  // Never create a provider view or a result with this full-chain fixture.
  const before = await storedData(f.db), beforePublic = await preview(f.db);
  assert.ok(['pair_scramble_cup_events','pair_scramble_cup_rows','skills_cup_events','skills_cup_rows'].every(name => before[name].length === 0));
  await applyLedger(f.db);
  await applyLedger(f.db);
  assert.deepEqual(await storedData(f.db),before);
  assert.deepEqual(await preview(f.db),beforePublic);
  assert.deepEqual(await totals(f,f.blue,f.tournament),{blue:0,white:0,event_count:0,pending_count:0});
});

const planEdition = async f => (await first(f.db, `insert into public.legacy_editions(edition_year,venue,destination,status,published)
  values (2099,'Test venue','Test destination','planned',false) returning id`)).id;
const archive = async f => (await f.as(f.admin,'select to_jsonb(public.complete_tournament_archive($1)) as edition',[f.tournament]))[0].edition;
async function storedData(db) {
  const data = {};
  for (const table of ['tournaments','tournament_events','matches','match_segments','match_segment_players','rounds','scores',
    'match_hole_outcomes','texas_scramble_squads','texas_scramble_hole_scores','match_result_audit','legacy_editions','legacy_results','legacy_photos',
    'pair_scramble_cup_events','pair_scramble_cup_rows','skills_cup_events','skills_cup_rows']) {
    // Ignore only the newly added, nullable result columns when comparing a 042 DB.
    const projection = table === 'legacy_results' ? "to_jsonb(r) - array['source_type','source_id','source_display_order']" : 'to_jsonb(r)';
    data[table] = (await db.query(`select ${projection} as value from public.${table} r order by ${projection}`)).rows.map(r => r.value);
  }
  return data;
}

test('schema-only upgrade twice preserves all seeded history, old generated editions, real scores and their audits', async t => {
  const f = await ledgerFixture();
  t.after(() => f.db.close());
  await playExistingFormats(f);
  await planEdition(f);
  const baseline = await preview(f.db);
  assert.deepEqual(baseline.totals, {blue:1.5,white:2.5,target:null});
  const previous = await archive(f); // Runs the released 041 RPC, before 046 exists.
  const original = await storedData(f.db);
  assert.ok(original.legacy_results.length > 3 && original.legacy_editions.length > 1, 'includes manual historical editions');
  assert.equal(original.rounds.length,2);
  assert.equal(original.scores.length,18);
  assert.ok(original.match_result_audit.length >= 3);
  await applyLedger(f.db);
  await applyLedger(f.db);
  assert.deepEqual(await storedData(f.db), original);
  assert.deepEqual(await archive(f), previous);
  assert.deepEqual(await storedData(f.db), original, 'replay must be read-only, down to timestamps and audit IDs');
  assert.deepEqual(await first(f.db,`select count(*)::int as rows from public.legacy_results where source_type is not null
    or source_id is not null or source_display_order is not null`), {rows:0});
  await f.db.query("update public.profiles set display_name='New profile name' where id=$1",[f.blue]);
  assert.deepEqual(await archive(f), previous, 'historic edition names remain snapshots, as in 041');
});

test('replay fails closed on a previously mispublished segment even when every archived point still reconciles', async t => {
  const f = await ledgerFixture();
  t.after(() => f.db.close());
  await playExistingFormats(f);
  await planEdition(f);
  // Model an already-drifted 041 archive in this disposable DB. Do not alter or
  // disable an existing guard, or provide a way to rewrite the historical row.
  await f.db.exec(`create function ledger_test.hide_old_result() returns trigger language plpgsql as $$
      begin new.public_visible := false; return new; end $$;
    create trigger zz_disposable_bad_publication before insert on public.legacy_results
      for each row execute function ledger_test.hide_old_result()`);
  const previous = await archive(f);
  await f.db.exec('drop trigger zz_disposable_bad_publication on public.legacy_results');
  await applyLedger(f.db);
  await assert.rejects(archive(f), /drift/i);
  assert.deepEqual(await first(f.db,'select to_jsonb(e) as edition from public.legacy_editions e where id=$1',[previous.id]),{edition:previous});
  assert.deepEqual(await first(f.db,'select count(*)::int as hidden from public.legacy_results where edition_id=$1 and not public_visible',[previous.id]),{hidden:3});
});

test('real Singles and Texas combine with corrected pairs/skills, without being counted in the extras RPC', async t => {
  const f = await ledgerFixture();
  t.after(() => f.db.close());
  const {ordinary,texas} = await playExistingFormats(f);
  const before = await preview(f.db);
  const editionId = await planEdition(f);
  await applyLedger(f.db);
  assert.deepEqual(await preview(f.db), before);
  await event(f.db,'pair_scramble',f.tournament,true);
  const front = await result(f.db,'pair_scramble',f.tournament,1,'Pairs','Front 9: Flo & Cy vs Ren & Bev',0.5,0.5);
  const back = await result(f.db,'pair_scramble',f.tournament,2,'Pairs','Back 9: Flo & Cy vs Ren & Bev',1,0);
  const skills = await event(f.db,'skills',f.tournament,false);
  await assert.rejects(archive(f), /pending|unfinished/i);
  assert.equal((await first(f.db,'select count(*)::int as n from public.legacy_results where edition_id=$1',[editionId])).n,0);
  await f.db.query('update ledger_test.skills_cup_events set finished=true where event_id=$1',[skills]);
  const firstPlace = await result(f.db,'skills',f.tournament,1,'Putting','1st: Asa',0,3);
  const second = await result(f.db,'skills',f.tournament,2,'Putting','2nd: Bex',2,0);
  const third = await result(f.db,'skills',f.tournament,3,'Putting','3rd: Ken',1,0);
  assert.deepEqual(await totals(f,f.blue,f.tournament),{blue:4.5,white:3.5,event_count:2,pending_count:0});
  // Correct the named entrant in place. All four sources together produce an exact tie.
  await f.db.query("update ledger_test.skills_cup_rows set result_label='1st: Final entrant' where source_id=$1", [firstPlace]);
  assert.deepEqual(await preview(f.db),{...before,totals:{...before.totals,blue:6,white:6}});
  const state = await archive(f);
  assert.deepEqual([state.id,state.expected_points,state.cardinal_total,state.silver_total,state.winner_name,state.runner_up_name,state.final_score],
    [editionId,12,6,6,null,null,'Blue 6 - White 6']);
  const published = async () => f.db.transaction(async tx => {
    await tx.exec('set local role anon');
    return (await tx.query(`select source_match_id, source_segment_id, source_type,source_id,label,format_label,cardinal_points::float8 as blue,
      silver_points::float8 as white from public.legacy_results where edition_id=$1 order by sort_order`, [editionId])).rows;
  });
  const lines = await published();
  assert.deepEqual(lines.map(r => [r.source_segment_id,r.source_id,r.blue,r.white]), [
    [ordinary.individual.id,null,0.5,0.5],[ordinary.outcome.id,null,0,2],[texas.segment_id,null,1,0],
    [null,front,0.5,0.5],[null,back,1,0],[null,firstPlace,0,3],[null,second,2,0],[null,third,1,0],
  ]);
  assert.equal(lines[2].source_match_id,texas.match_id);
  assert.match(lines[2].format_label,/2-player Texas Scramble/);
  assert.deepEqual(lines.map(l => l.source_type),[null,null,null,'pair_scramble','pair_scramble','skills','skills','skills']);
  assert.equal(lines[5].label,'1st: Final entrant');
  assert.deepEqual(await archive(f),state);
  assert.deepEqual(await published(),lines);
  assert.deepEqual(await first(f.db,`select (select count(*)::int from public.matches where tournament_id=$1) as matches,
    (select count(*)::int from public.rounds) as rounds,(select count(*)::int from public.official_round_statistics) as stats`,[f.tournament]),
    {matches:2,rounds:2,stats:2});
});
