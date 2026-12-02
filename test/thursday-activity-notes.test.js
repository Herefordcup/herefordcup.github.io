import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';

const migration = new URL('../supabase/migrations/062_thursday_activity_notes.sql', import.meta.url);
const apply = async db => db.exec(await readFile(migration, 'utf8'));
const round = 'Optional, non-competition round.';
const matchbox = "Tobacco Road's 12-hole par-3 course. One foursome.";
const events = [
  ['Tobacco Road','golf','2027-03-18T13:00:00-04:00',round],
  ['The Matchbox','golf','2027-03-18T16:32:00-04:00',matchbox],
  ['Thistle Dhu putting course','activity','2027-03-18T19:00:00-04:00',null],
  ['Dinner at The Deuce','meal','2027-03-18T20:00:00-04:00',null], // Midnight Friday UTC, Thursday at Pinehurst.
  ['Dinner at The Deuce','meal','2027-03-19T20:00:00-04:00','Friday dinner.'],
];
async function field(t) {
  const f=await createMixedEntryFixture({throughMigration:61}); t.after(()=>f.db.close());
  const {db,tournament}=f, rows=async(sql,params=[]) => (await db.query(sql,params)).rows;
  await db.query(`update public.tournaments set name='Hereford Cup 2027',slug='hereford-cup-2027',edition_year=2027,
    starts_on='2027-03-18',ends_on='2027-03-21',status='live' where id=$1`,[tournament]);
  const [{id:control}]=await rows(`insert into public.tournaments(name, slug, edition_year,status,created_by) values('Control','other-trip',2027,'setup',$1) returning id`,[f.admin]);
  for(const trip of [tournament,control]) for(const [title,kind,at,detail] of events){
    await db.query(`insert into public.tournament_events(tournament_id,title,event_type,starts_at,public_details,notes) values($1,$2,$3,$4,$5,'Member-only fixture note')`,[trip,title,kind,at,detail]);
  }
  // Nonempty historical delivery is a stronger preservation check than comparing empty tables.
  const [{id:job}]=await rows(`insert into public.notification_jobs(tournament_id,notification_type,source_type,source_id,idempotency_key,subject,body,status)
    select $1,'schedule_change','event',id,'historical-fixture','Existing notice','Existing body','expanded' from public.tournament_events
    where tournament_id=$1 and title='The Matchbox' returning id`,[tournament]);
  await db.query("insert into public.notification_deliveries(job_id,recipient_user_id,channel,status,sent_at) values($1,$2,'email','sent',now())",[job,f.blue]);
  return { ...f, rows, capture: async()=>({events:await rows('select * from public.tournament_events order by id'),
    jobs:await rows('select * from public.notification_jobs order by id'), deliveries:await rows('select * from public.notification_deliveries order by id')}) };
}

test('only the three Thursday public notes change; copy reaches both readers without changing reminders or deliveries',async t=>{
  const f=await field(t), before=await f.capture();await apply(f.db);
  const publicEvents=await f.db.transaction(async tx=>{await tx.exec('set local role anon');return (await tx.query('select public.get_public_tournament_preview() as p')).rows[0].p.events;});
  const want=[round,`${round} ${matchbox}`,'Optional.','Optional.','Friday dinner.'];
  assert.deepEqual(publicEvents.map(e=>[e.title,e.publicDetails]),events.map(([title],i)=>[title,want[i]]));
  assert.equal(JSON.stringify(publicEvents).includes('Member-only fixture note'),false);
  const member=await f.as(f.blue,'select title,public_details,notes from public.tournament_events where tournament_id=$1 order by starts_at',[f.tournament]);
  assert.deepEqual(member.map(e=>e.public_details),want);assert.ok(member.every(e=>e.notes==='Member-only fixture note'));
  const after=await f.capture();assert.deepEqual(after.jobs,before.jobs);assert.deepEqual(after.deliveries,before.deliveries);
  const indexByTime=new Map(events.map((e,i)=>[Date.parse(e[2]),i]));
  assert.deepEqual(after.events.map((row,i)=>{
    const n=indexByTime.get(new Date(row.starts_at).valueOf());
    if(row.tournament_id!==f.tournament||![1,2,3].includes(n))return row;
    assert.equal(row.public_details,want[n]);return {...row,updated_at:before.events[i].updated_at,public_details:before.events[i].public_details};
  }),before.events);
  await apply(f.db);assert.deepEqual(await f.capture(),after,'a replay must not rewrite the rows a second time');
});

test('an intervening organizer edit or missing target prevents a partial copy refresh',async t=>{
  const f=await field(t);
  await f.db.query("update public.tournament_events set public_details='Organizer update' where tournament_id=$1 and title='Thistle Dhu putting course'",[f.tournament]);
  let original=await f.capture();await assert.rejects(apply(f.db),/existing public details/i);assert.deepEqual(await f.capture(),original);
  await f.db.query("update public.tournament_events set title='Rescheduled putting' where tournament_id=$1 and title='Thistle Dhu putting course'",[f.tournament]);
  original=await f.capture();await assert.rejects(apply(f.db),/expected one/i);assert.deepEqual(await f.capture(),original);
});

test('this copy edit cannot recreate a missing future reminder or edit a different trip',async t=>{
  const f=await field(t);
  const [{id,future}]=await f.rows("select id,starts_at>clock_timestamp() as future from public.tournament_events where tournament_id=$1 and title='Thistle Dhu putting course'",[f.tournament]);
  await f.db.query("delete from public.notification_jobs where source_id=$1 and source_type='event' and notification_type='reminder'",[id]);
  const before=await f.capture();
  if(future){await assert.rejects(apply(f.db),/missing existing reminder/i);assert.deepEqual(await f.capture(),before);}
  else {await apply(f.db);assert.deepEqual((await f.capture()).jobs,before.jobs);}
  await f.db.query("update public.tournaments set slug='unrelated-2027' where id=$1",[f.tournament]);
  const other=await f.capture();await apply(f.db);assert.deepEqual(await f.capture(),other);
});
