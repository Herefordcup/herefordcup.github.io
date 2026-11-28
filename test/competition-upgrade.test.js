import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';

// Snapshot the *old* column set: a nullable new provenance column is valid, a
// rewrite of any existing score, team, timestamp, archive or queued email is not.
const names = async db => (await db.query(`select table_name as name from information_schema.tables
  where table_schema='public' and table_type='BASE TABLE' order by table_name`)).rows.map(x => x.name);
const quote = name => '"' + name.replaceAll('"', '""') + '"';
async function snapshot(db, tables) {
  const out = {};
  for (const [table, columns] of Object.entries(tables)) {
    out[table] = (await db.query(`select count(*)::int as records, md5(coalesce(jsonb_agg(to_jsonb(q) order by to_jsonb(q))::text,'[]')) as digest
      from (select ${columns.map(quote).join(',')} from public.${quote(table)}) q`)).rows[0];
  }
  return out;
}

test('populated 042 → competition release preserves every prior row, seeded schedule and already-published archive replay', { timeout: 90000 }, async t => {
  const f = await createMixedEntryFixture({ throughMigration: 42 });
  t.after(() => f.db.close());
  const { db } = f;
  await db.query(`update public.tournaments set starts_on='2099-03-20',ends_on='2099-03-21' where id=$1`, [f.tournament]);
  await f.as(f.admin, "insert into public.legacy_editions(edition_year,venue,destination,status,published) values(2099,'Fixture venue','Fixture destination','planned',false)");
  const { id } = await f.plan({ backMode: 'individual_scores', outcomeFormat: 'singles' });
  const scores = Array.from({ length: 18 }, (_, i) => ({ hole_number: i+1, gross_score: 4 }));
  const round = await f.openRound(f.blue, id);
  await f.saveScores(f.blue, round, scores);
  await f.saveScores(f.white, await f.openRound(f.white, id), scores);
  await f.as(f.admin, "select public.correct_hole_score($1,1,'Verified synthetic score',3)", [round]);
  await f.complete(f.white, id);
  await f.as(f.admin, 'select public.complete_tournament_archive($1)', [f.tournament]);
  const { rows: [{ id: other }] } = await db.query(`insert into public.tournaments(name,slug,edition_year,status,starts_on,ends_on,created_by)
    values('Open upgrade fixture','upgrade-open-fixture',2098,'open','2098-04-04','2098-04-05',$1) returning id`, [f.admin]);
  await db.query(`insert into public.tournament_events(tournament_id,title,starts_at) values($1,'Existing itinerary','2098-04-04T15:00:00Z')`,[other]);
  const preview = async () => (await db.query('select public.get_public_tournament_preview() as preview')).rows[0].preview;
  const oldPreview = await preview();
  assert.equal(oldPreview.tournament.editionYear,2098);
  const columns = {};
  for (const table of await names(db)) columns[table] = (await db.query(`select column_name from information_schema.columns
    where table_schema='public' and table_name=$1 order by ordinal_position`, [table])).rows.map(r => r.column_name);
  const before = await snapshot(db, columns);
  assert.ok(before.scores.records >= 36 && before.score_correction_audit.records > 0 && before.legacy_results.records > 0);
  const folder = new URL('../supabase/migrations/', import.meta.url);
  const pending = (await readdir(folder)).filter(f => /^(043|044|045|046)_.*\.sql$/.test(f)).sort();
  assert.deepEqual(pending.map(f => f.slice(0,3)), ['043','044','045','046'], 'apply each approved feature and its shared ledger exactly once');
  for (const path of pending) await db.exec(await readFile(new URL(path, folder), 'utf8'));
  assert.deepEqual(await snapshot(db, columns), before);
  assert.deepEqual(await preview(), oldPreview);
  for (const table of (await names(db)).filter(t => !Object.hasOwn(columns,t))) {
    assert.equal((await db.query(`select count(*)::int as count from public.${quote(table)}`)).rows[0].count,0,`No seeded records in ${table}`);
  }
  const result = await f.as(f.admin, 'select public.get_competition_totals($1) as extra',[other]);
  assert.deepEqual([result[0].extra.blue,result[0].extra.white,result[0].extra.event_count,result[0].extra.pending_count],[0,0,0,0]);
  await f.as(f.admin, 'select public.complete_tournament_archive($1)', [f.tournament]);
  assert.deepEqual(await snapshot(db, columns), before, 'a previously published edition is a read-only replay');
});
