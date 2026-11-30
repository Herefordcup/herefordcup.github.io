import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';
import { playExistingFormats } from '../scripts/e2e/competition-ledger-fixture.mjs';

const migration = new URL('../supabase/migrations/051_2027_competition_setups.sql',import.meta.url);

// Both editions have the same players, dates, name and year. Only the canonical slug differs.
async function field(t, throughMigration = 51) {
  const f = await createMixedEntryFixture({ throughMigration });
  t.after(() => f.db.close());
  const rows = async (sql, args = []) => (await f.db.query(sql, args)).rows;
  const [{ id: cup }] = await rows(`insert into public.tournaments(name,slug,edition_year,starts_on,ends_on,status,created_by)
    values('Hereford Cup 2027','hereford-cup-2027',2027,'2027-03-18','2027-03-21','open',$1) returning id`, [f.admin]);
  await rows(`update public.tournaments set name='Hereford Cup 2027',slug='hereford-cup-2027-invitational',edition_year=2027,
    starts_on='2027-03-18',ends_on='2027-03-21' where id=$1`, [f.tournament]);
  for (const p of f.players) {
    await rows(`insert into public.tournament_memberships(tournament_id,user_id,role,status,team) values($1,$2,'player','active',$3)
      on conflict (tournament_id,user_id) do update set role='player',status='active',team=excluded.team`, [cup,p.user_id,p.team]);
    await rows('update public.profiles set handicap_index=0 where id=$1',[p.user_id]);
  }
  async function addTee(course, name) {
    const [tee] = await rows(`insert into public.tees(course_id,name,rating_category,rating,slope,par,rating_par)
      values($1,$2,'U',72,113,72,72) returning *`, [course,name]);
    await rows('insert into public.holes(tee_id,hole_number,par,stroke_index) select $1,h,4,h from generate_series(1,18) h', [tee.id]);
    return tee;
  }
  async function assigned(edition, starts) {
    const [{id}] = await rows(`insert into public.matches(tournament_id,course_id,name,session,format,scoring_mode,starts_at)
      values($1,$2,'Assigned card','Weekend','singles','gross',$3) returning id`, [edition,f.tee.course_id,starts]);
    await rows(`insert into public.match_players(match_id,user_id,team) values($1,$2,'cardinal'),($1,$3,'silver')`,[id,f.blue,f.white]);
    return id;
  }
  const round = (who, match, tee) => f.as(who, `insert into public.rounds(user_id,match_id,course_id,tee_id)
    values($1,$2,$3,$4) returning id,match_id,tee_id`, [who,match,tee.course_id,tee.id]);
  return {...f, cup, other:f.tournament, rows, addTee, assigned, round};
}

const friday = '2027-03-19T08:00:00-04:00', saturday = '2027-03-20T08:00:00-04:00';
async function catalogTee(f, course, name) {
  const tees = await f.rows(`select t.* from public.tees t join public.courses c on c.id=t.course_id
    where c.name=$1 and t.name=$2 and t.rating is not null and t.slope is not null`,[course,name]);
  assert.equal(tees.length,1,`${course} has one rated ${name} fixture tee`);
  return tees[0];
}
const texas = async (f,{ edition=f.cup, tee, starts=friday, shots=4, id, first=1, last=18, players=[f.blue,f.bluePartner] }={}) => {
  const plan = {tournament_id:edition,name:'Shared card',session_label:'Fixture',starts_at:starts,
    start_hole:first,end_hole:last,required_tee_shots:shots,...(id && {id}),...(tee && {course_id:tee.course_id,tee_id:tee.id})};
  return (await f.as(f.admin,'select public.save_texas_scramble_plan($1,$2) as id',[JSON.stringify(plan),
    JSON.stringify([{label:'Group',squad_number:1,side:'cardinal',player_ids:players}])]))[0].id;
};
const lockTee = async (f,id,tee,actor=f.blue) => (await f.as(actor,'select public.select_texas_scramble_course_tee($1,$2,$3) as card',
  [id,tee.course_id,tee.id]))[0].card;
