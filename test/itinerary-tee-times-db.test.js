import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';

const migrations = new URL('../supabase/migrations/', import.meta.url);
const optional = 'Optional, non-competition round.';
const oldMatchbox = "Tobacco Road's 12-hole par-3 course. One foursome.";
const courseLabel = 'Tobacco Road’s 12-hole par-3 course.';
const privateNote = 'Only members can read this fixture note.';
const iso = value => new Date(value).toISOString();
const thursday = clock => `2027-03-18T${clock}:00-04:00`;
const matchboxTimes = ['11:52', '16:32'].map(thursday).map(iso);
const tobaccoTimes = ['14:12', '14:24', '14:36'].map(thursday).map(iso);

async function migrate(db, version) {
  for (const name of (await readdir(migrations)).filter(n => n.startsWith(`${version}_`) && n.endsWith('.sql')).sort()) {
    await db.exec(await readFile(new URL(name, migrations), 'utf8'));
  }
}
const rows = async (db, sql, args = []) => (await db.query(sql, args)).rows;
const preview = db => db.transaction(async tx => {
  await tx.exec('set local role anon');
  return (await rows(tx, 'select public.get_public_tournament_preview() as p'))[0].p;
});
async function snapshot(db) {
  const state = {};
  for (const table of ['tournaments', 'tournament_events', 'notification_jobs', 'notification_deliveries']) {
    // JSON in Postgres retains the full timestamp precision, not just JS milliseconds.
    state[table] = (await rows(db, `select to_jsonb(r) as r from public.${table} r order by id`)).map(({ r }) => r);
  }
  return state;
}
const access = db => rows(db, `select p.oid, p.proowner, p.proacl::text, p.provolatile, p.prosecdef, p.proconfig,
  has_table_privilege('anon',e.oid,'select') as anonymous_table_read, e.relacl::text, e.relrowsecurity,
  (select array_agg(r.oid order by r.oid) from pg_proc r where r.pronamespace='public'::regnamespace and
    (has_function_privilege('anon',r.oid,'execute') or has_function_privilege('authenticated',r.oid,'execute'))) as client_rpcs
  from pg_proc p, pg_class e where p.oid='public.get_public_tournament_preview()'::regprocedure and e.oid='public.tournament_events'::regclass`);
const notificationTriggers = db => rows(db, `select tgname, tgenabled, pg_get_triggerdef(oid), pg_get_functiondef(tgfoid)
  from pg_trigger where tgrelid='public.tournament_events'::regclass
  and tgname in ('enqueue_event_notifications','touch_tournament_event_notification_time') order by tgname`);

