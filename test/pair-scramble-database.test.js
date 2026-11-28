import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';

let f;
before(async () => {
  f = await createMixedEntryFixture({ throughMigration: 44 });
  // Rating-category par, not scorecard par. Unrounded CHs: 20.2 and 4.2.
  await f.db.query('update public.tees set rating=73, rating_par=73 where id=$1', [f.tee.id]);
  await f.db.query(`update public.profiles set handicap_index = case when id=$1 then 20.2 else 4.2 end
    where id in ($1,$2)`, [f.blue, f.bluePartner]);
});
after(async () => f?.db.close());

function plan(overrides = {}) {
  return { tournament: f.tournament, id: randomUUID(), version: 0, name: 'No. 4 morning', course: f.tee.course_id,
    tee: f.tee.id, blue: [f.blue, f.bluePartner], white: [f.white, f.whitePartner], tie: 'split', confirmed: true, ...overrides };
}
const save = (p, actor = f.admin) => f.as(actor, `select public.save_pair_scramble_match($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as id`,
  [p.tournament,p.id,p.version,p.name,p.course,p.tee,p.blue,p.white,p.tie,p.confirmed]);
const rows = async (sql, args = []) => (await f.db.query(sql, args)).rows;
const post = (p, actor, side, hole, gross, version=1) => f.as(actor,
  'select * from public.submit_pair_scramble_gross($1,$2,$3,$4,$5,$6)', [p.tournament,p.id,version,side,hole,gross]);
const cards = async (actor=f.blue) => (await f.as(actor, 'select public.get_pair_scramble_cards($1) as cards', [f.tournament]))[0].cards;
const card = async (p, actor) => (await cards(actor)).find(m => m.id===p.id);
const awards = (p) => f.as(f.blue, `select r.* from public.pair_scramble_cup_rows r join public.pair_scramble_nines n on n.id=r.source_id
  where n.match_id=$1 order by r.display_order`, [p.id]);
const finished = async (p) => (await f.as(f.blue, 'select finished from public.pair_scramble_cup_events where event_id=$1', [p.id]))[0].finished;
async function playHole(p, hole, blue, white) {
  await post(p, hole%2 ? f.blue : f.bluePartner,'cardinal',hole,blue);
  await post(p, hole%2 ? f.whitePartner : f.white,'silver',hole,white);
}
const cup = (view, actor = f.blue) => f.as(actor, `select * from public.pair_scramble_cup_${view} where tournament_id=$1`, [f.tournament]);

test('install is empty; a confirmed match yields one pending event, two stable nines and exact handicap snapshots', async () => {
  assert.ok((await rows("select to_regclass('public.pair_scramble_cup_events') as name"))[0].name, 'pair Cup event view must exist');
  assert.deepEqual(await cup('events'), []);
  assert.deepEqual(await cup('rows'), []);
  for (const [view,columns] of Object.entries({events:['tournament_id:uuid','event_id:uuid','finished:boolean'],
    rows:['tournament_id:uuid','source_id:uuid','display_order:integer','event_name:text','result_label:text','blue_points:numeric','white_points:numeric']})) {
    assert.deepEqual((await rows(`select column_name||':'||data_type as col from information_schema.columns
      where table_schema='public' and table_name=$1 order by ordinal_position`,[`pair_scramble_cup_${view}`])).map(c=>c.col),columns);
  }
  const p = plan();
  assert.equal((await save(p))[0].id, p.id);
  assert.deepEqual(await cup('events'), [{ tournament_id: f.tournament, event_id: p.id, finished: false }]);
  assert.deepEqual(await cup('rows'), []);
  const [m] = await rows('select * from public.pair_scramble_matches where id=$1', [p.id]);
  assert.deepEqual([m.tee_id,m.rating,m.slope,m.rating_par,m.stroke_indexes.length,m.blue_handicap,m.white_handicap],
    [f.tee.id,'73.0',113,73,18,5,0]); // 35% × 4.2 + 15% × 20.2 = 4.5, not 4.
  assert.deepEqual(m.roster.map(r => [r.user_id,r.side,r.handicap_index,r.course_handicap]),
    [[f.blue,'cardinal',20.2,20.2],[f.bluePartner,'cardinal',4.2,4.2],[f.white,'silver',0,0],[f.whitePartner,'silver',0,0]]);
  const nineIds = () => rows('select id,nine from public.pair_scramble_nines where match_id=$1 order by nine', [p.id]);
  const original = await nineIds();
  assert.deepEqual(original.map(n => n.nine), [1,2]);
  assert.notEqual(original[0].id,original[1].id);
  await save({ ...p, version: 1, name: 'Revised tee group' });
  assert.deepEqual(await nineIds(), original);
  await assert.rejects(save({ ...p, version: 1 }), /changed|refresh/i);
  assert.equal((await cup('events')).length, 1, 'retries and pre-play edits must not duplicate the event');
});

