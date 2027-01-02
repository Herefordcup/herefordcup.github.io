import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { selectActiveTournament } from '../src/member.js';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';
import { playExistingFormats, preview } from '../scripts/e2e/competition-ledger-fixture.mjs';

const signature = 'public.advance_tournament_status(uuid,text,text,timestamptz,uuid,jsonb)';
const advance = `select public.advance_tournament_status(target_tournament_id => $1, expected_status => $2,
  confirmed_status => $3, expected_updated_at => $4, expected_actor_id => $5, expected_edition => $6) as receipt`;
const edition = ({name,slug,edition_year,starts_on,ends_on}) => JSON.stringify({name,slug,edition_year,starts_on,ends_on});

async function field(t, throughMigration = 70) {
  const f = await createMixedEntryFixture({ throughMigration });
  t.after(() => f.db.close());
  const { db, as, admin, tournament, bluePartner: organizer } = f;
  await as(admin, "select public.set_tournament_member_role($1,$2,'admin')", [tournament, organizer]);
  const saved = async (id = tournament) => (await db.query('select to_jsonb(t) as trip from public.tournaments t where t.id=$1', [id])).rows[0].trip;
  const move = async (actor, row, next) => (await as(actor, advance, [row.id, row.status, next, row.updated_at, actor, edition(row)]))[0].receipt;
  return { ...f, organizer, saved, move };
}

test('a tournament organizer publishes saved pairings and points, then a global admin can mark play live, one step per confirmation', async t => {
  const f = await field(t);
  await playExistingFormats(f);
  // A global profile need not have any role in the selected tournament.
  await f.db.query('delete from public.tournament_memberships where tournament_id=$1 and user_id=$2', [f.tournament,f.admin]);
  await f.db.query("update public.tournaments set status='setup' where id=$1", [f.tournament]);
  const setup = await f.saved(), before = await preview(f.db);
  assert.equal(setup.status, 'setup');
  assert.deepEqual([before.tournament.status, before.matches, before.totals], ['setup', [], { blue:0, white:0, target:null }]);
  assert.ok((await f.db.query('select to_regprocedure($1) as rpc', [signature])).rows[0].rpc, 'missing confirmed tournament activation RPC');

  const published = await f.move(f.organizer, setup, 'open');
  const open = await f.saved(), visible = await preview(f.db);
  assert.deepEqual(published, { tournament_id:f.tournament, edition_year:2099, status:'open', changed:true });
  assert.deepEqual(open, { ...setup, status:'open', updated_at:open.updated_at });
  assert.equal(visible.tournament.status, 'open');
  assert.equal(visible.matches.find(m => m.name === 'Mixed entry').segments[0].pairings.length, 2);
  assert.deepEqual(visible.totals, { blue:1.5, white:2.5, target:null });

  const started = await f.move(f.admin, open, 'live');
  const live = await f.saved();
  assert.deepEqual(started, { ...published, status:'live' });
  assert.deepEqual(live, { ...open, status:'live', updated_at:live.updated_at });
  assert.deepEqual(await preview(f.db), { ...visible, tournament:{ ...visible.tournament, status:'live' } });
});

test('duplicate confirmations do not touch the row, skip a step or grant permission to a stale organizer', async t => {
  const f = await field(t);
  await f.db.query("update public.tournaments set status='setup' where id=$1", [f.tournament]);
  const setup = await f.saved();
  for (const [from, to] of [['setup','live'], ['open','live'], ['setup','setup'], ['setup','complete'],
    [null,'open'], ['setup',null], ['live','open'], ['open','setup'], ['setup','archived']]) {
    await assert.rejects(f.move(f.organizer, { ...setup, status:from }, to), { code:'P0001' });
  }
  for (const stamp of [null, '2000-01-01T00:00Z']) {
    await assert.rejects(f.move(f.admin, { ...setup, updated_at:stamp }, 'open'), { code:'P0001' });
  }
  assert.deepEqual(await f.saved(), setup);
  const published = await f.move(f.organizer, setup, 'open'), open = await f.saved();
  assert.deepEqual(await f.move(f.organizer, setup, 'open'), { ...published, changed:false });
  assert.deepEqual(await f.saved(), open, 'a replay must not update the timestamp');
  await f.as(f.admin, "select public.set_tournament_member_role($1,$2,'player')", [f.tournament, f.organizer]);
  for (const [row, to] of [[setup, 'open'], [open, 'live']]) {
    await assert.rejects(f.move(f.organizer, row, to), { code:'42501' });
  }
  assert.deepEqual(await f.saved(), open);
  const started = await f.move(f.admin, open, 'live'), live = await f.saved();
  await assert.rejects(f.move(f.admin, setup, 'open'), { code:'P0001' });
  assert.deepEqual(await f.move(f.admin, open, 'live'), { ...started, changed:false });
  assert.deepEqual(await f.saved(), live);
});