async function field(t) {
  const f = await createMixedEntryFixture({ throughMigration: 61 });
  t.after(() => f.db.close());
  const { db, tournament } = f;
  await db.exec("set time zone 'Asia/Tokyo'"); // The Thursday anchors are Friday in this session.
  const { id: match } = await f.plan();
  await db.query('update public.matches set starts_at=$1 where id=$2', [thursday('09:00'), match]);
  await db.query(`update public.tournaments set name='Hereford Cup 2027', slug='hereford-cup-2027', edition_year=2027,
    starts_on='2027-03-18', ends_on='2027-03-21', status='live' where id=$1`, [tournament]);
  const [{ id: other }] = await rows(db, `insert into public.tournaments(name,slug,edition_year,starts_on,ends_on,status,created_by)
    values('Another trip','another-trip',2027,'2027-03-18','2027-03-21','open',$1) returning id`, [f.admin]);
  const [{ id: course }] = await rows(db, "select id from public.courses where name='Tobacco Road Golf Club'");
  const seeds = [
    ['Tobacco Road', 'golf', thursday('13:00'), 'tbd', optional, course],
    ['The Matchbox', 'golf', thursday('16:32'), 'exact', oldMatchbox, null],
    ['Thistle Dhu putting course', 'activity', thursday('19:00'), 'tbd', null, null],
    ['Dinner at The Deuce', 'meal', thursday('20:00'), 'exact', null, null],
    ['The Matchbox', 'golf', '2027-03-19T16:32:00-04:00', 'approximate', 'Friday outing.', course],
  ];
  const ids = [];
  for (const trip of [tournament, other]) {
    for (const seed of seeds) {
      const [{ id }] = await rows(db, `insert into public.tournament_events
        (tournament_id,title,event_type,starts_at,time_precision,public_details,course_id,notes)
        values($1,$2,$3,$4,$5,$6,$7,$8) returning id`, [trip, ...seed, privateNote]);
      if (trip === tournament) ids.push(id);
    }
  }
  const [tobacco, matchbox] = ids;
  await db.query(`insert into public.tournament_events(tournament_id,title,starts_at,status,is_competitive,notes) values
    ($1,'The Matchbox','2027-03-18 07:00-04','cancelled',false,$2),
    ($1,'Tobacco Road','2027-03-18 18:00-04','scheduled',true,$2),
    ($1,'Outside the trip','2027-03-22 07:00-04','scheduled',false,$2)`, [tournament, privateNote]);
  // Retain the deployed keys even when this test runs after the trip (017 then creates none).
  await db.query(`insert into public.notification_jobs(tournament_id,notification_type,source_type,source_id,
    idempotency_key,subject,body,scheduled_for) select tournament_id,'reminder','event',id,
    format('event-reminder:%s:%s',id,extract(epoch from starts_at)),'Existing reminder','Existing body',starts_at-interval '12 hours'
    from public.tournament_events where id=any($1::uuid[]) on conflict (idempotency_key) do nothing`, [[tobacco, matchbox]]);
  await db.query("update public.notification_jobs set status='cancelled' where source_id=$1 and notification_type='reminder'", [tobacco]);
  const [{ id: sent }] = await rows(db, `insert into public.notification_jobs(tournament_id,notification_type,source_type,source_id,
    idempotency_key,subject,body,status) values($1,'schedule_change','event',$2,'prior-change','Prior notice','Prior body','expanded') returning id`, [tournament, matchbox]);
  await db.query(`insert into public.notification_deliveries(job_id,recipient_user_id,channel,status,sent_at)
    values($1,$2,'email','sent',now())`, [sent, f.blue]);
  await migrate(db, '062');
  return { ...f, tobacco, matchbox, other };
}

test('063 publishes only the approved slots to both audiences without moving an anchor or touching the outbox', async t => {
  const { db, as, blue, tournament, tobacco, matchbox, other } = await field(t);
  const before = await snapshot(db), old = await preview(db), security = await access(db);
  const existingTriggers = await notificationTriggers(db);
  assert.equal(existingTriggers.length, 2);
  assert.equal(old.matches.length, 1, 'exercise a populated match/segment projection');
  assert.ok(old.matches[0].segments.length > 0);
  const [road, box, ...otherEvents] = old.events;
  assert.equal(road.title, 'Tobacco Road');
  assert.equal(road.course, 'Tobacco Road Golf Club');
  assert.equal(box.publicDetails, `${optional} ${oldMatchbox}`, 'start from the actual 062 copy');
  const reminder = id => before.notification_jobs.find(j => j.source_id === id && j.notification_type === 'reminder');
  assert.equal(reminder(tobacco).status, 'cancelled');
  assert.equal(reminder(matchbox).status, 'queued');
  assert.equal(before.notification_deliveries[0].status, 'sent');
  assert.equal(security[0].anonymous_table_read, false);

  await migrate(db, '063');
  const after = await snapshot(db), actual = await preview(db);
  assert.deepEqual(actual.events.map(e => e.title), [box.title, road.title, ...otherEvents.map(e => e.title)]);
  for (const [index, original, times, course] of [[0, box, matchboxTimes, courseLabel], [1, road, tobaccoTimes, road.course]]) {
    const e = actual.events[index];
    assert.ok(Array.isArray(e.teeTimes));
    for (const time of e.teeTimes) assert.match(time, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/);
    assert.deepEqual(e.teeTimes.map(iso), times);
    assert.deepEqual(e, { ...original, course, publicDetails: optional, timePrecision: 'exact', startsAt: e.teeTimes[0], teeTimes: e.teeTimes });
  }
  assert.deepEqual(actual, { ...old, events: [...actual.events.slice(0, 2), ...otherEvents] }, 'no other public keys, events, matches or totals change');
  assert.ok(!JSON.stringify(actual).includes(privateNote));
  assert.deepEqual(await access(db), security, 'preserve RPC identity, owner, ACL, stability, definer and search path');
  assert.deepEqual(await notificationTriggers(db), existingTriggers);
  assert.deepEqual(await as(blue, 'select * from public.tournament_events where tournament_id=$1', [other]), [], 'same-year control stays member-scoped');
  const member = await as(blue, 'select * from public.tournament_events where tournament_id=$1', [tournament]);
  for (const [id, times, label] of [[matchbox, matchboxTimes, courseLabel], [tobacco, tobaccoTimes, null]]) {
    const e = member.find(row => row.id === id);
    assert.deepEqual(e.tee_times.map(iso), times);
    assert.equal(e.tee_course_label, label);
    assert.equal(e.public_details, optional);
    assert.equal(e.notes, privateNote);
  }
  const expected = before.tournament_events.map((e, i) => {
    const published = e.id === tobacco || e.id === matchbox;
    return { ...e, tee_times: published ? actual.events[e.id === matchbox ? 0 : 1].teeTimes : null,
      tee_course_label: e.id === matchbox ? courseLabel : null, public_details: published ? optional : e.public_details,
      updated_at: published ? after.tournament_events[i].updated_at : e.updated_at };
  });
  assert.deepEqual(after, { ...before, tournament_events: expected }, 'including all anchors, flags, other trips/days and entire notification histories');
  await migrate(db, '063');
  assert.deepEqual(await snapshot(db), after, 'no event timestamp or outbox write on replay');
  assert.deepEqual(await preview(db), actual);
});

