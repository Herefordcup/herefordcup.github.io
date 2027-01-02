import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { fridayField } from './fixtures/friday-pair-list.mjs';

const iso = value => new Date(value).toISOString();

test('069 upgrades a populated 067 and replays without changing grants, tee sheets, awards or reminders', async t => {
  const f = await fridayField(t,{throughMigration:67});
  const groups = await f.publish();
  await f.status('live'); await f.ordinary();
  await f.post(groups[4],1,5,3,7);
  await f.post(groups[4],10,18,4,4);
  await f.post(groups[6],10,14,6,3);
  const before = await f.preview();
  assert.equal(before.matches.length,5);
  assert.deepEqual([before.totals.blue,before.totals.white],[1.5,2.5]);
  const snapshot = async () => {
    const state = {};
    for (const table of ['matches','match_segments','match_segment_players','match_hole_outcomes','match_result_audit',
      'friday_tee_sheets','friday_tee_groups','pair_scramble_matches','pair_scramble_nines','pair_scramble_scores',
      'pair_scramble_cup_rows','notification_jobs','notification_deliveries']) {
      state[table] = await f.rows(`select to_jsonb(r) as item from public.${table} r order by to_jsonb(r)`);
    }
    state.permissions = await f.rows(`select oid, proowner, proacl::text, prosecdef, provolatile, proconfig
      from pg_proc where oid='public.get_public_tournament_preview()'::regprocedure`);
    return state;
  };
  const original = await snapshot();
  assert.ok(original.pair_scramble_scores.length && original.match_result_audit.length);
  const migration = await readFile(new URL('../supabase/migrations/069_friday_pair_matchups.sql',import.meta.url),'utf8');
  for (let i=0;i<2;i++) {
    await f.db.exec(migration);
    const preview = await f.preview();
    assert.deepEqual(preview.events,before.events);
    assert.deepEqual(preview.totals,before.totals);
    assert.equal(preview.matches.length,9);
    assert.deepEqual(preview.matches.at(-1),before.matches.at(-1),'ordinary Saturday result preserved');
    assert.deepEqual(preview.matches.slice(4,8).map(m=>m.status), ['final','scheduled','live','scheduled']);
    assert.deepEqual(preview.matches[4].segments.map(n=>n.result), [{differential:5,holesPlayed:5},{differential:0,holesPlayed:9}]);
    assert.deepEqual(preview.matches[6].segments.map(n=>n.result), [null,{differential:-5,holesPlayed:5}]);
    assert.deepEqual(await f.rpc(f.white,'get_competition_totals($1)'),{blue:1.5,white:1.5,event_count:4,pending_count:3});
    assert.ok(isDeepStrictEqual(await snapshot(),original));
    for (const table of ['friday_tee_sheets','friday_tee_groups','pair_scramble_matches','pair_scramble_nines','pair_scramble_scores']) {
      assert.deepEqual(await f.rows("select has_table_privilege('anon',$1,'select') allowed", [`public.${table}`]), [{allowed:false}]);
    }
  }
  await f.db.query(`insert into tournaments(name,slug,edition_year,starts_on,ends_on,status,created_by)
    select name,'other-trip',edition_year,starts_on,ends_on,'open',created_by from tournaments where id=$1`,[f.cup]);
  await f.status('setup');
  const other = await f.preview();
  assert.equal(other.tournament.status,'open');
  assert.deepEqual(other.matches, [],'a same-name, same-year trip has no access to this sheet');
  assert.deepEqual([other.totals.blue,other.totals.white],[0,0]);
});

