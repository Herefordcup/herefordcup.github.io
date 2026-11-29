import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { draftFixture } from './fixtures/captain-draft.mjs';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';

async function fixture(t, through) {
  const f = await draftFixture(through);
  t.after(() => f.db.close());
  return f;
}

test('loading a draft is read-only and discloses only this tournament’s active roster to an authorized viewer', async t => {
  const f = await fixture(t);
  const before = await f.memberships();
  const snapshot = await f.read(f.organizer);
  assert.deepEqual([snapshot.tournament_id, snapshot.status, snapshot.version, snapshot.next_side],
    [f.tournament, 'not_started', 0, null]);
  assert.deepEqual([snapshot.can_start, snapshot.can_pick, snapshot.can_close, snapshot.entries], [true, false, false, []]);
  assert.deepEqual(new Set(snapshot.roster.map(p => p.id)), new Set([...f.golfers, f.spectator, f.organizer, f.admin]));
  assert.deepEqual(snapshot.roster.find(p => p.id === f.spectator), { id: f.spectator, name: 'Roster guest', team: 'silver' });
  assert.equal((await f.read(f.golfers[0])).can_start, false);
  assert.equal((await f.read(f.admin)).can_start, true);
  for (const viewer of [f.pending, f.outsider]) {
    await assert.rejects(f.read(viewer), /access required/i);
  }
  assert.deepEqual(await f.memberships(), before);
});

const start = async (f, actor = f.organizer, override = {}) => {
  const { event, blue, white, pool, first, order } = { event: f.tournament, blue: f.golfers[0], white: f.golfers[1],
    pool: f.golfers.slice(2), first: 'cardinal', order: 'alternating', ...override };
  return (await f.as(actor, 'select public.start_captain_draft($1,$2,$3,$4,$5,$6) as value',
    [event, blue, white, pool, first, order]))[0].value;
};

test('only an organizer can explicitly start once, with distinct eligible captains and an unassigned participating pool', async t => {
  const f = await fixture(t);
  const [blue, white, candidate] = f.golfers;
  await f.member(white, { team: 'silver' }); // Compatible captain assignment is not even timestamp-touched.
  const before = await f.memberships();
  for (const actor of [blue, f.spectator, f.pending, f.outsider]) await assert.rejects(start(f, actor), /administrator/i);
  for (const invalid of [{ blue: white }, { blue: null }, { white: f.pending }, { blue: f.outsider }, { blue: f.spectator },
    { pool: [candidate, candidate] }, { pool: [] }, { pool: null }, { pool: [null] }, { pool: [white] },
    { pool: [f.spectator] }, { pool: [f.pending] }, { pool: [f.outsider] }, { first: null }, { order: 'typo' }]) {
    await assert.rejects(start(f, f.organizer, invalid), /captain|pool|order|side|unassigned|active/i);
  }
  assert.deepEqual(await f.memberships(), before);
  const opened = await start(f, f.organizer, { first: 'silver' });
  assert.deepEqual([opened.status, opened.version, opened.first_side, opened.next_side, opened.pick_order],
    ['open', 1, 'silver', 'silver', 'alternating']);
  assert.deepEqual(opened.entries.filter(p => p.is_captain).map(p => [p.id, p.side]).sort(), [[blue,'cardinal'],[white,'silver']].sort());
  assert.deepEqual(new Set(opened.entries.filter(p => p.side === null).map(p => p.id)), new Set(f.golfers.slice(2)));
  assert.deepEqual([opened.can_start, opened.can_pick, opened.can_close], [false,false,true]);
  assert.deepEqual(await f.read(f.organizer), opened);
  assert.equal((await f.read(white)).can_pick, true);
  assert.equal((await f.read(blue)).can_pick, false);
  assert.deepEqual((await f.as(blue, 'select public.is_tournament_admin($1) as value', [f.tournament]))[0], { value: false });
  await assert.rejects(start(f), /already/i);
  const after = await f.memberships();
  assert.deepEqual(after, before.map(m => m.user_id === blue && m.tournament_id === f.tournament
    ? { ...m, team:'cardinal', updated_at:after.find(v => v.user_id === blue && v.tournament_id === f.tournament).updated_at } : m));
});

