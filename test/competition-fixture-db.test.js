import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readdir, readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';
import { withCompetitionFixture } from '../scripts/e2e/competition-fixture.mjs';

// Unit adapter, not GoTrue/PostgREST E2E: run the fixture's small REST vocabulary
// against the migrated in-memory database so enrollment, constraints and cascades are real.
function databaseTransport(db, env, intercept = () => {}) {
  const identifier = value => {
    if (!/^[a-z_][a-z0-9_]*$/.test(value)) throw new Error('Unsupported test identifier');
    return `"${value}"`;
  };
  return async (url, { method, body, headers, redirect }) => {
    assert.ok(url.origin === env.E2E_SUPABASE_URL && redirect === 'error');
    assert.ok(headers.apikey === env.E2E_SERVICE_ROLE_KEY && headers.Authorization === `Bearer ${headers.apikey}`);
    const data = body && JSON.parse(body);
    const interrupted = intercept({ url, method, data });
    if (interrupted) return interrupted;
    if (url.pathname === '/auth/v1/admin/users' && method === 'POST') {
      assert.ok(data.email.endsWith('@local.test') && data.password === env.E2E_USER_PASSWORD && data.email_confirm === true);
      const { rows: [user] } = await db.query('insert into auth.users(id,email,raw_user_meta_data) values($1,$2,$3) returning id,email',
        [randomUUID(), data.email, JSON.stringify(data.user_metadata)]);
      return Response.json(user);
    }
    if (url.pathname.startsWith('/auth/v1/admin/users/')) {
      const id = url.pathname.split('/').pop();
      const sql = method === 'DELETE' ? 'delete from auth.users where id=$1 returning id' : 'select id,email from auth.users where id=$1';
      const { rows: [user] } = await db.query(sql, [id]);
      return Response.json(user ?? {}, { status: user ? 200 : 404 });
    }
    const relation = /^\/rest\/v1\/([a-z_]+)$/.exec(url.pathname)?.[1];
    const table = `public.${identifier(relation)}`;
    const params = url.searchParams;
    if (method === 'POST') {
      const records = Array.isArray(data) ? data : [data];
      const columns = Object.keys(records[0]);
      const conflict = params.get('on_conflict')?.split(',');
      const upsert = conflict ? `on conflict (${conflict.map(identifier)}) do update set ${columns.filter(c => !conflict.includes(c)).map(c => `${identifier(c)}=excluded.${identifier(c)}`)}` : '';
      const { rows } = await db.query(`insert into ${table} (${columns.map(identifier)}) select ${columns.map(identifier)} from json_populate_recordset(null::${table}, $1) ${upsert} returning *`, [JSON.stringify(records)]);
      return Response.json(rows);
    }
    const values = [];
    const bind = value => `$${values.push(value)}`;
    const filters = [];
    for (const [k,v] of params) {
      if (['order','select','limit'].includes(k)) continue;
      if (v.startsWith('eq.')) filters.push(`${identifier(k)}=${bind(v.slice(3))}`);
      else {
        const match = /^(not\.)?in\.\(([^)]+)\)$/.exec(v);
        assert.ok(match, 'supported scoped filter');
        filters.push(`${identifier(k)} ${match[1] ? 'not in' : 'in'} (${match[2].split(',').map(bind)})`);
      }
    }
    const where = filters.length ? `where ${filters.join(' and ')}` : '';
    const columns = params.get('select');
    const select = !columns || columns === '*' ? '*' : columns.split(',').map(identifier).join(',');
    const order = params.has('order') ? `order by ${params.get('order').split(',').map(identifier)}` : '';
    let sql = `select ${select} from ${table} ${where} ${order}`;
    if (method === 'PATCH') sql = `update ${table} set ${Object.entries(data).map(([k,v]) => `${identifier(k)}=${bind(v)}`)} ${where} returning *`;
    if (method === 'DELETE') sql = `delete from ${table} ${where} returning *`;
    if (method !== 'GET') assert.ok(filters.length, 'never write unscoped');
    // PostgREST returns PostgreSQL's JSON date representation, not a JS Date timestamp.
    if(method==='GET') return Response.json((await db.query(`select to_jsonb(row_data) as body from (${sql}) row_data`,values)).rows.map(r=>r.body));
    const { rows } = await db.query(sql, values);
    return Response.json(rows);
  };
}

const secret = () => randomBytes(24).toString('hex');
const env = () => ({ E2E_SUPABASE_URL: 'http://127.0.0.1:54321', E2E_SERVICE_ROLE_KEY: secret(),
  E2E_SUPABASE_PUBLISHABLE_KEY: secret(), E2E_USER_PASSWORD: secret() });

async function snapshot(db) {
  const tables = ['auth.users','profiles','tournaments','tournament_memberships','notification_jobs','courses','tees','holes','matches','legacy_editions','legacy_results'];
  return Promise.all(tables.map(async table => (await db.query(`select to_jsonb(t) as v from ${table} t order by to_jsonb(t)::text`)).rows));
}