const setupTables = ['matches','match_segments','match_players','match_segment_players','texas_scramble_sessions','texas_scramble_squads',
  'texas_scramble_squad_players','pair_scramble_matches','pair_scramble_nines','friday_tee_sheets','friday_tee_groups','match_result_audit','notification_jobs'];
async function snapshot(f, tables=setupTables) {
  const state = {};
  for (const table of tables) state[table] = (await f.rows(`select to_jsonb(r) row from public.${table} r order by to_jsonb(r)`)).map(r=>r.row);
  return state;
}

test('native Texas uses the Eastern playing date at create, replan and first-player lock, including the UTC midnight boundary', async t => {
  const f = await field(t), gold = await f.addTee(f.tee.course_id,'Gold'), white = await f.addTee(f.tee.course_id,'  wHiTe TeE  ');
  const hybrid = await f.addTee(f.tee.course_id,'White / Green'), blue = await f.addTee(f.tee.course_id,'Blue-White');
  const no3Green = await catalogTee(f,'Pinehurst No. 3','Green');
  const fridayEastern = '2027-03-20T03:59:00Z', saturdayEastern = '2027-03-20T04:00:00Z';
  const before = await snapshot(f);
  // 041 still requires a start time. Verify its undated venue fallback without relaxing that constraint.
  await assert.rejects(texas(f,{tee:no3Green,starts:null}),{code:'23502'});
  await assert.rejects(f.rows("select public.cup_2027_check_native_tee($1,$2,null,'Pinehurst No. 3')",[no3Green.course_id,no3Green.id]),/White tee/i);
  for (const tee of [gold,hybrid,blue,no3Green]) await assert.rejects(texas(f,{tee,starts:fridayEastern}),/White tee/i);
  await assert.rejects(texas(f,{tee:blue,starts:saturday}),/Blue tee/i);
  assert.deepEqual(await snapshot(f),before,'failed late setup must not leave new matches, lineups, events or jobs');

  const saturdayId = await texas(f,{tee:no3Green,starts:saturdayEastern}), prior = await snapshot(f);
  await assert.rejects(texas(f,{id:saturdayId,tee:no3Green,starts:friday}),/White tee/i);
  assert.deepEqual(await snapshot(f),prior,'unsuccessful replan preserves the original IDs and setup');
  const open = await texas(f), unlocked = await snapshot(f);
  await assert.rejects(lockTee(f,open,hybrid),/White tee/i);
  assert.deepEqual(await snapshot(f),unlocked);
  const selected = await lockTee(f,open,white);
  assert.deepEqual([selected.course_id,selected.tee_id],[white.course_id,white.id]);
  assert.deepEqual(await lockTee(f,open,white,f.bluePartner),selected);
  await assert.rejects(lockTee(f,open,gold,f.bluePartner),/already locked/i);
  await texas(f,{edition:f.other,tee:blue,shots:2});
});