for (const [from,to] of [['open','live'],['setup','open']]) {
  test(`${from} → ${to} cannot leave a shared golfer with two equal-priority editions`, async t => {
    const f = await field(t), other = randomUUID();
    const { as, db, tournament, admin, organizer, blue } = f;
    await db.query('update public.tournaments set edition_year=2027,status=$2 where id=$1',[tournament,from]);
    await db.query(`insert into public.tournaments(id,name,slug,edition_year,status,created_by)
      values ($1,'Private sibling','private-sibling',2027,$2,$3)`,[other,to,admin]);
    // Only the golfer, not the organizer or the automatically enrolled global admin, plays in both.
    await db.query(`update public.tournament_memberships set status=case when user_id=$2 then 'active' else 'pending' end
      where tournament_id=$1`,[other,blue]);
    const selected = async () => selectActiveTournament(await as(blue, `select m.status,to_jsonb(t) tournaments
      from public.tournament_memberships m join public.tournaments t on t.id=m.tournament_id where m.user_id=$1`,[blue])).id;
    const before = await f.saved(), sibling = await f.saved(other);
    assert.equal(await selected(), other);
    await assert.rejects(f.move(f.white, before, to), { code:'42501' });
    const refusal = await f.move(organizer, before, to).catch(error => error);
    assert.equal(await selected(), other);
    assert.equal(refusal.code, 'HC070');
    assert.match(refusal.message, /player access/i);
    for (const privateValue of [other,sibling.name,sibling.slug,blue]) assert.ok(!refusal.message.includes(privateValue));
    await assert.rejects(f.move(admin, before, to), { code:'HC070' });
    assert.deepEqual(await f.saved(), before);
    assert.deepEqual(await f.saved(other), sibling);

    // An unrelated season or a pending membership cannot tie the active player's selection.
    if (to === 'live') await db.query('update public.tournaments set edition_year=2026 where id=$1',[other]);
    else await db.query("update public.tournament_memberships set status='pending' where tournament_id=$1 and user_id=$2",[other,blue]);
    assert.equal((await f.move(organizer, before, to)).changed, true);
    assert.equal((await f.move(organizer, before, to)).changed, false);
    assert.equal(await selected(), tournament);
  });
}

test('neither tournament nor global organizers can bypass confirmation by writing the edition status directly', async t => {
  const f = await field(t), open = await f.saved();
  for (const actor of [f.admin, f.organizer, f.white]) {
    await assert.rejects(f.as(actor, "update public.tournaments set status='setup' where id=$1", [f.tournament]), {code:'42501'});
  }
  assert.deepEqual(await f.saved(), open);
  const rights = (await f.db.query(`select role, has_column_privilege(role,'public.tournaments','status','update') as change,
    has_table_privilege(role,'public.tournaments','delete,truncate') as remove from (values ('anon'),('authenticated')) r(role)`)).rows;
  assert.deepEqual(rights, [{role:'anon', change:false, remove:false}, {role:'authenticated', change:false, remove:false}]);
});

test('the confirmation expires if a global metadata edit repurposes the same edition ID without changing updated_at', async t => {
  const f = await field(t), previous = await f.saved();
  await f.as(f.admin,"update public.tournaments set edition_year=2098, name='Different trip' where id=$1",[f.tournament]);
  const changed = await f.saved();
  assert.deepEqual(changed, { ...previous, edition_year:2098, name:'Different trip' });
  await assert.rejects(f.move(f.organizer, previous, 'live'), /changed/i);
  assert.deepEqual(await f.saved(), changed);
  assert.equal((await f.move(f.organizer, changed, 'live')).edition_year, 2098);
});

test('only the current organizer of the exact edition can confirm, under the same lock as revocation and Finish', async t => {
  const f = await field(t), other = randomUUID();
  const { db, as, admin, tournament, organizer } = f;
  await db.query(`insert into public.tournaments(id,name,slug,edition_year,status,created_by)
    values ($1,'Mixed entry fixture','other-cup',2099,'open',$2)`, [other,admin]);
  await db.query(`update public.tournament_memberships set role='admin',status='pending'
    where user_id=$1 and tournament_id=$2`, [f.white,tournament]);
  await db.query(`update public.tournament_memberships set role='captain' where user_id=$1 and tournament_id=$2`, [f.blue,tournament]);
  const open = await f.saved(), args = [tournament, 'open', 'live', open.updated_at, organizer, edition(open)];
  for (const actor of [null, f.whitePartner, f.white, f.blue]) {
    await assert.rejects(f.move(actor, open, 'live'), { code:'42501' });
  }
  await assert.rejects(as(admin, advance, args), { code:'42501' }, 'a different account may not use the old confirmation');
  const unrelated = (await db.query('select to_jsonb(t) trip from public.tournaments t where t.id=$1', [other])).rows[0].trip;
  await assert.rejects(f.move(organizer, unrelated, 'live'), { code:'42501' });
  await assert.rejects(f.move(admin, { ...open, id:randomUUID() }, 'live'), /not found/i);
  assert.deepEqual(await f.saved(), open);
  await db.transaction(async tx => {
    await tx.exec('set local role authenticated');
    await tx.query("select set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claim.role','authenticated',true)", [organizer]);
    assert.equal((await tx.query(advance, args)).rows[0].receipt.changed, true);
    const locks = (await tx.query(`select exists(select from pg_locks where pid=pg_backend_pid() and granted and locktype='advisory'
      and mode='ExclusiveLock' and objsubid=1 and ((classid::bigint << 32) | objid::bigint)=hashtextextended($1::text,0)) as edition,
      exists(select from pg_locks where pid=pg_backend_pid() and granted and locktype='advisory' and mode='ExclusiveLock'
        and objsubid=2 and classid=hashtext('public.advance_tournament_status')::oid and objid=$2::oid) as season,
      array(select distinct c.relname::text from pg_locks l join pg_class c on c.oid=l.relation
        where l.pid=pg_backend_pid() and l.granted and l.mode='RowShareLock' order by 1) as locked`, [tournament,open.edition_year])).rows[0];
    assert.equal(locks.edition, true);
    assert.equal(locks.season, true, 'different edition IDs in the same year must serialize activation');
    for (const table of ['tournaments','tournament_memberships','profiles']) assert.ok(locks.locked.includes(table));
  });
  assert.equal((await f.saved()).status, 'live');
  assert.deepEqual((await db.query('select to_jsonb(t) trip from public.tournaments t where t.id=$1', [other])).rows[0].trip, unrelated);
});