test('only an organizer can confirm the four correctly assigned active members and one eligible tee', async () => {
  const p = plan();
  for (const [changes, refusal] of [
    [{ blue: [f.blue,f.blue] }, /distinct|duplicate/i], [{ blue: [f.blue,f.whitePartner] }, /distinct|side|team/i],
    [{ white: [f.white] }, /two|four/i], [{ blue: [f.blue,null] }, /distinct|active|four/i],
    [{ tie: null }, /tie/i], [{ tie: 'playoff' }, /tie/i], [{ confirmed: false }, /confirm/i],
    [{ course: randomUUID() }, /tee|course/i], [{ tee: null }, /tee/i],
  ]) await assert.rejects(save({ ...p, ...changes }), refusal);
  await assert.rejects(save(p, f.blue), /organizer|administrator/i);
  await f.db.query('update public.holes set stroke_index=null where tee_id=$1 and hole_number=7', [f.alternate.id]);
  await assert.rejects(save({ ...p, tee: f.alternate.id }), /18|index|indexes|indices/i);
  await f.db.query('update public.tees set rating=null where id=$1', [f.alternate.id]);
  await assert.rejects(save({ ...p, tee: f.alternate.id }), /rated|rating/i);
  await f.db.query("update public.tournament_memberships set status='pending' where tournament_id=$1 and user_id=$2", [f.tournament,f.bluePartner]);
  try { await assert.rejects(save(p), /active|roster/i); }
  finally { await f.db.query("update public.tournament_memberships set status='active' where tournament_id=$1 and user_id=$2", [f.tournament,f.bluePartner]); }
  assert.deepEqual(await rows('select id from public.pair_scramble_matches where id=$1', [p.id]), []);
});

test('partners hand off one immutable side score; stale plans, nonparticipants, other side and lost membership are refused', async () => {
  const p = plan(); await save(p); await save({ ...p, version: 1 });
  await assert.rejects(post(p,f.blue,'cardinal',1,5), /plan.*changed|refresh/i);
  await assert.rejects(post(p,f.admin,'cardinal',1,5,2), /assigned|partner/i);
  await assert.rejects(post(p,f.white,'cardinal',1,5,2), /side|partner/i);
  await assert.rejects(post(p,f.blue,'cardinal',2,5,2), /next|order/i);
  await assert.rejects(post(p,f.blue,'cardinal',0,5,2), /hole/i);
  await assert.rejects(post(p,f.blue,'cardinal',1,0,2), /gross/i);
  const membership = status => f.db.query('update public.tournament_memberships set status=$3 where tournament_id=$1 and user_id=$2', [f.tournament,f.bluePartner,status]);
  await membership('pending');
  try { await assert.rejects(post(p,f.white,'silver',1,4,2), /roster|active/i); }
  finally { await membership('active'); }
  // PGlite serializes these two transactions; the same unique key is protected by the tournament lock in PostgreSQL.
  const results = await Promise.allSettled([post(p,f.blue,'cardinal',1,5,2), post(p,f.bluePartner,'cardinal',1,6,2)]);
  assert.deepEqual(results.map(r=>r.status).sort(), ['fulfilled','rejected']);
  const [submitted] = results.find(r=>r.status==='fulfilled').value;
  assert.match(results.find(r=>r.status==='rejected').reason.message,/already|locked/i);
  for (const actor of [f.blue,f.bluePartner,f.white,f.whitePartner]) {
    const c = await card(p,actor);
    assert.deepEqual(c.holes[0].blue_score, { ...c.holes[0].blue_score, id: submitted.id, gross: submitted.gross, submitted_by: submitted.submitted_by });
    assert.equal(c.holes[0].white_score,null);
    assert.equal(c.holes[0].winner,null);
  }
  await membership('pending');
  try {
    await assert.rejects(post(p,f.bluePartner,'cardinal',10,3,2), /active|partner/i);
    assert.deepEqual(await cards(f.bluePartner), []);
  } finally { await membership('active'); }
  await assert.rejects(save({ ...p,version: 2 }), /frozen|started/i);
  await assert.rejects(f.as(f.blue, 'update public.pair_scramble_scores set gross=3 where id=$1',[submitted.id]), /permission denied/i);
});