test('an unbound 048 Texas foursome can lock its first White tee without rebuilding its three-drive plan', async t => {
  const f = await field(t,48), players = [f.blue,f.bluePartner,f.white,f.whitePartner];
  for (const user of [f.white,f.whitePartner]) {
    await f.as(f.admin,"select public.set_tournament_member_team($1,$2,'cardinal')",[f.cup,user]);
  }
  const id = await texas(f,{shots:3,players}), white = await catalogTee(f,'Pinehurst No. 3','White');
  const readCard = async () => (await f.as(f.bluePartner,'select to_jsonb(s) card from public.texas_scramble_sessions s where id=$1',[id]))[0].card;
  const lineup = () => f.as(f.bluePartner,`select q.id as squad_id,q.match_id,q.segment_id,p.user_id
    from public.texas_scramble_squads q join public.texas_scramble_squad_players p on p.squad_id=q.id
    where q.session_id=$1 order by p.playing_order`,[id]);
  const open = await readCard(), originalIds = await lineup();
  assert.deepEqual([open.id,open.tournament_id,open.course_id,open.tee_id,open.required_tee_shots,open.status],
    [id,f.cup,null,null,3,'scheduled']);
  assert.deepEqual(originalIds.map(p=>p.user_id),players);
  for (const file of ['049_2027_cup_scope.sql','050_2027_match_scoring.sql','051_2027_competition_setups.sql','052_2027_skills_and_rules.sql']) {
    await f.db.exec(await readFile(new URL(file,migration),'utf8'));
  }
  assert.deepEqual(await readCard(),open,'the upgrade itself did not choose a tee or change the minimum');

  const state = () => snapshot(f,[...setupTables,'texas_scramble_hole_scores','rounds','scores']);
  const unbound = await state(), green = await catalogTee(f,'Pinehurst No. 3','Green');
  await assert.rejects(lockTee(f,id,green),/White tee/i);
  assert.deepEqual(await state(),unbound,'a refused first choice leaves the card open');
  await assert.rejects(texas(f,{id,shots:3,players}),/four selected drives/i);
  assert.deepEqual(await state(),unbound,'a refused rebuild rolls back deletion of the original match tree');

  const saved = await lockTee(f,id,white);
  assert.deepEqual(saved,{...open,course_id:white.course_id,tee_id:white.id,status:'live',updated_at:saved.updated_at});
  assert.deepEqual(await readCard(),saved,'another squad member reads the saved tee and the original minimum');
  assert.deepEqual(await lineup(),originalIds,'first selection keeps the squad, match, segment and player IDs');
  const locked = await state();
  assert.deepEqual([locked.texas_scramble_hole_scores,locked.rounds,locked.scores],[[],[],[]]);
  assert.equal(await texas(f,{id,shots:4,players}),id);
  const rebuilt = await readCard();
  assert.deepEqual([rebuilt.required_tee_shots,rebuilt.tee_id],[4,white.id]);
});

test('four is the configured Texas minimum on new Cup plans, not a cap on actual drives; native feasibility still applies', async t => {
  const f = await field(t), white = await catalogTee(f,'Pinehurst No. 3','White');
  for (const [starts,shots] of [[friday,3],[saturday,5],[saturday,null]]) {
    await assert.rejects(texas(f,{starts,shots}),/four|4 selected/i);
  }
  await assert.rejects(texas(f,{tee:white,last:7}),/impossible/i);
  const id = await texas(f,{tee:white}), before = await snapshot(f);
  await assert.rejects(texas(f,{id,tee:white,shots:3}),/four|4 selected/i);
  assert.deepEqual(await snapshot(f),before);
  const [{id:squad}] = await f.rows('select id from public.texas_scramble_squads where session_id=$1',[id]);
  const submit = (h,driver) => f.as(f.blue,'select public.submit_texas_scramble_hole($1,$2,4,$3) as entry',[squad,h,driver]);
  for (let h=1;h<=17;h++) await submit(h,h<=3?f.blue:f.bluePartner);
  await assert.rejects(submit(18,f.bluePartner),/minimum/i);
  assert.equal((await submit(18,f.blue))[0].entry.finalized,true);
  assert.deepEqual(await f.rows(`select tee_shot_player_id id,count(*)::int drives from public.texas_scramble_hole_scores
    where squad_id=$1 group by tee_shot_player_id order by drives`,[squad]),[{id:f.blue,drives:4},{id:f.bluePartner,drives:14}]);
  assert.deepEqual(await f.rows('select status,required_tee_shots from public.texas_scramble_sessions where id=$1',[id]),
    [{status:'final',required_tee_shots:4}]);
});

const pair = async (f,{ edition=f.cup, tee=f.tee, tie='split', id=randomUUID(), version=0, actor=f.admin }={}) =>
  (await f.as(actor,'select public.save_pair_scramble_match($1,$2,$3,$4,$5,$6,$7,$8,$9,true) as id',[
    edition,id,version,'Paired fixture',tee.course_id,tee.id,[f.blue,f.bluePartner],[f.white,f.whitePartner],tie]))[0].id;