const pick = async (f, actor, player, version, event = f.tournament) => (await f.as(actor,
  'select public.pick_captain_draft($1,$2,$3) as value', [event,player,version]))[0].value;

test('sixteen golfers finish 8–8 with fourteen atomic, ordered picks; another tab recovers the true turn', async t => {
  const f = await fixture(t);
  const before = await f.memberships();
  const [blue,white,...pool] = f.golfers;
  await start(f);
  const first = await f.read(blue);
  for (const actor of [white,f.organizer,f.admin,f.spectator,pool[0],f.pending,f.outsider]) {
    await assert.rejects(pick(f, actor, pool[0], first.version), /captain|turn|access required/i);
  }
  for (const invalid of [blue,white,f.organizer,f.spectator,f.pending,f.outsider,null]) {
    await assert.rejects(pick(f, blue, invalid, first.version), /available|pool/i);
  }
  for (const version of [null, 0, 3]) await assert.rejects(pick(f,blue,pool[0],version), /changed|stale|refresh/i);
  assert.deepEqual(await f.read(blue), first);

  for (const [i, id] of pool.entries()) {
    const side = i % 2 ? 'silver' : 'cardinal', who = i % 2 ? white : blue;
    const reopened = await f.read(who);
    assert.deepEqual([reopened.can_pick, reopened.next_side, reopened.version], [true,side,i+1]);
    const result = await pick(f,who,id,reopened.version);
    assert.equal(result.version, reopened.version+1);
    const [persisted] = await f.rows(`select m.team,m.role,e.side,e.pick_no,e.picked_by,e.picked_at is not null as timed
      from public.tournament_memberships m join public.captain_draft_entries e using(tournament_id,user_id)
      where m.tournament_id=$1 and m.user_id=$2`, [f.tournament,id]);
    assert.deepEqual(persisted, { team:side, role:'player', side, pick_no:i+1, picked_by:who, timed:true });
    if (i===0) {
      await assert.rejects(pick(f,blue,pool[1],reopened.version), /changed|stale|refresh/i);
      await assert.rejects(pick(f,white,id,result.version), /available|pool/i);
    }
  }
  const done = await f.read(f.spectator);
  assert.deepEqual([done.status, done.next_side, done.can_pick, done.can_close, done.version], ['complete',null,false,false,15]);
  for (const side of ['cardinal','silver']) assert.equal(done.entries.filter(p => p.side===side).length,8);
  assert.deepEqual(done.entries.filter(p => p.pick_no).map(p => p.id), pool);
  await assert.rejects(pick(f,white,pool[0],done.version), /not open/i);
  await assert.rejects(start(f), /already/i);
  const isolated = m => m.tournament_id!==f.tournament || !f.golfers.includes(m.user_id);
  assert.deepEqual((await f.memberships()).filter(isolated), before.filter(isolated));
});

test('snake alternates rounds, including back-to-back picks; overlapping requests with the same version save just once', async t => {
  const f = await fixture(t);
  const [blue,white,...pool] = f.golfers;
  await start(f, f.admin, { first:'silver', order:'snake', pool:pool.slice(0,6) });
  const turns = [white,blue,blue,white,white,blue];
  for (const [i,actor] of turns.entries()) {
    const snapshot = await f.read(actor);
    assert.equal(snapshot.can_pick, true, `Turn ${i+1} should be ${actor===white?'White':'Blue'}`);
    if (i===1) {
      // PGlite serializes these two transactions. The loser must not consume the captain's second turn.
      const attempts = await Promise.allSettled([pick(f,actor,pool[i],snapshot.version),pick(f,actor,pool[i+1],snapshot.version)]);
      assert.deepEqual(attempts.map(x => x.status), ['fulfilled','rejected']);
      assert.match(attempts[1].reason.message, /changed|stale|refresh/i);
      assert.equal((await f.read(actor)).entries.find(e => e.id===pool[i+1]).side,null);
    } else await pick(f,actor,pool[i],snapshot.version);
  }
  assert.deepEqual((await f.read(f.organizer)).entries.filter(e => e.pick_no).map(e => e.side),
    ['silver','cardinal','cardinal','silver','silver','cardinal']);
});