test('35/15 strokes reverse the gross front winner; early closure leaves a playable back nine, one stable Cup row per settled nine', async () => {
  const p = plan(); await save(p);
  const neighbor = plan({ name: 'Later pair group', tie: 'no_award' }); await save(neighbor);
  const original = await card(p);
  assert.deepEqual(original.holes.map(h=>h.blue_strokes), [...Array(5).fill(1),...Array(13).fill(0)]);
  assert.ok(original.holes.every(h=>h.white_strokes===0));
  // White is the only side with any gross hole wins (4 and 5). Blue wins the first three on net.
  for (const hole of [1,2,3,4,5,6,7]) await playHole(p,hole,4,[4,5].includes(hole) ? 3 : 4);
  const front = (await card(p)).nines[0];
  assert.deepEqual([front.settled,front.lead,front.played,front.result_label],[true,3,7,'Blue wins 3 & 2']);
  assert.equal(await finished(p),false);
  assert.equal((await awards(p)).length,1);
  await assert.rejects(post(p,f.blue,'cardinal',8,2),/nine.*settled|closed/i);
  for (let hole=10;hole<=18;hole++) await playHole(p,hole,4,4);
  assert.equal(await finished(p),true);
  const settled = await awards(p);
  assert.deepEqual(settled.map(r=>r.source_id),original.nines.map(n=>n.id));
  assert.deepEqual(settled.map(r=>[Number(r.blue_points),Number(r.white_points)]),[[1,0],[0.5,0.5]]);
  assert.match(settled[0].event_name,/Front 9/); assert.match(settled[1].event_name,/Back 9/);
  assert.match(settled[0].result_label,/Blue wins 3 & 2/); assert.match(settled[1].result_label,/halved/i);
  assert.deepEqual((await rows('select hole,count(*)::int as entries from public.pair_scramble_scores where match_id=$1 group by hole order by hole',[p.id]))
    .map(r=>[r.hole,r.entries]), [...Array.from({length:7},(_,i)=>i+1),...Array.from({length:9},(_,i)=>i+10)].map(h=>[h,2]));
  assert.deepEqual(await awards(neighbor),[]); assert.equal(await finished(neighbor),false);
  assert.deepEqual(await rows('select id from public.rounds'),[]);
  assert.deepEqual(await rows('select id from public.texas_scramble_sessions'),[]);
  // Back can be played first. Ties are not automatically split when no award was chosen.
  for (let h=10;h<=18;h++) await playHole(neighbor,h,4,4);
  const [tie] = await awards(neighbor);
  assert.deepEqual([Number(tie.blue_points),Number(tie.white_points)],[0,0]);
  assert.match(tie.result_label,/no points/i); assert.deepEqual(await awards(p),settled);
});

const correct = (p, s, gross, reason, actor=f.admin) => f.as(actor,
  'select * from public.correct_pair_scramble_gross($1,$2,$3,$4,$5,$6,$7,$8)',
  [p.tournament,p.id,s.side,s.hole,s.id,s.revision,gross,reason]);
const history = (p, actor=f.admin) => f.as(actor,'select * from public.pair_scramble_audit where match_id=$1 order by event_sequence',[p.id]);