test('native paired creation and edit require White at No. 4, while a different venue permits eligible non-Blue', async t => {
  const f = await field(t), hybrid = await catalogTee(f,'Pinehurst No. 4','Lad'), white = await catalogTee(f,'Pinehurst No. 4','White');
  const blue = await f.addTee(f.tee.course_id,'Red/BLUE'), green = await catalogTee(f,'Pinehurst No. 3','Green');
  await assert.rejects(pair(f,{tee:hybrid}),/White tee/i);
  await assert.rejects(pair(f,{tee:blue}),/Blue tee/i);
  const id = await pair(f,{tee:white}), before = await snapshot(f);
  await assert.rejects(pair(f,{id,version:1,tee:hybrid}),/White tee/i);
  assert.deepEqual(await snapshot(f),before);
  await pair(f,{id,version:1,tee:green});
  assert.deepEqual(await f.rows('select course_id,tee_id,plan_version from public.pair_scramble_matches where id=$1',[id]),
    [{course_id:green.course_id,tee_id:green.id,plan_version:2}]);
  await pair(f,{edition:f.other,tee:hybrid,tie:'no_award'});
});

const postPair = async (f,edition,id,hole) => {
  const [submitted] = await f.as(f.blue,"select * from public.submit_pair_scramble_gross($1,$2,1,'cardinal',$3,4)",[edition,id,hole]);
  await f.as(f.white,"select public.submit_pair_scramble_gross($1,$2,1,'silver',$3,4)",[edition,id,hole]);
  return submitted;
};
const points = (f,id) => f.rows(`select id,nine,played,lead,blue_points::float8,white_points::float8
  from public.pair_scramble_nine_results where match_id=$1 order by nine`,[id]);
const correctPair = (f,edition,id,score,revision,gross) => f.as(f.admin,
  "select * from public.correct_pair_scramble_gross($1,$2,'cardinal',1,$3,$4,$5,'Card reviewed')",[edition,id,score,revision,gross]);

test('every new canonical 2v2 splits a tied nine and an audited correction restores the same half-point row', async t => {
  const f = await field(t), white = await catalogTee(f,'Pinehurst No. 4','White');
  for (const tee of [white,f.tee]) await assert.rejects(pair(f,{tie:'no_award',tee}),/split|half a point/i);
  const id = await pair(f,{tee:white});
  await assert.rejects(pair(f,{id,tee:white,version:1,tie:'no_award'}),/split|half a point/i);
  let first;
  for (let h=1;h<=9;h++) { const score = await postPair(f,f.cup,id,h); first ??= score; }
  const tie = await points(f,id);
  assert.deepEqual(tie.map(n=>[n.nine,n.played,n.blue_points,n.white_points]),[[1,9,0.5,0.5],[2,0,null,null]]);
  await correctPair(f,f.cup,id,first.id,1,3);
  assert.deepEqual((await points(f,id))[0],{...tie[0],lead:1,blue_points:1,white_points:0});
  await correctPair(f,f.cup,id,first.id,2,4);
  assert.deepEqual(await points(f,id),tie);
  assert.deepEqual(await f.rows('select score_id,revision from public.pair_scramble_audit where match_id=$1 order by event_sequence',[id]),
    [{score_id:first.id,revision:2},{score_id:first.id,revision:3}]);
});

