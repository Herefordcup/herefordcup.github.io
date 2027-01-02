import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fridayField } from './fixtures/friday-pair-list.mjs';

// A populated pre-release Cup: the sheet exists, one pairs nine is finished,
// and Saturday's two-sided card has an early win but 6–9 were never played.
test('the full weekend upgrade keeps the preseason private, reconciles picked-up and paired nines and never requeues mail on activation', async t => {
  const f = await fridayField(t, { throughMigration:67 });
  const { db, admin, cup, rows, players, tee } = f;
  const groups = await f.publish();
  await f.post(groups[4],1,5,6,3);
  const [{ id }] = await f.as(admin,'select public.save_cup_side_match_plan($1,$2,$3) id', [
    JSON.stringify({ tournament_id:cup, course_id:tee.course_id, name:'Saturday Best Ball', session:'Morning', starts_at:'2027-03-20T14:12Z' }),
    JSON.stringify([1,10].map((start_hole,i)=>({ segment_number:i+1, start_hole, end_hole:start_hole+8,
      format:'fourball', scoring_mode:'net', handicap_allowance:90, point_value:1, entry_mode:'individual_scores', players }))), tee.id]);
  const segments = await rows('select id,start_hole from public.match_segments where match_id=$1 order by start_hole',[id]);
  for (const segment of segments) {
    for (let hole=segment.start_hole; hole<=(segment.start_hole===1?5:18); hole++) {
      for (const side of ['cardinal','silver']) {
        const submitted = players.filter(p=>p.side===side).map(({user_id})=>({user_id,gross_score:side==='cardinal'?3:7}));
        await f.as(submitted[0].user_id,'select public.submit_cup_side_hole($1,$2,$3,$4,$5,$6)',
          [cup,id,segment.id,tee.id,hole,JSON.stringify(submitted)]);
      }
    }
  }
  const stored = () => rows(`select
    (select jsonb_agg(to_jsonb(r) order by r.id) from public.scores r) as entries,
    (select jsonb_agg(to_jsonb(r) order by r.id) from public.pair_scramble_scores r) as pairs,
    (select jsonb_agg(to_jsonb(r) order by r.user_id) from public.tournament_memberships r where tournament_id=$1) as members,
    (select jsonb_agg(to_jsonb(r) order by r.id) from public.notification_jobs r where notification_type<>'reminder') as notices,
    (select jsonb_agg(to_jsonb(r) order by r.id) from public.notification_deliveries r) as deliveries`,[cup]);
  const original = await stored();
  assert.equal(original[0].entries.length,56);
  const queue = () => rows('select to_jsonb(j) job from public.notification_jobs j order by j.id');
  const scripts = await Promise.all(['068_daily_schedule','069_friday_pair_matchups','070_tournament_activation','071_cup_side_pickups']
    .map(file=>readFile(new URL(`../supabase/migrations/${file}.sql`,import.meta.url),'utf8')));
  const upgrade = async () => { for (const sql of scripts) await db.exec(sql); };
  await upgrade();
  const prepared = await queue();
  assert.ok(!prepared.some(({job})=>job.notification_type==='reminder' && job.status==='queued' && job.source_type!=='itinerary_day'));
  await upgrade();
  assert.deepEqual(await stored(),original);
  assert.deepEqual(await queue(),prepared);
  assert.deepEqual((await f.preview()).matches,[]);
  const card = await f.rpc(f.white,'get_cup_side_card($1,$2)',id);
  const result = await f.rpc(f.white,'finish_cup_side_nine($1,$2,$3,$4,$5)',id,segments[0].id,tee.id,card.segments[0].pickup.revision);
  assert.equal(result.completion.finalized,true);
  const preseason = await f.preview();
  assert.deepEqual([preseason.tournament.status,preseason.matches,preseason.totals.blue,preseason.totals.white],['setup',[],0,0]);
  for (const next of ['open','live']) {
    const [{trip}] = await rows('select to_jsonb(t) trip from public.tournaments t where t.id=$1',[cup]);
    const {name,slug,edition_year,starts_on,ends_on}=trip;
    const change = await f.rpc(admin,'advance_tournament_status($1,$2,$3,$4,$5,$6)',trip.status,next,trip.updated_at,admin,
      JSON.stringify({name,slug,edition_year,starts_on,ends_on}));
    assert.equal(change.changed, true);
    const feed = await f.preview();
    assert.equal(feed.tournament.status, next);
    assert.equal(feed.matches.length,9);
    assert.equal(feed.matches.filter(m=>m.name==='2v2 Scramble').length,4);
    assert.deepEqual([feed.totals.blue,feed.totals.white],[2,1]);
    assert.deepEqual(await queue(),prepared);
    assert.deepEqual(await stored(),original);
  }
});