test('exact organizer correction reopens a clinched nine, keeps its source ID, and atomically audits changed points', async () => {
  const p = plan(); await save(p);
  for (let h=1;h<=5;h++) await playHole(p,h,4,4); // Blue wins 5 & 4.
  for (let h=10;h<=18;h++) await playHole(p,h,4,4);
  const [front, back] = await awards(p);
  const old = (await card(p)).holes[0].blue_score;
  const reason = 'Both partners checked the card';
  const other = plan(); await save(other);
  for (const [q,s,g,r,a,e] of [
    [p,old,7,reason,f.white,/organizer|administrator/i], [p,old,7,'   ',f.admin,/reason/i],
    [p,{...old,id:randomUUID()},7,reason,f.admin,/row|changed|score/i],
    [p,{...old,hole:2},7,reason,f.admin,/row|changed|score/i], [p,{...old,side:'silver'},7,reason,f.admin,/row|changed|score/i],
    [other,old,7,reason,f.admin,/row|changed|score/i], [p,old,4,reason,f.admin,/unchanged|different/i],
  ]) await assert.rejects(correct(q,s,g,r,a),e);
  assert.deepEqual(await history(p),[]);
  await f.as(f.admin,"select public.set_tournament_member_role($1,$2,'admin')",[p.tournament,f.bluePartner]);
  try {
    const [saved] = await correct(p,old,7,reason,f.bluePartner);
    assert.deepEqual([saved.id,saved.gross,saved.revision,saved.submitted_by],[old.id,7,2,old.submitted_by]);
    await assert.rejects(correct(p,old,6,reason,f.bluePartner), /changed|stale|refresh/i);
    assert.equal(await finished(p),false);
    assert.deepEqual(await awards(p),[back], 'the back result survives a reopened front');
    const [audit] = await history(p,f.bluePartner);
    assert.deepEqual([audit.score_id,audit.hole,audit.side,audit.changed_by,audit.reason,audit.old_gross,audit.new_gross],
      [old.id,1,'cardinal',f.bluePartner,reason,4,7]);
    assert.deepEqual([audit.before_nine.settled,audit.before_nine.blue_points,audit.after_nine.settled,audit.after_nine.blue_points], [true,1,false,null]);
    assert.deepEqual(await history(p,f.white),[]);
    assert.deepEqual(await history(other),[]);
    await playHole(p,6,3,4); // Re-clinches 4 & 3; no fake holes 7-9.
    const after = await awards(p);
    assert.deepEqual(after.map(r=>r.source_id),[front.source_id,back.source_id]);
    assert.match(after[0].result_label,/Blue wins 4 & 3/);
    const backScore = (await card(p)).holes[17].white_score;
    await correct(p,backScore,3,'Back score confirmed',f.bluePartner);
    const changed = await awards(p);
    assert.deepEqual(changed[0],after[0]);
    assert.deepEqual([changed[1].source_id,Number(changed[1].blue_points),Number(changed[1].white_points)],[back.source_id,0,1]);
    assert.equal(await finished(p),true);
  } finally { await f.as(f.admin,"select public.set_tournament_member_role($1,$2,'player')",[p.tournament,f.bluePartner]); }
});

test('raw cards/Cup views are member-only, and browser/service roles cannot write around the fences', async () => {
  const relations = ['matches','nines','scores','audit','cup_events','cup_rows','holes','nine_results'].map(x=>`pair_scramble_${x}`);
  for (const rel of relations) {
    assert.deepEqual(await f.as(randomUUID(),`select * from public.${rel}`),[]);
    const [{ anon, forced, writes }] = await rows(`select has_table_privilege('anon',$1,'SELECT') as anon,
      (select relkind='r' and relrowsecurity or relkind='v' and 'security_invoker=true'=any(reloptions) from pg_class where oid=$1::regclass) as forced,
      (select bool_or(has_table_privilege(r,$1,'INSERT,UPDATE,DELETE,TRUNCATE')) from unnest(array['anon','authenticated','service_role']) r) as writes`,[rel]);
    assert.deepEqual({anon,forced,writes},{anon:false,forced:true,writes:false},rel);
  }
  await assert.rejects(f.as(f.admin,'select public.pair_scramble_recompute($1,1)',[randomUUID()]),/permission denied/i);
  for (const view of ['events','rows']) assert.ok((await cup(view,randomUUID())).length===0);
});

test('a known opposite clinch: White wins the gross match through seven, but Blue wins on net 2 & 1; shuffled stroke indexes, not hole numbers, allocate strokes', async () => {
  const [venue]=await rows("insert into public.courses(name) values ('Permutation fixture') returning id");
  const [tee]=await rows("insert into public.tees(course_id,name,rating_category,rating,slope,par) values($1,'White','U',72,113,72) returning id",[venue.id]);
  const permutation=[10,4,14,1,3,7,5,2,9,8,6,12,11,13,16,15,18,17];
  await f.db.query('insert into public.holes(tee_id,hole_number,par,stroke_index) select $1,h,4,si from unnest($2::int[]) with ordinality u(si,h)',[tee.id,permutation]);
  const p=plan({course:venue.id,tee:tee.id}); await save(p);
  const pre=await card(p); assert.deepEqual(pre.holes.filter(h=>h.blue_strokes).map(h=>h.hole),[2,4,5,7,8]);
  // White wins gross on 2, 4 and 5, all halved on net. Gross ties 7 and 8 become Blue net wins.
  for(let h=1;h<=8;h++) await playHole(p,h,4,[2,4,5].includes(h)?3:4);
  const c=await card(p), grossThroughSeven=c.holes.slice(0,7).reduce((d,h)=>d+Math.sign(h.white_score.gross-h.blue_score.gross),0);
  assert.equal(grossThroughSeven,-3); assert.ok(-grossThroughSeven>9-7);
  assert.deepEqual([c.nines[0].result_label,c.nines[0].blue_points,c.nines[0].white_points],['Blue wins 2 & 1',1,0]);
  assert.equal(c.holes[8].blue_score,null);
});