async function fridaySheet(f, edition=f.cup) {
  const blue=[f.blue,f.bluePartner], white=[f.white,f.whitePartner];
  await f.rows('update public.tournament_memberships set team=null where tournament_id=$1 and user_id=any($2::uuid[])',
    [edition,[f.bluePartner,f.whitePartner]]);
  const call = async (actor,sql,args) => (await f.as(actor,sql,args))[0].value;
  let draft = await call(f.admin,"select public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating') value",
    [edition,f.blue,f.white,[f.bluePartner,f.whitePartner]]);
  for (const [captain,pick] of [blue,white]) draft=await call(captain,'select public.pick_captain_draft($1,$2,$3) value',[edition,pick,draft.version]);
  assert.equal(draft.status,'complete');
  const a=await catalogTee(f,'Pinehurst No. 3','White'), b=await catalogTee(f,'Pinehurst No. 4','White');
  const payload = {date:'2027-03-19',texas:{course_id:a.course_id,tee_id:a.id,required_tee_shots:4},
    pairs:{course_id:b.course_id,tee_id:b.id,tie_rule:'split'},groups:[
      {kind:'texas',starts_at:friday,blue,white:[]},
      {kind:'texas',starts_at:'2027-03-19T08:12:00-04:00',blue:[],white},
      {kind:'pairs',starts_at:'2027-03-19T13:40:00-04:00',blue,white}]};
  const request=randomUUID();
  return {payload,request,read:(actor=f.blue)=>call(actor,'select public.get_friday_tee_sheet($1) value',[edition]),
    // The publication's real no-write preflight is intentionally owner-only.
    validate:p=>f.rows('select public.friday_validate_sheet($1,$2,$3)',[edition,draft.version,JSON.stringify(p)]),
    publish:(p,id=request,actor=f.admin)=>call(actor,'select public.publish_friday_tee_sheet($1,$2,$3,$4) value',
      [edition,id,draft.version,JSON.stringify(p)])};
}

test('Friday validation rejects either wrong tee, drive setting or tie rule before writing; exact publication can be replayed', async t => {
  const f=await field(t), sheet=await fridaySheet(f), p=sheet.payload;
  const green=await catalogTee(f,'Pinehurst No. 3','Green'), lad=await catalogTee(f,'Pinehurst No. 4','Lad');
  const hybrid=await f.addTee(lad.course_id,'White/Blue');
  const before=await snapshot(f);
  assert.equal((await sheet.read()).sheet,null);
  for (const [part,delta,reason] of [['texas',{tee_id:green.id},/White tee/i],['pairs',{tee_id:lad.id},/White tee/i],
    ['pairs',{tee_id:hybrid.id},/White tee/i],['texas',{required_tee_shots:3},/four|4 selected/i],['texas',{required_tee_shots:5},/four|4 selected/i],
    ['pairs',{tie_rule:'no_award'},/split|half a point/i]]) {
    const invalid={...p,[part]:{...p[part],...delta}};
    await assert.rejects(sheet.validate(invalid),reason);
    await assert.rejects(sheet.publish(invalid),reason);
  }
  await sheet.validate(p);
  assert.deepEqual(await snapshot(f),before,'no cards, receipts, scores, audit or jobs from preview/refusals');
  await assert.rejects(sheet.publish(p,sheet.request,f.blue),{code:'42501'});
  const saved=await sheet.publish(p), after=await snapshot(f);
  assert.deepEqual(saved.sheet.groups.map(g=>[g.kind,g.tee_id]),[['texas',p.texas.tee_id],['texas',p.texas.tee_id],['pairs',p.pairs.tee_id]]);
  assert.deepEqual(await sheet.read(),saved);
  assert.deepEqual(await sheet.publish(p),saved);
  await assert.rejects(sheet.publish({...p,pairs:{...p.pairs,tie_rule:'no_award'}}),/different confirmation/i);
  assert.deepEqual(await snapshot(f),after);
  const control=await fridaySheet(f,f.other), old={...control.payload,texas:{course_id:green.course_id,tee_id:green.id,required_tee_shots:1},
    pairs:{course_id:lad.course_id,tee_id:lad.id,tie_rule:'no_award'}};
  await control.validate(old);
  assert.deepEqual((await control.publish(old)).sheet.texas,old.texas);
});