test('a course label by itself never changes an ordinary public card', async t => {
  const { db, tournament } = await field(t);
  // Partial schema from an earlier install: do not rewrite an unrelated row just to ignore its label.
  await db.exec('alter table public.tournament_events add column tee_course_label text');
  await db.query(`update public.tournament_events set tee_course_label='Unused venue label'
    where tournament_id=$1 and public_details='Friday outing.'`, [tournament]);
  const friday = async () => (await preview(db)).events.find(e => e.publicDetails === 'Friday outing.');
  const old = await friday();
  assert.equal(old.course, 'Tobacco Road Golf Club');
  await migrate(db, '063');
  assert.deepEqual(await friday(), old);
});

test('a preexisting timezone-free slot column is drift, not a compatible schema', async t => {
  const { db, tournament } = await field(t);
  await db.query("update public.tournaments set slug='another-edition' where id=$1", [tournament]);
  await db.exec('alter table public.tournament_events add column tee_times timestamp[]');
  await expectAtomicFailure(db, /tee column definitions/i);
});

test('tee slots are nullable typed instants, strictly increasing on the event’s Eastern day', async t => {
  const { db, as, admin, tournament, matchbox } = await field(t);
  await migrate(db, '063');
  assert.deepEqual(await rows(db, `select column_name, udt_name, is_nullable, column_default from information_schema.columns
    where table_schema='public' and table_name='tournament_events' and column_name in ('tee_course_label','tee_times') order by column_name`), [
    { column_name: 'tee_course_label', udt_name: 'text', is_nullable: 'YES', column_default: null },
    { column_name: 'tee_times', udt_name: '_timestamptz', is_nullable: 'YES', column_default: null },
  ]);
  const update = literal => as(admin, 'update public.tournament_events set tee_times=$2::text::timestamptz[] where id=$1 returning tee_times', [matchbox, literal]);
  const first = '2027-03-18T15:52:00Z', last = '2027-03-19T03:59:00Z'; // 11:59 PM Thursday in Pinehurst.
  for (const bad of ['{}', `{${last},${first}}`, `{${first},${thursday('11:52')}}`, `{${first},NULL}`,
    '{infinity}', `{${first},2027-03-19T04:00:00Z}`, `{{${first},${last}}}`, `[0:0]={${first}}`]) {
    await assert.rejects(update(bad), { code: '23514' }, bad);
  }
  await assert.rejects(as(admin, `insert into public.tournament_events(tournament_id,title,starts_at,tee_times)
    values($1,'Invalid day',$2,array[timestamptz '2027-03-19 04:00Z'])`, [tournament, thursday('13:00')]), { code: '23514' });
  const [valid] = await update(`{${first},${last}}`);
  assert.deepEqual(valid.tee_times.map(iso), [iso(first), iso(last)]);
});