test('one stroke per hole is the maximum: a large gap, plus handicaps and a reversed SI sheet stay frozen after catalog/profile edits',async () => {
  const [venue]=await rows("insert into public.courses(name) values ('Cap fixture') returning id");
  const [tee]=await rows("insert into public.tees(course_id,name,rating_category,rating,slope,par) values($1,'White','U',72,113,72) returning id",[venue.id]);
  await f.db.query('insert into public.holes(tee_id,hole_number,par,stroke_index) select $1,n,4,19-n from generate_series(1,18)n',[tee.id]);
  const p=plan({course:venue.id,tee:tee.id});
  await f.db.query('update public.profiles set handicap_index=case when id in ($1,$2) then -10 else 54 end where id in ($1,$2,$3,$4)',[...p.blue,...p.white]);
  try { await save(p); } finally {
    await f.db.query('update public.profiles set handicap_index=case when id=$1 then 20.2 when id=$2 then 4.2 else 0 end where id in ($1,$2,$3,$4)',[...p.blue,...p.white]);
  }
  await f.db.query('update public.tees set rating=70 where id=$1',[tee.id]);
  await f.db.query('update public.holes set stroke_index=null where tee_id=$1',[tee.id]);
  await playHole(p,1,4,4);
  const m=await card(p);
  assert.deepEqual([m.rating,m.rating_category,m.blue_handicap,m.white_handicap],[72,'U',-5,27]);
  assert.deepEqual(m.holes.map(h=>[h.stroke_index,h.blue_strokes,h.white_strokes]),Array.from({length:18},(_,i)=>[18-i,0,1]));
  assert.equal(m.holes[0].winner,'silver');
});

test('Cup result labels keep all four long names distinct on a legacy scorecard',async()=>{
  const p=plan();
  const names=['A','B','C','D'].map(s=>'North '.repeat(16)+s);
  for(const [i,id] of [...p.blue,...p.white].entries()) await f.db.query('update public.profiles set display_name=$2 where id=$1',[id,names[i]]);
  await save(p);
  for(let h=1;h<=5;h++) await playHole(p,h,4,4);
  const [r]=await awards(p);
  // 046 writes the full matchup to legacy_results.label, not the short outcome to legacy_results.result.
  assert.equal(r.result_label,`${names[0]} & ${names[1]} vs ${names[2]} & ${names[3]}: Blue wins 5 & 4`);
  assert.deepEqual((await card(p)).roster.map(p=>p.name),names);
});

test('complete/archived status or a published source edition freezes every mutation and Cup row', async () => {
  const p = plan(); await save(p); const [s] = await post(p,f.blue,'cardinal',1,4);
  const frozen = async () => ({ m: (await card(p)).holes, results: await awards(p), audit: await history(p) });
  const before = await frozen();
  const assertFrozen = async () => {
    await assert.rejects(correct(p,s,3,'Late edit'), /archive|complete/i);
    await assert.rejects(post(p,f.white,'silver',1,4), /archive|complete/i);
    await assert.rejects(save(plan()), /archive|complete/i);
    assert.deepEqual(await frozen(),before);
  };
  for (const status of ['complete','archived']) {
    await f.db.query('update public.tournaments set status=$2 where id=$1',[p.tournament,status]);
    await assertFrozen();
  }
  await f.db.query("update public.tournaments set status='open' where id=$1",[p.tournament]);
  // Model the publication fence even if a stale legacy status still says open.
  await f.db.transaction(async tx => {
    await tx.query("insert into public.legacy_editions(edition_year,venue,destination,published) values(2099,'Test venue','Test destination',true)");
    await tx.query("select set_config('app.completing_tournament_archive',$1,true)",[p.tournament]);
    await tx.query('update public.legacy_editions set source_tournament_id=$1 where edition_year=2099',[p.tournament]);
  });
  await assertFrozen();
});