test('the member match projection exposes a Texas start, not another squad’s holes or an unapproved edition', async t => {
  const f = await fridayField(t,{throughMigration:68}), slots = await f.publish();
  const { db, as, cup, blue, whitePartner: observer } = f;
  const published = await f.rpc(observer,'get_friday_tee_sheet($1)');
  const [squad] = await f.rows('select id from texas_scramble_squads where match_id=$1',[slots[0].card_id]);
  // A first submission need not be on hole 1; upgrade an already played card.
  await as(blue,'select public.submit_texas_scramble_hole($1,7,4,$2)',[squad.id,blue]);
  const migration = await readFile(new URL('../supabase/migrations/069_friday_pair_matchups.sql',import.meta.url),'utf8');
  await db.exec('create role match_reader_installer nologin; grant postgres to match_reader_installer; set role match_reader_installer');
  await db.exec(migration);
  await db.exec('reset role; drop role match_reader_installer');
  const signature = 'public.cup_texas_started(public.matches)';
  assert.deepEqual(await f.rows(`select p.prorettype='boolean'::regtype as boolean_only,p.provolatile,p.prosecdef,p.proconfig,
    has_function_privilege('anon',p.oid,'execute') anon, has_function_privilege('service_role',p.oid,'execute') service,
    has_function_privilege('authenticated',p.oid,'execute') member from pg_proc p where p.oid=to_regprocedure($1)`,[signature]),
  [{boolean_only:true,provolatile:'s',prosecdef:true,proconfig:['search_path=pg_catalog, pg_temp'],anon:false,service:false,member:true}]);
  const starts = async user => (await as(user,`select m.cup_texas_started from public.matches m
    where m.tournament_id=$1 order by m.starts_at`,[cup])).map(r=>r.cup_texas_started);
  assert.deepEqual(await starts(observer),[true,false,false,false]);
  assert.deepEqual((await f.preview()).matches,[],'private preseason is not a public feed');
  await db.exec(migration);
  await f.status('open');
  assert.deepEqual(await starts(observer),[true,false,false,false]);
  assert.deepEqual(await starts(blue),await starts(observer));
  assert.deepEqual(await f.rpc(observer,'get_friday_tee_sheet($1)'),published);
  assert.equal((await f.preview()).matches[0].status,'live');
  assert.deepEqual(await as(observer,'select * from texas_scramble_squads where id=$1',[squad.id]),[]);
  assert.deepEqual(await as(observer,'select * from texas_scramble_hole_scores where squad_id=$1',[squad.id]),[]);
  assert.deepEqual(await as(blue,'select hole_number from texas_scramble_hole_scores where squad_id=$1',[squad.id]),[{hole_number:7}]);

  // Even a direct call with a manufactured match row must resolve both keys and membership in storage.
  const other = randomUUID(), pending = randomUUID();
  await db.query("insert into auth.users(id,email) values($1,'pending@local.test')",[pending]);
  await db.query("insert into tournaments(id,name,slug,edition_year,status,created_by) values($1,'Other','other',2027,'setup',$2)",[other,f.admin]);
  await db.query("update tournament_memberships set status='active' where tournament_id=$1 and user_id=$2",[other,pending]);
  assert.deepEqual(await as(pending,'select public.has_tournament_access($1) cup,public.has_tournament_access($2) other',[cup,other]),
    [{cup:false,other:true}]);
  const direct = (user,edition) => as(user,`select public.cup_texas_started(jsonb_populate_record(null::public.matches,
    jsonb_build_object('id',$1::uuid,'tournament_id',$2::uuid))) started`,[slots[0].card_id,edition]);
  assert.deepEqual(await direct(observer,cup),[{started:true}]);
  for (const [who,edition] of [[null,cup],[pending,cup],[pending,other],[observer,other]]) {
    assert.deepEqual(await direct(who,edition),[{started:null}]);
  }
  await db.query('delete from tournament_memberships where user_id=$1 and tournament_id=$2',[observer,cup]);
  assert.deepEqual(await direct(observer,cup),[{started:null}]);
  await f.status('complete');
  assert.deepEqual(await direct(blue,cup),[{started:null}]);
  await db.query("update tournaments set status='open',slug='practice-cup-2027' where id=$1",[cup]);
  assert.deepEqual(await direct(blue,cup),[{started:null}]);
});