test('ordinary organizer edits keep unrelated metadata, clear stale slots, and accept a same-write replacement', async t => {
  const { db, as, admin, matchbox, tee } = await field(t);
  await migrate(db, '063');
  const update = async (clause, args = []) => (await as(admin, `update public.tournament_events set ${clause} where id=$1 returning *`, [matchbox, ...args]))[0];
  const note = await update("public_details='Organizer copy'");
  assert.deepEqual(note.tee_times.map(iso), matchboxTimes);
  assert.equal(note.tee_course_label, courseLabel);
  for (const [change, restore] of [
    ["starts_at='2027-03-18 17:00-04'", "starts_at='2027-03-18 16:32-04'"],
    ["ends_at='2027-03-18 18:00-04'", 'ends_at=null'],
    ["time_precision='tbd'", "time_precision='exact'"],
    ["status='cancelled'", "status='scheduled'"],
  ]) {
    const e = await update(change);
    assert.deepEqual([e.tee_times, e.tee_course_label], [null, null], change);
    await update(`${restore}, tee_times=$2::timestamptz[], tee_course_label=$3`, [matchboxTimes, courseLabel]);
  }
  // With replacement times a venue change still must not carry the old venue label forward.
  const replacement = ['2027-03-19T08:30:00-04:00', '2027-03-19T09:00:00-04:00'];
  const moved = await update('starts_at=$2, course_id=$3, tee_times=$4::timestamptz[]', [replacement[1], tee.course_id, replacement]);
  assert.deepEqual(moved.tee_times.map(iso), replacement.map(iso));
  assert.equal(moved.tee_course_label, null);
  const card = async () => (await preview(db)).events.find(e => e.publicDetails === 'Organizer copy');
  assert.equal((await card()).course, 'Fixture links');
  assert.deepEqual((await card()).teeTimes.map(iso), replacement.map(iso));
  await update("starts_at='2027-03-20 11:00-04', time_precision='approximate'");
  const ordinary = await card();
  assert.equal('teeTimes' in ordinary, false);
  assert.equal(ordinary.timePrecision, 'approximate');
  assert.equal(iso(ordinary.startsAt), iso('2027-03-20T11:00:00-04:00'));
});

async function expectAtomicFailure(db, error) {
  const before = await snapshot(db), old = await preview(db);
  await assert.rejects(migrate(db, '063'), error);
  await db.exec('rollback'); // The failed migration owns an explicit transaction.
  assert.deepEqual(await snapshot(db), before, 'even added columns, an earlier target and historical deliveries roll back');
  assert.deepEqual(await preview(db), old);
}

test('lost, edited and ambiguous Thursday rows abort the entire upgrade', async t => {
  const { db, tobacco, tournament } = await field(t);
  for (const [change, restore, error] of [
    ["public_details='Organizer correction'", 'public_details=$2', /details changed/i],
    ["time_precision='approximate'", "time_precision='tbd'", /schedule changed/i],
    ["ends_at='2027-03-18 17:00-04'", 'ends_at=null', /schedule changed/i],
    ["starts_at='2027-03-18 13:05-04'", "starts_at='2027-03-18 13:00-04'", /schedule changed/i],
  ]) {
    await db.query(`update public.tournament_events set ${change} where id=$1`, [tobacco]);
    await expectAtomicFailure(db, error);
    await db.query(`update public.tournament_events set ${restore} where id=$1`, restore.includes('$2') ? [tobacco, optional] : [tobacco]);
  }
  // Duplicate on Thursday evening (already Friday UTC); a predicate on the exact anchor would miss it.
  const [{ id: duplicate }] = await rows(db, `insert into public.tournament_events(tournament_id,title,starts_at,public_details)
    values($1,'Tobacco Road','2027-03-19 02:00Z',$2) returning id`, [tournament, optional]);
  await expectAtomicFailure(db, /expected one.*Tobacco Road/i);
  await db.query('delete from public.tournament_events where id=any($1::uuid[])', [[duplicate, tobacco]]);
  await expectAtomicFailure(db, /expected one.*Tobacco Road/i);
});

test('neither a stale nor a misattributed reminder key can replace the existing queued or cancelled anchor', async t => {
  const { db, matchbox, tobacco, other, tournament } = await field(t);
  for (const event of [tobacco, matchbox]) {
    const [job] = await rows(db, `select id, idempotency_key from public.notification_jobs where source_id=$1
      and source_type='event' and notification_type='reminder'`, [event]);
    await db.query('update public.notification_jobs set idempotency_key=$2 where id=$1', [job.id, `${job.idempotency_key}:older`]);
    await expectAtomicFailure(db, /missing existing reminder/i);
    await db.query('update public.notification_jobs set idempotency_key=$2, tournament_id=$3 where id=$1', [job.id, job.idempotency_key, other]);
    await expectAtomicFailure(db, /missing existing reminder/i);
    await db.query('update public.notification_jobs set tournament_id=$2 where id=$1', [job.id, tournament]);
  }
});

