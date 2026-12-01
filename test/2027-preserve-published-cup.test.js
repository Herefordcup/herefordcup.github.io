import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';
import { playExistingFormats } from '../scripts/e2e/competition-ledger-fixture.mjs';

// Test a populated *canonical* edition. A same-year practice fixture alone would never
// take the new code path and could not prove an old score, podium or archive is safe.
const tracked = ['tournaments','tournament_events','tournament_rules','matches','match_segments','match_players','match_segment_players',
  'rounds','scores','score_correction_audit','match_result_audit','match_hole_outcomes','texas_scramble_sessions','texas_scramble_squads',
  'texas_scramble_hole_scores','pair_scramble_matches','pair_scramble_nines','pair_scramble_scores','skills_contests','skills_places',
  'skills_entries','skills_contest_audit','legacy_editions','legacy_results','captain_drafts','captain_draft_entries','friday_tee_sheets','friday_tee_groups'];
const migrationDir = new URL('../supabase/migrations/', import.meta.url);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function snapshot(db, columns) {
  const state={};
  for(const name of tracked){
    // Use all columns present on the released schema, including timestamps, source IDs and attribution.
    const fields=columns[name]; const {rows}=await db.query(`select ${fields} from public.${name} order by ${fields}`);
    state[name]={count:rows.length,hash:hash(rows)};
  }
  return state;
}

test('upgrading a published 048 Pinehurst Cup preserves its actual scorecards, old Cradle allocation and archived rows on replay', async t => {
  const f=await createMixedEntryFixture({throughMigration:48});t.after(()=>f.db.close());
  const {db,tournament}=f;
  await db.query("update public.tournaments set slug='hereford-cup-2027',edition_year=2027 where id=$1",[tournament]);
  const {ordinary}=await playExistingFormats(f); // includes an old, one-drive Texas card and a two-point back nine
  const {rows:[score]}=await db.query('select s.id,s.round_id from public.scores s join public.rounds r on r.id=s.round_id where r.match_id=$1 and r.user_id=$2 and s.hole_number=1',[ordinary.id,f.blue]);
  await f.as(f.admin,"select public.correct_hole_score($1,1,'Original signed card checked',5,false,$2)",[score.round_id,score.id]);
  const rpc=async (expr, ...args)=>(await f.as(f.admin,`select ${expr} as value`,[tournament,...args]))[0].value;
  const event=await rpc("public.start_skills_contest($1,'cradle')");let rev=1;
  const podium=[f.white,f.blue,f.whitePartner];
  for(const [i,p] of podium.entries()) rev=await rpc("public.save_skills_entry($1,$2,$3,$4,'qualifying',null,$5,null,null)",event,rev,p,21+i);
  await rpc('public.confirm_skills_podium($1,$2,$3,$4,true,$5,$6)',event,rev,podium,[1.5,1,0.5],'Placings checked against the original card.');
  const archive=()=>rpc('to_jsonb(public.complete_tournament_archive($1))');
  const original=await archive();assert.equal(original.published,true);
  const columns={};
  for(const name of tracked){
    const {rows}=await db.query("select quote_ident(column_name) as field from information_schema.columns where table_schema='public' and table_name=$1 order by ordinal_position",[name]);
    assert.ok(rows.length,name);columns[name]=rows.map(x=>x.field).join(',');
  }
  const before=await snapshot(db,columns);
  assert.ok(before.scores.count>0 && before.texas_scramble_hole_scores.count>0 && before.match_result_audit.count>0 && before.score_correction_audit.count>0);
  assert.equal(before.skills_places.count,3);assert.equal(before.skills_contests.count,1);
  const files=(await readdir(migrationDir)).filter(f=>/^(049|050|051|052)_.*\.sql$/.test(f)).sort();
  assert.deepEqual(files.map(f=>f.slice(0,3)),['049','050','051','052'],'exercise every part of the rules release against the populated database');
  const contracts=['save_match_plan_with_entry_modes','finalize_match_results','complete_match_if_ready','correct_hole_score',
    'save_texas_scramble_plan','select_texas_scramble_course_tee','publish_friday_tee_sheet','save_pair_scramble_match',
    'confirm_skills_podium','end_skills_without_points','complete_tournament_archive'];
  const api=async ()=>(await db.query(`select p.proname as name,p.oid::regprocedure::text as signature,p.proowner::regrole::text as owner,p.prosecdef as definer,
      has_function_privilege('anon',p.oid,'execute') as anon,has_function_privilege('authenticated',p.oid,'execute') as member,
      has_function_privilege('service_role',p.oid,'execute') as service
      from pg_proc p where p.pronamespace='public'::regnamespace and p.proname=any($1) order by signature`,[contracts])).rows;
  const oldApi=await api();assert.deepEqual(new Set(oldApi.map(p=>p.name)),new Set(contracts));
  for(let n=0;n<2;n++){
    for(const file of files) await db.exec(await readFile(new URL(file,migrationDir),'utf8'));
    assert.deepEqual(await snapshot(db,columns),before,'no historical score, choice, source, timestamp, or audit may change');
    assert.deepEqual(await api(),oldApi,'old RPC names, ownership and caller permissions must be preserved');
    assert.equal((await db.query('select count(*)::int as n from public.match_segments where match_stroke_cap is not null')).rows[0].n,0,'existing finalized scorecards must not acquire a new scoring contract');
    assert.deepEqual(await archive(),original,'replaying a recorded trip returns the original edition');
    assert.deepEqual(await snapshot(db,columns),before,'replay is read-only');
  }
  // The next release introduces side entry, not a transfer of an old player's
  // scores to a new reporter or an invitation to assign a tee to archived play.
  const next=(await readdir(migrationDir)).filter(n=>/^(053|054|055|056)_.*\.sql$/.test(n)).sort();
  assert.deepEqual(next.map(n=>n.slice(0,3)),['053','054','055','056'],'exercise the matchup-only release against the stored Cup');
  for(let n=0;n<2;n++) {
    for(const file of next) await db.exec(await readFile(new URL(file,migrationDir),'utf8'));
    assert.deepEqual(await snapshot(db,columns),before,'matchup-only play preserves the old competition and every saved score');
    assert.deepEqual((await db.query('select id from public.matches where cup_tee_id is not null')).rows,[]);
    assert.deepEqual((await db.query('select id from public.match_segments where match_stroke_cap is not null')).rows,[]);
    assert.deepEqual(await archive(),original,'an already published archive must not change to reflect new score entry');
    assert.deepEqual(await snapshot(db,columns),before);
  }
  const skills=(await readdir(migrationDir)).filter(n=>/^(057|058)_.*\.sql$/.test(n)).sort();
  assert.deepEqual(skills.map(n=>n.slice(0,3)),['057','058']);
  for(let n=0;n<2;n++) {
    for(const file of skills) await db.exec(await readFile(new URL(file,migrationDir),'utf8'));
    assert.deepEqual(await archive(),original,'no republication or revised payout on an old trip');
    assert.deepEqual(await snapshot(db,columns),before,'outcome-only entry preserves all scores, entries, custom awards, audit and rules on a published trip');
  }
});