test('067 upgrade and replay preserve a populated preseason, teams, draft, notices and results; archived sources stay closed', async t => {
  const f = await field(t, 67);
  const { db, as, tournament, admin, blue, white, bluePartner, whitePartner } = f;
  await db.query(`insert into public.legacy_editions(edition_year,venue,destination,status,published)
    values(2099,'Fixture links','Test venue','planned',false)`);
  await db.query('update public.tournament_memberships set team=null where tournament_id=$1', [tournament]);
  await as(admin, "select public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating')", [tournament,blue,white,[bluePartner,whitePartner]]);
  await as(blue, 'select public.pick_captain_draft($1,$2,1)', [tournament,bluePartner]);
  await as(white, 'select public.pick_captain_draft($1,$2,2)', [tournament,whitePartner]);
  await playExistingFormats(f);
  await db.query("update public.tournaments set status='setup' where id=$1", [tournament]);
  const snapshot = async () => {
    const contents = {};
    for (const table of ['profiles','tournament_memberships','captain_drafts','captain_draft_entries','notification_jobs','notification_deliveries',
      'matches','match_segments','match_segment_players','rounds','scores','match_result_audit','texas_scramble_hole_scores','legacy_editions','legacy_results']) {
      contents[table] = (await db.query(`select to_jsonb(r) value from public.${table} r order by 1`)).rows;
    }
    return contents;
  };
  const setup = await f.saved(), before = await snapshot();
  assert.ok(before.captain_draft_entries.length && before.notification_jobs.length && before.match_result_audit.length);
  const sql = await readFile(new URL('../supabase/migrations/070_tournament_activation.sql',import.meta.url), 'utf8');
  await db.exec('create role activation_installer nologin; grant postgres to activation_installer; set role activation_installer');
  await db.exec(sql);
  await db.exec('reset role');
  const access = async () => (await db.query(`select p.prosecdef, p.proconfig, p.proowner=old.proowner as durable,
    has_function_privilege('anon',p.oid,'execute') anon, has_function_privilege('service_role',p.oid,'execute') service,
    has_function_privilege('authenticated',p.oid,'execute') member from pg_proc p, pg_proc old
    where p.oid=$1::regprocedure and old.oid='public.complete_tournament_archive(uuid)'::regprocedure`, [signature])).rows;
  const expected = [{ prosecdef:true, proconfig:['search_path=pg_catalog, pg_temp'], durable:true, anon:false, service:false, member:true }];
  assert.deepEqual(await access(), expected);
  await db.exec('drop role activation_installer');
  assert.deepEqual(await f.saved(), setup);
  assert.deepEqual(await snapshot(), before);
  await f.move(f.organizer, setup, 'open');
  const open = await f.saved();
  await db.exec(sql);
  assert.deepEqual(await access(), expected);
  assert.deepEqual(await f.saved(), open);
  await f.move(admin, open, 'live');
  assert.deepEqual(await snapshot(), before);

  await as(f.organizer, 'select public.complete_tournament_archive($1)', [tournament]);
  assert.equal((await f.saved()).status, 'complete');
  const finished = await snapshot();
  for (const status of ['complete','archived','setup','open','live']) {
    // Trusted fixture drift: a status reset alone must never reopen an archived source.
    await db.query('update public.tournaments set status=$2 where id=$1', [tournament,status]);
    const closed = await f.saved();
    for (const [from,to] of [['setup','open'],['open','live']]) {
      await assert.rejects(f.move(admin, { ...closed, status:from }, to), /completed|archived/i);
    }
    assert.deepEqual(await f.saved(), closed);
  }
  assert.deepEqual(await snapshot(), finished);
});