const close = async (f, actor, version) => (await f.as(actor,
  'select public.close_captain_draft($1,$2) as value',[f.tournament,version]))[0].value;

test('open drafts guard their roster; an explicit organizer close releases it without clearing teams or history', async t => {
  const f = await fixture(t);
  const [blue,white,chosen,available] = f.golfers;
  const setTeam = (user,side) => f.as(f.organizer,'select public.set_tournament_member_team($1,$2,$3)',[f.tournament,user,side]);
  const remove = user => f.as(f.organizer,"select public.delete_tournament_membership($1,$2,'Roster correction')",[f.tournament,user]);
  await start(f);
  await pick(f,blue,chosen,1);
  const draft = await f.read(f.organizer);
  for (const [user,side] of [[white,'cardinal'],[chosen,null],[available,'silver']]) {
    await assert.rejects(setTeam(user,side), /open draft/i);
    await assert.rejects(remove(user), /open draft/i);
  }
  await assert.rejects(f.db.query("update public.tournament_memberships set status='pending' where tournament_id=$1 and user_id=$2",
    [f.tournament,blue]), /open draft/i);
  await setTeam(f.spectator,'cardinal'); // Not part of this draft.
  await f.as(f.organizer,"select public.set_tournament_member_role($1,$2,'admin')",[f.tournament,available]);
  for (const actor of [blue,white,f.spectator,f.pending,f.outsider]) await assert.rejects(close(f,actor,2), /administrator/i);
  await assert.rejects(close(f,f.organizer,1), /refresh|changed/i);
  const before = await f.memberships();
  const stopped = await close(f,f.organizer,2);
  assert.deepEqual([stopped.status,stopped.version,stopped.next_side,stopped.can_close,stopped.can_pick], ['closed',3,null,false,false]);
  assert.deepEqual(stopped.entries,draft.entries);
  assert.deepEqual(await f.memberships(),before);
  await assert.rejects(pick(f,white,available,3), /not open/i);
  await assert.rejects(start(f), /already/i);
  await setTeam(white,null);
  await remove(chosen);
  assert.deepEqual((await f.read(f.organizer)).entries,draft.entries);
  assert.equal((await f.read(f.organizer)).roster.some(p => p.id===chosen),false);
});

test('returning a manually archived, changed roster to open fails closed; only a non-destructive close is available', async t => {
  const f = await fixture(t);
  const [blue,white,missing,other] = f.golfers;
  await start(f);
  const changeStatus = status => f.db.query('update public.tournaments set status=$2 where id=$1',[f.tournament,status]);
  const before = await f.memberships();
  for (const status of ['complete','archived']) {
    await changeStatus(status);
    for (const viewer of [f.organizer, blue]) {
      const state = await f.read(viewer);
      assert.deepEqual([state.writable,state.can_pick,state.can_close,state.next_side], [false,false,false,null]);
    }
    await assert.rejects(pick(f,blue,missing,1), /unarchived|current/i);
    await assert.rejects(close(f,f.organizer,1), /unarchived|current/i);
    assert.deepEqual(await f.memberships(),before);
  }
  // The released roster deletion RPC remains usable after a tournament is archived.
  await f.as(f.organizer,"select public.delete_tournament_membership($1,$2,'No longer attending')",[f.tournament,missing]);
  await changeStatus('open');
  const conflict = await f.read(f.organizer);
  assert.deepEqual([conflict.roster_conflict,conflict.next_side,conflict.can_close], [true,null,true]);
  assert.equal((await f.read(blue)).can_pick,false);
  await assert.rejects(pick(f,blue,other,1), /roster changed/i);
  const stopped = await close(f,f.organizer,1);
  assert.deepEqual(stopped.entries,conflict.entries);
  assert.equal(stopped.roster.find(p => p.id===white).team,'silver');
});

