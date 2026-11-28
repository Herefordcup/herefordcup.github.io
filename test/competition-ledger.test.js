import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyLedger, edition, event, first, ledgerFixture, preview, result, totals } from '../scripts/e2e/competition-ledger-fixture.mjs';

test('approved members get just their edition’s confirmed extras and started/pending counts', async t => {
  const f = await ledgerFixture();
  t.after(() => f.db.close());
  const a = await edition(f, 2097), b = await edition(f, 2096, 'open');
  await event(f.db, 'pair_scramble', a, true);
  await event(f.db, 'skills', a, false);
  await result(f.db, 'pair_scramble', a, 1, 'Morning pairs', 'Front 9: Alex & Kim vs Sam & Terry', 0.5, 0.5);
  await result(f.db, 'pair_scramble', a, 2, 'Morning pairs', 'Back 9: Alex & Kim vs Sam & Terry', 0, 1);
  await event(f.db, 'skills', b, true);
  await result(f.db, 'skills', b, 1, 'An unrelated contest', 'First: someone else', 9, 0);
  await applyLedger(f.db);
  const expected = { blue: 0.5, white: 1.5, event_count: 2, pending_count: 1 };
  assert.deepEqual(await totals(f, f.blue, a), expected);
  assert.deepEqual(await totals(f, f.white, a), expected, 'edition organizer');
  assert.deepEqual(await totals(f, f.admin, a), expected, 'platform administrator');
  assert.deepEqual(await totals(f, f.blue, f.tournament), { blue: 0, white: 0, event_count: 0, pending_count: 0 });
  await assert.rejects(totals(f, f.whitePartner, a), /access|permission/i);
  await f.db.query('delete from public.tournament_memberships where tournament_id=$1 and user_id=$2', [b, f.blue]);
  await assert.rejects(totals(f, f.blue, b), /access|permission/i);
  await assert.rejects(f.db.transaction(async tx => {
    await tx.exec('set local role anon');
    await first(tx, 'select public.get_competition_totals($1)', [a]);
  }), /permission denied/i);
});

test('anonymous preview changes only the two scores of the selected public edition', async t => {
  const f = await ledgerFixture();
  t.after(() => f.db.close());
  const selected = await edition(f, 2097), other = await edition(f, 2096, 'open');
  await f.db.query(`insert into public.tournament_events(tournament_id,title,starts_at,notes,time_precision,public_details)
    values ($1,'Itinerary','2097-04-10 13:00Z','Member-only detail','approximate','Public detail')`, [selected]);
  const baseline = await preview(f.db);
  assert.equal(baseline.tournament.editionYear, 2097);
  assert.equal(baseline.events[0].publicDetails, 'Public detail');
  assert.equal(baseline.events[0].timePrecision, 'approximate');
  assert.ok(!JSON.stringify(baseline).includes('Member-only detail'));
  await applyLedger(f.db);
  assert.deepEqual(await preview(f.db), baseline);
  await event(f.db, 'skills', other, true);
  await result(f.db, 'skills', other, 1, 'Unselected event', 'Unselected result', 99, 99);
  await event(f.db, 'skills', selected, false);
  assert.deepEqual(await preview(f.db), baseline, 'pending events and other editions are not earned points');
  await event(f.db, 'pair_scramble', selected, true);
  await result(f.db, 'pair_scramble', selected, 1, 'Not in public feed', 'Private result label', 0.5, 0.5);
  await result(f.db, 'pair_scramble', selected, 2, 'Not in public feed', 'Private names', 1, 0);
  assert.deepEqual(await preview(f.db), { ...baseline, totals: { ...baseline.totals, blue: 1.5, white: 0.5 } });
  await f.db.query("update public.tournaments set status='archived' where id=$1", [other]);
  await f.db.query("update public.tournaments set status='setup' where id=$1", [selected]);
  assert.deepEqual((await preview(f.db)).totals, baseline.totals, 'setup standings stay unpublished');
  await f.db.query("update public.tournaments set status='archived' where id=$1", [selected]);
  assert.equal(await preview(f.db), null, 'no eligible edition remains');
});