test('a White designation does not override course availability, a missing rating/slope, or native hole geometry', async t => {
  const f=await field(t,50), white=await catalogTee(f,'Pinehurst No. 3','White'), pairWhite=await catalogTee(f,'Pinehurst No. 4','White');
  const legacy=await texas(f,{shots:3});
  await f.db.exec(await readFile(migration,'utf8'));
  const current=await texas(f), before=await snapshot(f);
  const rejectFirstTee=async (tee,reason) => {
    for (const id of [legacy,current]) await assert.rejects(lockTee(f,id,tee),reason);
  };
  await rejectFirstTee({...white,course_id:pairWhite.course_id},/valid tournament tee for this course/i);
  await f.rows('update public.courses set active=false where id=$1',[white.course_id]);
  await rejectFirstTee(white,/active|available/i);
  await f.rows("update public.courses set active=true,available_from='2027-03-20' where id=$1",[white.course_id]);
  await rejectFirstTee(white,/active|available/i);
  await f.rows('update public.courses set available_from=null where id=$1',[white.course_id]);
  await f.rows("update public.courses set unavailable_until='2027-03-19' where id=$1",[pairWhite.course_id]);
  await assert.rejects(pair(f,{tee:pairWhite}),/active|available/i);
  await f.rows('update public.courses set unavailable_until=null where id=$1',[pairWhite.course_id]);
  await f.rows('update public.tees set rating=null where id=$1',[white.id]);
  await rejectFirstTee(white,/rating|rated/i);
  await f.rows('update public.tees set slope=null where id=$1',[pairWhite.id]);
  await assert.rejects(pair(f,{tee:pairWhite}),/rating|rated/i);
  await f.rows('update public.tees set slope=$2 where id=$1',[pairWhite.id,pairWhite.slope]);
  await f.rows('update public.holes set stroke_index=null where tee_id=$1 and hole_number=18',[pairWhite.id]);
  await assert.rejects(pair(f,{tee:pairWhite}),/indexes/i);
  assert.deepEqual(await snapshot(f),before);
});

test('new assigned weekend rounds reject Blue tokens; the same golfer may play that tee standalone or in another edition', async t => {
  const f = await field(t), course = f.tee.course_id;
  const blue = await f.addTee(course,'  bLuE  '), mixed = await f.addTee(course,'White / BLUE');
  const sat = await f.assigned(f.cup,'2027-03-20T08:00:00-04:00');
  const sun = await f.assigned(f.cup,'2027-03-21T08:00:00-04:00');
  const other = await f.assigned(f.other,'2027-03-20T08:00:00-04:00');
  await assert.rejects(f.round(f.blue,sat,blue), /Blue tee/i);
  await assert.rejects(f.round(f.blue,sun,mixed), /Blue tee/i);
  assert.deepEqual(await f.rows('select id from public.rounds'), []);
  const gold = await f.addTee(course,'Gold'), bluegrass = await f.addTee(course,'Bluegrass');
  for (const [match,tee] of [[null,mixed],[other,blue],[sat,gold],[sun,bluegrass]]) {
    const [r] = await f.round(f.blue,match,tee);
    assert.deepEqual([r.match_id,r.tee_id],[match,tee.id]);
  }
  assert.equal((await f.rows('select name from public.tees where id=$1',[mixed.id]))[0].name, 'White / BLUE');
});

test('a match-bound tee selection uses the native Texas role, not just a Friday date or a free-text label', async t => {
  const f=await field(t), white=await f.addTee(f.tee.course_id,'White Tees'), gold=await f.addTee(f.tee.course_id,'Gold');
  const id=await texas(f,{tee:white});
  const [{match_id}]=await f.rows('select match_id from public.texas_scramble_squads where session_id=$1',[id]);
  await assert.rejects(f.round(f.blue,match_id,gold),/White tee/i);
  assert.deepEqual(await f.rows('select id from public.rounds where match_id=$1',[match_id]),[]);
  const ordinary=await f.assigned(f.cup,friday);
  const [r]=await f.round(f.blue,ordinary,gold);
  assert.deepEqual([r.match_id,r.tee_id],[ordinary,gold.id]);
});

test('an untouched saved Blue round survives, but a new binding to another golfer does not inherit that exception', async t => {
  const f=await field(t,50), blue=await f.addTee(f.tee.course_id,'White/Blue'), match=await f.assigned(f.cup,saturday);
  const [r]=await f.round(f.blue,match,blue);
  await f.db.exec(await readFile(migration,'utf8'));
  await f.rows('update public.rounds set user_id=user_id,tee_id=tee_id where id=$1',[r.id]);
  await assert.rejects(f.as(f.blue,'update public.rounds set user_id=$2 where id=$1',[r.id,f.white]),{code:'42501'});
  await assert.rejects(f.rows('update public.rounds set user_id=$2 where id=$1',[r.id,f.white]),/Blue tee/i);
  assert.deepEqual(await f.rows('select user_id,tee_id,match_id from public.rounds where id=$1',[r.id]),
    [{user_id:f.blue,tee_id:blue.id,match_id:match}]);
});