test('captaincy and administrator access cannot cross tournament boundaries', async t => {
  const f = await fixture(t);
  const [blue,white,third,fourth] = f.golfers;
  const other = randomUUID();
  await f.db.query("insert into public.tournaments(id,name,slug,edition_year,status,created_by) values($1,'Other synthetic Cup','draft-other',2098,'open',$2)",[other,f.admin]);
  for (const id of [blue,white,third,fourth,f.organizer,f.outsider]) await f.member(id,{ event:other,role:id===f.outsider?'admin':'player' });
  await start(f);
  await assert.rejects(start(f,f.organizer,{ event:other,pool:[third] }), /administrator/);
  await assert.rejects(f.read(f.outsider), /access required/i);
  await start(f,f.outsider,{ event:other,blue:white,white:blue,pool:[third,fourth] });
  const separate = await f.read(f.outsider,other);
  await assert.rejects(pick(f,blue,third,1,other), /whose turn/i);
  await pick(f,blue,third,1);
  assert.deepEqual(await f.read(f.outsider,other),separate);
  await pick(f,white,fourth,1,other);
  assert.equal((await f.read(f.organizer)).roster.find(p => p.id===fourth).team,null);
});

test('populated 042 upgrade and replay keep data, owners and grants; only four guarded authenticated RPCs are added', async t => {
  const f = await fixture(t,42);
  // Model broad platform defaults for new objects, not just PostgreSQL PUBLIC EXECUTE.
  await f.db.exec(`alter default privileges in schema public grant all on tables to anon,authenticated,service_role;
    alter default privileges in schema public grant execute on functions to anon,authenticated,service_role;
    grant truncate on public.tournament_memberships to anon,authenticated;`);
  const previous = await f.rows(`select p.oid,p.proowner,p.proacl::text from pg_proc p where p.pronamespace='public'::regnamespace order by p.oid`);
  const grants = () => f.rows(`select r.name,p.proname from pg_proc p cross join (values ('anon'),('authenticated'),('service_role')) r(name)
    where p.pronamespace='public'::regnamespace and p.proname like '%captain_draft%' and has_function_privilege(r.name,p.oid,'execute') order by 1,2`);
  const before = await f.memberships();
  const archive = () => f.rows('select * from public.legacy_editions order by id');
  const legacy = await archive();
  const sql = await readFile(new URL('../supabase/migrations/043_captain_draft.sql',import.meta.url),'utf8');
  for (let run=0;run<2;run++) {
    await f.db.exec(sql);
    assert.deepEqual(await f.memberships(),before); assert.deepEqual(await archive(),legacy);
    assert.deepEqual(await f.rows(`select p.oid,p.proowner,p.proacl::text from pg_proc p where p.oid=any($1::oid[]) order by p.oid`,[previous.map(p => p.oid)]),previous);
    assert.deepEqual(await grants(), ['close','get','pick','start'].map(v => ({name:'authenticated',proname:`${v}_captain_draft`})));
    assert.deepEqual(await f.rows(`select r.name from (values ('anon'),('authenticated')) r(name)
      where has_table_privilege(r.name,'public.tournament_memberships','insert,update,delete,truncate')`),[]);
    assert.deepEqual(await f.rows(`select r.name,t.table_name from (values ('anon'),('authenticated'),('service_role')) r(name)
      cross join (values ('public.captain_drafts'),('public.captain_draft_entries')) t(table_name)
      where has_table_privilege(r.name,t.table_name,'select,insert,update,delete,truncate,references,trigger')`),[]);
    assert.equal((await f.read(f.admin)).status,'not_started');
  }
  await start(f); await pick(f,f.golfers[0],f.golfers[2],1);
  const draft = await f.read(f.organizer), current = await f.memberships();
  await f.db.exec(sql);
  assert.deepEqual(await f.read(f.organizer),draft); assert.deepEqual(await f.memberships(),current); assert.deepEqual(await archive(),legacy);
  for (const sql of ["update public.captain_drafts set status='closed'",'delete from public.captain_draft_entries',
    'select * from public.captain_draft_entries', 'update public.tournament_memberships set team=null',
    'select public.lock_captain_draft_tournament(null,false)']) await assert.rejects(f.as(f.admin,sql), /permission denied/i);
  await assert.rejects(f.as('', 'select public.get_captain_draft($1)',[f.tournament]), /access required/i);
});