test('two identical public tournament headings cannot mix their itinerary and Cup score', async t => {
  const f = await ledgerFixture();
  t.after(() => f.db.close());
  await applyLedger(f.db);
  for (const [title,blue,white] of [['Itinerary A',1,0],['Itinerary B',0,2]]) {
    const id = await edition(f,2092,'live','Same name and dates');
    await f.db.query("insert into public.tournament_events(tournament_id,title,starts_at) values ($1,$2,'2092-04-10 15:00Z')",[id,title]);
    await event(f.db,'skills',id,true);
    await result(f.db,'skills',id,1,'Putting','1st: Sam',blue,white);
  }
  const selected = await preview(f.db);
  assert.equal(selected.events.length,1);
  const expected = new Map([['Itinerary A',[1,0]],['Itinerary B',[0,2]]]);
  assert.deepEqual([selected.totals.blue,selected.totals.white],expected.get(selected.events[0].title));
});

test('bad or duplicated source facts fail closed rather than hiding or doubling an award', async t => {
  const f = await ledgerFixture();
  t.after(() => f.db.close());
  const a = await edition(f,2097), b = await edition(f,2096,'open');
  await applyLedger(f.db);
  const ev = await event(f.db,'skills',a,true);
  await assert.rejects(totals(f,f.blue,a),/ledger/i,'finished event without any source result');
  const award = await result(f.db,'skills',a,1,'Putting','1st: Sam',1,0);
  const good = {blue:1,white:0,event_count:1,pending_count:0};
  assert.deepEqual(await totals(f,f.blue,a),good);
  for (const bad of [null,-1,0.25,'NaN','Infinity']) {
    await f.db.query('update ledger_test.skills_cup_rows set blue_points=$1 where source_id=$2',[bad,award]);
    await assert.rejects(totals(f,f.blue,a),/ledger/i);
    await assert.rejects(preview(f.db),/ledger/i);
  }
  await f.db.query('update ledger_test.skills_cup_rows set blue_points=1 where source_id=$1',[award]);
  await result(f.db,'skills',a,9,'Putting','Duplicate',1,0,award);
  await assert.rejects(totals(f,f.blue,a),/ledger/i);
  await f.db.query('delete from ledger_test.skills_cup_rows where display_order=9');
  await event(f.db,'skills',a,false,ev);
  await assert.rejects(totals(f,f.blue,a),/ledger/i);
  await f.db.query('delete from ledger_test.skills_cup_events where event_id=$1 and not finished',[ev]);
  // One stable typed source cannot belong to two editions, even with identical points.
  await event(f.db,'skills',b,true);
  await result(f.db,'skills',b,1,'Putting','Different tournament',1,0,award);
  await assert.rejects(totals(f,f.blue,a),/ledger/i);
  await assert.rejects(totals(f,f.white,b),/ledger/i);
  await f.db.query('delete from ledger_test.skills_cup_rows where tournament_id=$1',[b]);
  assert.deepEqual(await totals(f,f.blue,a),good,'unrelated bad data cannot contaminate the selected edition');
});

test('the provider union, archive projection and unchecked summary are not browser endpoints', async t => {
  const f = await ledgerFixture();
  t.after(() => f.db.close());
  await f.db.exec(`alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role`);
  await applyLedger(f.db);
  for (const role of ['anon','authenticated','service_role']) {
    for (const view of ['competition_cup_events','competition_cup_rows','competition_archive_lines']) {
      assert.equal((await first(f.db,"select has_table_privilege($1,$2,'select,insert,update,delete') as allowed", [role,`public.${view}`])).allowed,false);
    }
    for (const signature of ['public.competition_cup_summary(uuid)','public.protect_competition_archive()']) {
      assert.equal((await first(f.db,"select has_function_privilege($1,$2,'execute') as allowed",[role,signature])).allowed,false);
    }
    assert.equal((await first(f.db,"select has_function_privilege($1,'public.get_competition_totals(uuid)','execute') as allowed",[role])).allowed,role==='authenticated');
    if (role !== 'service_role') assert.equal((await first(f.db,"select has_function_privilege($1,'public.complete_tournament_archive(uuid)','execute') as allowed",[role])).allowed,role==='authenticated');
  }
});