test('051 preserves released RPC identities, owners, grants and source outside the private Friday preflight', async t => {
  const f=await field(t,50), sql=await readFile(migration,'utf8');
  const installed=()=>f.rows(`select oid,oid::regprocedure::text as signature,proowner,proacl::text,prosecdef,provolatile,proconfig,prosrc
    from pg_proc where pronamespace='public'::regnamespace order by oid`);
  const grants=()=>f.rows(`select oid,relacl::text,relrowsecurity,relforcerowsecurity from pg_class where relnamespace='public'::regnamespace order by oid`);
  const old=await installed(), oldGrants=await grants();
  // New internals must stay private even if this project grants new functions to API roles by default.
  await f.db.exec('alter default privileges in schema public grant execute on functions to anon,authenticated,service_role');
  await f.db.exec(sql); await f.db.exec(sql);
  assert.deepEqual(await grants(),oldGrants);
  const now=new Map((await installed()).map(fn=>[fn.oid,fn]));
  for (const original of old) {
    const current=now.get(original.oid); assert.ok(current,`missing ${original.signature}`);
    if (original.signature==='friday_validate_sheet(uuid,integer,jsonb)') {
      assert.deepEqual({...current,prosrc:original.prosrc},original);
      // 047's draft, field, slot and venue checks remain verbatim before the new policy.
      const normalized=src=>src.replaceAll('\r\n','\n').trimEnd();
      const prior=normalized(original.prosrc), present=normalized(current.prosrc);
      assert.ok(present.startsWith(prior.slice(0,prior.lastIndexOf('\nend;'))+'\n  if public.is_hereford_cup_2027(edition) then'));
      assert.equal(current.prosecdef,false);
    } else assert.deepEqual(current,original,original.signature);
    now.delete(original.oid);
  }
  assert.ok(now.size>0);
  for (const fn of now.values()) {
    const [acl]=await f.rows(`select not exists(select from unnest(array['anon','authenticated','service_role']) role_name
      where has_function_privilege(role_name,$1::oid,'EXECUTE')) private,
      (select prorettype='trigger'::regtype from pg_proc where oid=$1::oid) guard`,[fn.oid]);
    assert.equal(acl.private,true,fn.signature);
    assert.ok(!fn.prosecdef || acl.guard,`no new callable definer RPC: ${fn.signature}`);
    assert.deepEqual(fn.proconfig,['search_path=pg_catalog, pg_temp']);
  }
  await assert.rejects(f.as(f.admin,'select public.friday_validate_sheet($1,1,$2)',[f.cup,'{}']),{code:'42501'});
  await assert.rejects(pair(f,{actor:f.blue}),/organizer/i);
  const denied=await texas(f), white=await catalogTee(f,'Pinehurst No. 3','White');
  await assert.rejects(lockTee(f,denied,white,f.white),/not authorized/i);
});