test('creates only the four unassigned candidates and a nonplaying organizer; readbacks and teardown stay on owned rows', { timeout: 90_000 }, async () => {
  // Existing shared state, including a different organizer, a 2099 open tournament and the planned 2027 archive.
  const { db } = await createMixedEntryFixture();
  try {
    const before = await snapshot(db);
    const preview = async () => (await db.query('select public.get_public_tournament_preview() as preview')).rows[0].preview;
    const publicBefore = await preview();
    const config = env();
    let entered = false;
    await withCompetitionFixture(async f => {
      entered = true;
      const people = [f.organizer, ...f.players];
      assert.equal(new Set(people.map(p => p.id)).size, 5);
      assert.equal(new Set(people.map(p => p.email)).size, 5);
      assert.ok(f.captains.blue === f.players[0] && f.captains.white === f.players[1] && f.member === f.players[2]);
      const users = await f.read.profiles();
      assert.equal(users.length, 5);
      assert.deepEqual(users.map(p => p.role).sort(), ['admin','player','player','player','player']);
      const roster = await f.read.memberships();
      assert.equal(roster.length, 5, 'exclude even the pre-existing auto-enrolled global organizer from the new root');
      assert.equal(roster.filter(p => p.status === 'active').length, 4);
      for (const p of f.players) assert.ok(roster.some(m => m.user_id === p.id && m.status === 'active' && m.team === null && m.role === 'player'));
      const t = await f.read.tournament();
      assert.ok(t.id === f.tournament.id && t.created_by === f.organizer.id && t.edition_year === 2027 && t.status === 'live');
      assert.ok(isDeepStrictEqual(await preview(), publicBefore), 'do not displace the public tournament preview');
      const tee = await f.read.tee();
      assert.ok(tee.id === f.tee.id && tee.course_id === f.course.id);
      assert.deepEqual([tee.rating_category, Number(tee.rating), tee.slope, tee.rating_par, tee.par, tee.yardage], ['M',72,113,72,72,6300]);
      assert.deepEqual((await f.read.holes()).map(h => [h.hole_number,h.stroke_index,h.par,h.yardage]),
        Array.from({ length: 18 }, (_, i) => [i+1,i+1,4,350]));
      assert.deepEqual(await f.read.matches(), []);
      assert.deepEqual(await f.read.archive(), { edition: null, results: [] });
      assert.equal((await f.read.tournamentRows('tournament_memberships', 'user_id')).length, 5);
      assert.throws(() => f.read.tournamentRows('../rpc/anything'), /table name/);
    }, config, databaseTransport(db, config));
    assert.ok(entered, 'run the journey only after the actual fixture dependencies are ready');
    assert.ok(isDeepStrictEqual(await snapshot(db), before), 'the shared fixture, catalog, notification jobs and archive must be unchanged after teardown');
  } finally { await db.close(); }
});

test('partial seed and failing browser callbacks both restore pre-existing state; archive mode refuses the shared lane before writing', { timeout: 90_000 }, async () => {
  const { db } = await createMixedEntryFixture();
  try {
    const before = await snapshot(db);
    const config = env();
    const unused = () => { throw new Error('unexpected journey'); };
    await assert.rejects(withCompetitionFixture(unused, config, databaseTransport(db, config, ({ url, method }) =>
      url.pathname === '/rest/v1/holes' && method === 'POST' ? Response.json({}, { status: 409 }) : undefined)), /POST holes returned HTTP 409/);
    assert.ok(isDeepStrictEqual(await snapshot(db), before), 'partial creation must be rolled back');
    await assert.rejects(withCompetitionFixture(() => { throw new Error('landing failed'); }, config, databaseTransport(db, config)), /landing failed/);
    assert.ok(isDeepStrictEqual(await snapshot(db), before), 'a missing UI control must not leave a second selectable edition');
    const archiveConfig = { ...config, E2E_COMPETITION_ARCHIVE_LANE: '1' };
    let writes = 0;
    const transport = databaseTransport(db, archiveConfig, ({ method }) => { if (method !== 'GET') ++writes; });
    await assert.rejects(withCompetitionFixture(unused, archiveConfig, transport), /fresh standalone stack/);
    assert.equal(writes, 0, 'never consume the 2027 archive that the Texas journey needs');
  } finally { await db.close(); }
});