test('all three mutations hold the same exclusive transaction lock as roster management and archive publication', async t => {
  const f = await fixture(t);
  const [blue,white,third,fourth] = f.golfers;
  for (const [user,sql,args] of [
    [f.organizer,"select public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating')",[f.tournament,blue,white,[third,fourth]]],
    [blue,'select public.pick_captain_draft($1,$2,1)',[f.tournament,third]],
    [f.organizer,'select public.close_captain_draft($1,2)',[f.tournament]],
  ]) await f.db.transaction(async tx => {
    await tx.exec('set local role authenticated');
    await tx.query("select set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','authenticated',true)",[user]);
    await tx.query(sql,args);
    const { rows:[{held}] } = await tx.query(`select exists(select 1 from pg_locks where pid=pg_backend_pid()
      and locktype='advisory' and granted and mode='ExclusiveLock' and objsubid=1
      and ((classid::bigint << 32) | objid::bigint)=hashtextextended($1::text,0)) as held`,[f.tournament]);
    assert.equal(held,true);
  });
});

test('an already published 042 edition and its results stay frozen even if the tournament status later changes', async t => {
  const f = await createMixedEntryFixture({throughMigration:42}); t.after(() => f.db.close());
  await f.as(f.admin,"update public.tournaments set status='live',starts_on='2099-03-20',ends_on='2099-03-21' where id=$1",[f.tournament]);
  await f.as(f.admin,"insert into public.legacy_editions(edition_year,venue,destination,status,published) values(2099,'Test links','Test town','planned',false)");
  const {id} = await f.plan({backMode:'individual_scores',outcomeFormat:'singles'});
  const card = Array.from({length:18},(_,i) => ({hole_number:i+1,gross_score:4}));
  for (const player of [f.blue,f.white]) await f.saveScores(player,await f.openRound(player,id),card);
  assert.equal((await f.complete(f.white,id)).finalized,true);
  await f.as(f.admin,'select public.complete_tournament_archive($1)',[f.tournament]);
  const history = async () => (await f.db.query(`select to_jsonb(e) as edition,
    (select jsonb_agg(r order by r.id) from public.legacy_results r where r.edition_id=e.id) as results
    from public.legacy_editions e where e.source_tournament_id=$1`,[f.tournament])).rows[0];
  const before = await history(); assert.equal(before.edition.published,true); assert.equal(before.results.length,2);
  await f.db.exec(await readFile(new URL('../supabase/migrations/043_captain_draft.sql',import.meta.url),'utf8'));
  await f.as(f.admin,"update public.tournaments set status='open' where id=$1",[f.tournament]);
  const [{state}] = await f.as(f.admin,'select public.get_captain_draft($1) as state',[f.tournament]);
  assert.deepEqual([state.status,state.writable,state.can_start],['not_started',false,false]);
  await assert.rejects(f.as(f.admin,"select public.start_captain_draft($1,$2,$3,$4,'cardinal','snake')",[f.tournament,f.blue,f.white,[f.bluePartner]]),/unarchived/i);
  assert.deepEqual(await history(),before);
});