test('upgrading twice preserves old archives, unconfigured sessions, Blue round bindings and exact nonconforming publication replay', async t => {
  const f=await field(t,50), sheet=await fridaySheet(f), p=sheet.payload;
  const morning=await f.addTee(p.texas.course_id,'Blue/White'), afternoon=await catalogTee(f,'Pinehurst No. 4','Lad');
  const old={...p,texas:{...p.texas,tee_id:morning.id,required_tee_shots:2},pairs:{...p.pairs,tee_id:afternoon.id,tie_rule:'no_award'}};
  const receipt=await sheet.publish(old), [a,,b]=receipt.sheet.groups;
  const [squad]=await f.rows('select id,session_id from public.texas_scramble_squads where match_id=$1',[a.card_id]);
  const [entry]=await f.as(f.blue,'select public.submit_texas_scramble_hole($1,1,4,$2) value',[squad.id,f.blue]);
  const first=await postPair(f,f.cup,b.card_id,1);
  const oldOpen=await texas(f,{starts:saturday,shots:1});
  const oldBlue=await f.addTee(f.tee.course_id,'Blue');
  const match=await f.assigned(f.cup,saturday), [r]=await f.round(f.blue,match,oldBlue);
  await f.saveScores(f.blue,r.id,[{hole_number:1,gross_score:4}]);

  // A separate, completed edition with real points, scores and generated archive rows.
  await f.rows('update public.tournaments set edition_year=2099 where id=$1',[f.other]);
  await playExistingFormats(f);
  const historical=await pair(f,{edition:f.other,tee:afternoon,tie:'no_award'});
  for (let h=1;h<=18;h++) await postPair(f,f.other,historical,h);
  await f.rows("insert into public.legacy_editions(edition_year,venue,destination,status,published) values(2099,'Fixture venue','Fixture city','planned',false)");
  const archive=async ()=>(await f.as(f.admin,'select to_jsonb(public.complete_tournament_archive($1)) value',[f.other]))[0].value;
  const archived=await archive();
  assert.equal(archived.published,true);
  const history=[...setupTables,'tournaments','rounds','scores','tees','texas_scramble_hole_scores','match_hole_outcomes',
    'team_score_correction_audit','pair_scramble_scores','pair_scramble_audit','legacy_editions','legacy_results'];
  const before=await snapshot(f,history), sql=await readFile(migration,'utf8');
  assert.ok(before.legacy_results.some(row=>row.edition_id===archived.id));
  await f.db.exec(sql); await f.db.exec(sql);
  assert.deepEqual(await snapshot(f,history),before);
  assert.deepEqual(await sheet.read(),receipt);
  assert.deepEqual(await sheet.publish(old),receipt,'replay returns stored legacy choices, not a reconstruction with current rules');
  assert.deepEqual(await archive(),archived);
  assert.deepEqual(await snapshot(f,history),before);

  assert.deepEqual(await f.as(f.blue,'select tee_id,required_tee_shots from public.texas_scramble_sessions where id=$1',[oldOpen]),
    [{tee_id:null,required_tee_shots:1}]);
  const existing=await lockTee(f,squad.session_id,morning);
  assert.deepEqual([existing.tee_id,existing.required_tee_shots],[morning.id,2]);
  await assert.rejects(lockTee(f,oldOpen,oldBlue,f.admin),/non-Blue tee/i);
  assert.deepEqual(await snapshot(f,history),before,'the played card replay and rejected weekend first tee change no rows');
  const weekend=await lockTee(f,oldOpen,f.tee,f.admin);
  assert.deepEqual([weekend.id,weekend.tee_id,weekend.required_tee_shots],[oldOpen,f.tee.id,1]);
  await f.saveScores(f.blue,r.id,[{hole_number:2,gross_score:5}]);
  assert.deepEqual(await f.rows('select hole_number,gross_score from public.scores where round_id=$1 order by hole_number',[r.id]),
    [{hole_number:1,gross_score:4},{hole_number:2,gross_score:5}]);
  await f.as(f.admin,"select public.correct_team_score_entry('texas_scramble_hole',$1,'Reviewed drive',3,$2,null)",[entry.value.hole.id,f.blue]);
  assert.deepEqual(await f.rows('select gross_score,tee_shot_player_id from public.texas_scramble_hole_scores where id=$1',[entry.value.hole.id]),
    [{gross_score:3,tee_shot_player_id:f.blue}]);
  for (let h=2;h<=9;h++) await postPair(f,f.cup,b.card_id,h);
  const original=await points(f,b.card_id);
  assert.deepEqual([original[0].played,original[0].blue_points,original[0].white_points],[9,0,0]);
  await correctPair(f,f.cup,b.card_id,first.id,1,3); await correctPair(f,f.cup,b.card_id,first.id,2,4);
  assert.deepEqual(await points(f,b.card_id),original,'a correction replays the saved no-award policy, not the new split setting');
  assert.deepEqual(await sheet.publish(old),receipt);
  assert.deepEqual(await archive(),archived);
});
