import { test } from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {createMixedEntryFixture} from '../scripts/e2e/mixed-entry-fixture.mjs';

// Fingerprint only the columns installed in 046. Adding a nullable scheduling
// field is fine; rewriting a saved pick, gross, timestamp or historical result is not.
const migrationDir=new URL('../supabase/migrations/',import.meta.url);
const q=s=>'"'+s.replaceAll('"','""')+'"';
async function snapshot(db,originalColumns) {
  const all={};
  for(const [table,cols] of originalColumns) all[table]=(await db.query(`select count(*)::int as n, md5(coalesce(jsonb_agg(to_jsonb(saved) order by to_jsonb(saved))::text,'[]')) as digest from (select ${cols.map(q).join(',')} from public.${q(table)}) saved`)).rows[0];
  return all;
}
test('upgrading a populated 046 tournament preserves its live card, pick history, contest, and earlier editions',async t=>{
  const f=await createMixedEntryFixture({throughMigration:46});t.after(()=>f.db.close());const {db,as,tournament,admin,blue,white,bluePartner,whitePartner,tee}=f;
  const ids=[blue,white,bluePartner,whitePartner];
  await db.query('update public.tournament_memberships set team=null where tournament_id=$1 and user_id=any($2)',[tournament,ids]);
  await db.query('update public.profiles set handicap_index=7 where id=any($1)',[ids]);
  const read=async(who,sql,params=[]) => (await as(who,`select ${sql} as value`,[tournament,...params]))[0].value;
  const d=await read(admin,"public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating')",[blue,white,[bluePartner,whitePartner]]);
  const first=await read(blue,'public.pick_captain_draft($1,$2,$3)',[bluePartner,d.version]);
  await read(white,'public.pick_captain_draft($1,$2,$3)',[whitePartner,first.version]);
  const card=await read(admin,"public.save_pair_scramble_match($1,$2,0,'Existing Friday group',$3,$4,$5,$6,'split',true)",[crypto.randomUUID(),tee.course_id,tee.id,[blue,bluePartner],[white,whitePartner]]);
  await read(blue,"public.submit_pair_scramble_gross($1,$2,1,'cardinal',1,4)",[card]);
  await read(admin,"public.start_skills_contest($1,'cradle')");
  const index=await db.query(`select t.table_name as name,array_agg(c.column_name::text order by c.ordinal_position) as cols from information_schema.tables t join information_schema.columns c using(table_schema,table_name) where t.table_schema='public' and t.table_type='BASE TABLE' group by t.table_name order by t.table_name`);
  const cols=index.rows.map(r=>[r.name,r.cols]);const before=await snapshot(db,cols);
  const state=async()=>[await read(blue,'public.get_captain_draft($1)'),await read(white,'public.get_pair_scramble_cards($1)'),await read(blue,'public.get_competition_totals($1)')];
  const initial=await state();assert.equal(initial[0].status,'complete');assert.equal(initial[1][0].holes[0].blue_score.gross,4);assert.ok(before.legacy_editions.n>0);
  const migrations=(await readdir(migrationDir)).filter(n=>/^\d+_.*\.sql$/.test(n)&&parseInt(n,10)>46).sort();
  assert.ok(migrations.some(n=>n.startsWith('047_')),'Friday sheet must have an additive production migration');
  for(const file of migrations)await db.exec(await readFile(new URL(file,migrationDir),'utf8'));
  assert.deepEqual(await snapshot(db,cols),before);assert.deepEqual(await state(),initial);
  assert.equal((await read(white,'public.get_friday_tee_sheet($1)')).sheet,null,'Installing the feature cannot publish a tee sheet');
});