// A fresh standalone stack has the migration-owned, unclaimed planned 2027 edition,
// but *no* Auth users or tournaments. Do not clear the other tests' shared fixture.
async function emptyStack() {
  const db = new PGlite({ extensions: { btree_gist, pgcrypto } });
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role;
      create schema extensions; create schema auth; create schema storage;
      create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}');
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
      create function auth.role() returns text language sql stable as $$ select current_setting('request.jwt.claim.role',true) $$;
      create function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
      create table storage.objects(id uuid primary key,bucket_id text,name text,owner uuid,metadata jsonb,created_at timestamptz,updated_at timestamptz);
      create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
      create function storage.foldername(name text) returns text[] language sql immutable as $$ select string_to_array(name,'/') $$;`);
    const dir = new URL('../supabase/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter(n => /^\d+_.*\.sql$/.test(n)).sort()) await db.exec(await readFile(new URL(file, dir), 'utf8'));
    return db;
  } catch (error) { await db.close(); throw error; }
}

test('Friday browser fixture starts with a real unentered index, an active organizer and zero scheduled cards', async t => {
  const db=await emptyStack();t.after(()=>db.close());
  const config={...env(),E2E_COMPETITION_ARCHIVE_LANE:'1',E2E_COMPETITION_JOURNEY:'weekend'};
  await withCompetitionFixture(async f=>{
    assert.equal(f.weekendLane,true,'dispatch the Friday browser journey, not a second run of the legacy archive');
    const roster=await f.read.memberships();
    assert.ok(roster.some(m=>m.user_id===f.organizer.id && m.role==='admin' && m.status==='active' && m.team===null));
    assert.equal(roster.filter(m=>m.role==='player'&&m.status==='active'&&m.team===null).length,4);
    const profiles=await f.read.profiles();
    assert.deepEqual(profiles.filter(p=>p.handicap_needs_entry).map(p=>p.id),[f.players[3].id]);
    assert.equal(Number(profiles.find(p=>p.id===f.players[3].id).handicap_index),0,'fresh signup is not the same as confirmed scratch');
    assert.deepEqual(await f.read.matches(),[]);assert.deepEqual(await f.read.playerRounds(),[]);
    assert.equal(typeof f.read.matchNotices,'function','the release gate needs a read-only query for this edition’s match outbox');
    assert.deepEqual(await f.read.matchNotices(),[],'membership notices are not notifications about a match');
  },config,databaseTransport(db,config));
});

test('standalone failure retires only its exact tournament and leaves the planned archive alone for stack destruction', { timeout: 90_000 }, async () => {
  const db = await emptyStack();
  try {
    const config = { ...env(), E2E_COMPETITION_ARCHIVE_LANE: '1' };
    let owned;
    await assert.rejects(withCompetitionFixture(async f => {
      assert.equal(f.archiveLane, true);
      owned = f.tournament.id;
      const publicCup=(await db.query('select public.get_public_tournament_preview() as cup')).rows[0].cup;
      assert.equal(publicCup?.tournament?.name,f.tournament.name,'only the standalone edition must be eligible for the public scoreboard check');
      assert.deepEqual(publicCup.totals,{blue:0,white:0,target:null});
      throw new Error('an incomplete journey');
    }, config, databaseTransport(db, config)), /an incomplete journey/);
    assert.deepEqual((await db.query('select status from tournaments where id=$1', [owned])).rows, [{ status: 'archived' }]);
    assert.equal((await db.query('select count(*)::int as n from legacy_editions where source_tournament_id=$1', [owned])).rows[0].n, 0);
  } finally { await db.close(); }
});

test('standalone archive readback resolves the exact source tournament and does not undo a protected completion', { timeout: 90_000 }, async () => {
  const db = await emptyStack();
  try {
    const config = { ...env(), E2E_COMPETITION_ARCHIVE_LANE: '1' };
    let owned;
    await withCompetitionFixture(async f => {
      owned = f.tournament.id;
      // A baseline finalized singles match exercises only the archive readback hook, not a feature journey.
      const match = randomUUID(), segment = randomUUID();
      await db.query(`insert into matches(id,tournament_id,name,session,format,scoring_mode,status)
        values($1,$2,'Disposable final','Morning','singles','gross','final')`, [match, owned]);
      await db.query(`insert into match_segments(id,match_id,segment_number,start_hole,end_hole,format,scoring_mode,point_value,status,differential,holes_played)
        values($1,$2,1,1,18,'singles','gross',1,'final',1,18)`, [segment, match]);
      for (const [i, side] of ['cardinal','silver'].entries()) await db.query(`insert into match_segment_players(segment_id,user_id,team,side,playing_order)
        values($1,$2,$3,$3,$4)`, [segment, f.players[i].id, side, i+1]);
      await db.query("select set_config('request.jwt.claim.sub', $1, false)", [f.organizer.id]);
      await db.query('select public.complete_tournament_archive($1)', [owned]);
      const { edition, results } = await f.read.archive();
      assert.ok(edition.source_tournament_id === owned && edition.published === true && Number(edition.cardinal_total) === 1);
      assert.equal(results.length, 1);
      assert.ok(results[0].edition_id === edition.id && results[0].source_match_id === match && results[0].source_segment_id === segment);
    }, config, databaseTransport(db, config));
    assert.deepEqual((await db.query('select status from tournaments where id=$1', [owned])).rows, [{ status: 'complete' }]);
    assert.equal((await db.query('select count(*)::int as n from legacy_editions where source_tournament_id=$1', [owned])).rows[0].n, 1);
  } finally { await db.close(); }
});