test('063 never updates another trip, another edition, or the canonical trip after archival', async t => {
  const { db, tournament } = await field(t);
  for (const [condition, restore] of [
    ["slug='different-trip'", "slug='hereford-cup-2027'"],
    ['edition_year=2028', 'edition_year=2027'],
    ["status='archived'", "status='live'"],
    ["status='complete'", "status='live'"],
  ]) {
    await db.query(`update public.tournaments set ${condition} where id=$1`, [tournament]);
    const before = await snapshot(db), old = await preview(db);
    await migrate(db, '063');
    assert.deepEqual(await snapshot(db), { ...before, tournament_events: before.tournament_events.map(e => ({ ...e, tee_times: null, tee_course_label: null })) }, condition);
    assert.deepEqual(await preview(db), old);
    await db.query(`update public.tournaments set ${restore} where id=$1`, [tournament]);
  }
});

test('063 installs tee times without publishing on an undated, empty canonical itinerary', async t => {
  const { db, tournament } = await field(t);
  await db.query("update public.tournaments set status='open', starts_on=null, ends_on=null where id=$1", [tournament]);
  await db.query('delete from public.tournament_events where tournament_id=$1', [tournament]);
  const before = await snapshot(db), old = await preview(db);
  await migrate(db, '063');
  assert.deepEqual(await snapshot(db), { ...before, tournament_events: before.tournament_events.map(e => ({ ...e, tee_times: null, tee_course_label: null })) });
  assert.deepEqual(await preview(db), old);

  // The first event an organizer adds later can already use the new columns and public RPC projection.
  await db.query("update public.tournaments set status='live', starts_on='2027-03-18', ends_on='2027-03-21' where id=$1", [tournament]);
  await db.query(`insert into public.tournament_events(tournament_id,title,starts_at,tee_times)
    values($1,'First outing',$2,array[$2::timestamptz])`, [tournament, thursday('09:00')]);
  const [outing] = (await preview(db)).events;
  assert.deepEqual(outing.teeTimes, [outing.startsAt]);
});

test('063 still rejects an undated itinerary with a lone meal, or an empty one with any trip dates', async t => {
  const { db, tournament } = await field(t);
  await db.query('update public.tournaments set starts_on=null, ends_on=null where id=$1', [tournament]);
  await db.query("delete from public.tournament_events where tournament_id=$1 and event_type <> 'meal'", [tournament]);
  await expectAtomicFailure(db, /canonical trip dates changed/i);

  await db.query('delete from public.tournament_events where tournament_id=$1', [tournament]);
  for (const [start, end, error] of [
    ['2027-03-18', null, /trip dates/i], [null, '2027-03-21', /trip dates/i],
    [null, '2027-03-22', /trip dates/i], ['2027-03-18', '2027-03-22', /trip dates/i],
    ['2027-03-18', '2027-03-21', /expected one.*The Matchbox/i],
  ]) {
    await db.query('update public.tournaments set starts_on=$2, ends_on=$3 where id=$1', [tournament, start, end]);
    await expectAtomicFailure(db, error);
  }
});

test('drifted canonical trip dates or public projection abort instead of partially publishing', async t => {
  const { db, tournament } = await field(t);
  await db.query("update public.tournaments set ends_on='2027-03-22' where id=$1", [tournament]);
  await expectAtomicFailure(db, /trip dates/i);
  await db.query("update public.tournaments set ends_on='2027-03-21' where id=$1", [tournament]);
  const [{ def }] = await rows(db, "select pg_get_functiondef('public.get_public_tournament_preview()'::regprocedure) as def");
  const revised = def.replace("'endsAt', event_record.ends_at", "'endsAt', event_record.ends_at::timestamptz");
  assert.notEqual(revised, def);
  await db.exec(revised);
  await expectAtomicFailure(db, /unexpected public itinerary projection/i);
});

test('reapplication cannot restore a deliberately withdrawn or edited list', async t => {
  const { db, as, admin, tobacco } = await field(t);
  await migrate(db, '063');
  await as(admin, 'update public.tournament_events set tee_times=null where id=$1', [tobacco]);
  await expectAtomicFailure(db, /partially published/i);
  await as(admin, 'update public.tournament_events set tee_times=$2::timestamptz[] where id=$1', [tobacco, [thursday('15:00')]]);
  await expectAtomicFailure(db, /details changed/i);
});
