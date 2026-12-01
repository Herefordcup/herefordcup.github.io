import test from 'node:test';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';

const newTrip = async f => (await f.as(f.admin, `insert into public.tournaments(name,slug,edition_year,status,created_by)
  values ('Synthetic Cup','hereford-cup-2027',2027,'setup',$1) returning id`,[f.admin]))[0].id;
const rules = async (f,trip) => (await f.db.query('select * from public.tournament_rules where tournament_id=$1 order by sort_order,id',[trip])).rows;
const guide = row => row.title === 'Skills contest points';
function describesOutcomes(text) {
  assert.match(text,/organizer.*winner/is,'members need to know who records the winner');
  assert.match(text,/can (?:change|adjust|choose).*points/i,'the usual award must not read like an unchangeable payout');
  assert.match(text,/second and third.*(?:optional|if|when)/i,'a winner can be posted without a three-person podium');
  assert.match(text,/1 point.*0\.5/is); assert.match(text,/Long Drive is optional/i);
}

test('new Pinehurst Cup rules describe editable skills awards and do not create an event',async t=>{
  const f=await createMixedEntryFixture();t.after(()=>f.db.close());const trip=await newTrip(f);
  const rows=await rules(f,trip);assert.equal(rows.filter(guide).length,1);describesOutcomes(rows.find(guide).body);
  assert.deepEqual((await f.db.query('select id from public.skills_contests where tournament_id=$1',[trip])).rows,[]);
});

const migrate = async f => f.db.exec(await readFile(new URL('../supabase/migrations/058_skills_outcome_rule_copy.sql',import.meta.url),'utf8'));
test('a temporary installer can be retired before an organizer creates the Cup and receives the new skills guide',async t=>{
  const f=await createMixedEntryFixture({throughMigration:57});t.after(()=>f.db.close());
  await f.db.exec('create role fixture_rule_installer nologin superuser; set role fixture_rule_installer');
  try {await migrate(f);} finally {await f.db.exec('reset role');}
  await f.db.exec('drop role fixture_rule_installer');
  const trip=await newTrip(f);describesOutcomes((await rules(f,trip)).find(guide).body);
  assert.deepEqual((await f.db.query("select has_function_privilege('authenticated','public.update_2027_skills_guide(uuid)','execute') as member")).rows,[{member:false}]);
});
test('upgrade revises only untouched live guidance in place; replay preserves subsequent organizer edits',async t=>{
  const f=await createMixedEntryFixture({throughMigration:56});t.after(()=>f.db.close());const trip=await newTrip(f);
  const before=await rules(f,trip), old=before.find(guide);assert.match(old.body,/confirms the podium/);
  await f.db.query('insert into public.tournament_rules(tournament_id,title,body) values($1,$2,$3)',[f.tournament,old.title,old.body]);
  const other=await rules(f,f.tournament);
  await migrate(f);
  const after=await rules(f,trip), changed=after.find(guide);describesOutcomes(changed.body);
  assert.deepEqual(after.filter(r=>r.id!==old.id),before.filter(r=>r.id!==old.id));
  assert.deepEqual([changed.id,changed.title,changed.sort_order,changed.created_at],[old.id,old.title,old.sort_order,old.created_at]);
  assert.deepEqual(await rules(f,f.tournament),other);
  // Even an organizer intentionally restoring the exact old wording after the update wins on replay.
  await f.db.query('update public.tournament_rules set body=$2 where id=$1',[old.id,old.body]);const customized=await rules(f,trip);
  await migrate(f);assert.deepEqual(await rules(f,trip),customized);
  assert.deepEqual((await f.db.query('select id from public.skills_contests')).rows,[]);
});

test('upgrade does not replace organizer-written, inactive or deleted skills guidance',async t=>{
  const f=await createMixedEntryFixture({throughMigration:56});t.after(()=>f.db.close());const trip=await newTrip(f);
  const {id,body}= (await rules(f,trip)).find(guide);
  await f.db.query("update public.tournament_rules set body='Ask the scoring desk.' where id=$1",[id]);
  await f.db.query("insert into public.tournament_rules(tournament_id,title,body,active) values($1,'2027 Cup: Skills contest points',$2,false)",[trip,body]);
  const manual=await rules(f,trip);await migrate(f);assert.deepEqual(await rules(f,trip),manual);
  await f.db.query('delete from public.tournament_rules where id=$1',[id]);const removed=await rules(f,trip);
  await migrate(f);assert.deepEqual(await rules(f,trip),removed);
});