test('a manually named No. 4 card has no official slot, even after its first score', async t => {
  const f = await fridayField(t);
  const [tee] = await f.rows(`select t.id,t.course_id from tees t join courses c on c.id=t.course_id
    where c.name='Pinehurst No. 4' and t.name='White' and t.rating_category='M'`);
  const id = randomUUID();
  await f.rpc(f.admin,"save_pair_scramble_match($1,$2,0,'No. 4 2v2 Scramble - 01:40 PM',$3,$4,$5,$6,'split',true)",
    id,tee.course_id,tee.id,[f.blue,f.bluePartner],[f.white,f.whitePartner]);
  await f.rpc(f.blue,"submit_pair_scramble_gross($1,$2,1,'cardinal',1,4)",id);
  await f.status('live');
  assert.deepEqual((await f.rpc(f.white,'get_friday_tee_sheet($1)')).sheet,null);
  assert.deepEqual((await f.preview()).matches,[]);
});

test('the live tournament and Texas tee lock do not mark an untouched match or nine live', async t => {
  const f = await fridayField(t), slots = await f.publish();
  await f.status('live');
  const states = async () => (await f.preview()).matches.map(m => [m.status,...m.segments.map(s=>s.status)]);
  const expected = slots.map(g => g.kind==='texas' ? ['scheduled','scheduled'] : ['scheduled','scheduled','scheduled']);
  assert.deepEqual(await states(), expected);
  const [squad] = await f.rows('select id from texas_scramble_squads where match_id=$1',[slots[0].card_id]);
  await f.as(f.blue,'select public.submit_texas_scramble_hole($1,1,4,$2)',[squad.id,f.blue]);
  expected[0] = ['live','live'];
  assert.deepEqual(await states(), expected);
  const first = slots.find(g=>g.kind==='pairs');
  await f.rpc(f.blue,"submit_pair_scramble_gross($1,$2,1,'cardinal',10,5)", first.card_id);
  expected[4] = ['live','scheduled','live'];
  assert.deepEqual(await states(), expected, 'one side has submitted a back-nine score');
  assert.ok((await f.preview()).matches.every(m=>m.segments.every(s=>s.result===null)));
});

test('anonymous preview lists every published Friday slot once only in open/live, not the draft, IDs or member notes', async t => {
  const f = await fridayField(t);
  await f.status('open');
  const before = await f.preview();
  assert.deepEqual(before.matches, []);
  assert.equal(before.events.length, 2);
  await f.status('setup');
  await f.publish();
  const setup = await f.preview();
  assert.deepEqual(setup.matches, []);
  assert.deepEqual(setup.events, before.events);
  assert.deepEqual([setup.totals.blue,setup.totals.white], [0,0]);
  for (const status of ['open','live']) {
    await f.status(status);
    const result = await f.preview();
    assert.equal(result.tournament.status, status);
    assert.deepEqual(result.events, before.events);
    assert.deepEqual(result.matches.map(m => iso(m.startsAt)),f.groups.map(g => iso(g.starts_at)), 'four Texas and four paired tee times');
    assert.deepEqual([result.totals.blue,result.totals.white], [0,0]);
    assert.doesNotMatch(JSON.stringify(result), /[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|@|Private note|handicap|user_id|confirmed|draft_version|submitted_by|gross|profile_id/i);
    for (const [i,card] of result.matches.entries()) {
      const group = f.groups[i];
      if (group.kind !== 'pairs') continue;
      assert.equal(card.course, 'Pinehurst No. 4');
      assert.equal(card.status,'scheduled');
      assert.deepEqual(card.segments.map(s => [s.startHole,s.endHole,s.status]), [[1,9,'scheduled'],[10,18,'scheduled']]);
      for (const s of card.segments) assert.deepEqual(s.pairings, [
        ...group.blue.map(id => ({team:'cardinal',displayName:f.names.get(id)})),
        ...group.white.map(id => ({team:'silver',displayName:f.names.get(id)})),
      ]);
    }
  }
});
