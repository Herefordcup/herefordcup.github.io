import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';
import { frontNineGross } from '../e2e/helpers/cup-matchups-journey.mjs';
import { openMixedPage, resultProjection } from './fixtures/cup-mixed-page.mjs';

// Real portal, shared scorecard, authenticated SQL and persisted recap composer.
// Only the SDK transport and unrelated bootstrap datasets are local test adapters.
const origin = 'http://127.0.0.1';
let chrome;
before(async () => { chrome = await chromium.launch({ channel: 'chrome', args: ['--disable-background-networking'] }); });
after(async () => { await chrome?.close(); });

async function field(t, commentary) {
  const f = await createMixedEntryFixture(); t.after(() => f.db.close());
  const { tournament, tee, players, blue, white, bluePartner, whitePartner, admin } = f;
  const rows = async (sql, args = []) => (await f.db.query(sql, args)).rows;
  for (const [i,p] of players.entries()) {
    await f.as(admin, 'select public.set_tournament_member_handicap($1,$2,$3)', [tournament,p.user_id,[0,0,9,4][i]]);
    await rows('update profiles set display_name=$2 where id=$1',[p.user_id,['First Blue','First White','Second Blue','Second White'][i]]);
  }
  // Nonempty existing team and personal records are sentinels, not part of this match.
  const pair = randomUUID();
  await f.as(admin, "select public.save_pair_scramble_match($1,$2,0,'Other group',$3,$4,$5,$6,'split',true)",
    [tournament,pair,tee.course_id,tee.id,[blue,bluePartner],[white,whitePartner]]);
  await f.as(blue, "select public.submit_pair_scramble_gross($1,$2,1,'cardinal',1,5)",[tournament,pair]);
  const personal = await f.openRound(white,null,tee.id,0);
  await f.saveScores(white,personal,[{hole_number:1,gross_score:7}]);
  const [event] = await rows("update tournaments set slug='hereford-cup-2027',edition_year=2027,status='live',starts_on='2027-03-18',ends_on='2027-03-21' where id=$1 returning *",[tournament]);
  await rows(`insert into commentary_settings(tournament_id,enabled,tone) values($1,$2,'clean') on conflict(tournament_id) do update set enabled=excluded.enabled,tone=excluded.tone`,[tournament,commentary]);
  const name = 'Saturday Best Ball';
  const [{id}] = await f.as(admin, 'select public.save_cup_side_match_plan($1,$2,$3) id', [JSON.stringify({name,session:'Morning',
    tournament_id:tournament,course_id:tee.course_id,starts_at:'2027-03-20T12:30Z'}),JSON.stringify([{segment_number:1,start_hole:1,end_hole:9,
    format:'fourball',scoring_mode:'net',handicap_allowance:90,point_value:1,entry_mode:'individual_scores',players}]),tee.id]);
  const [{id:segment}] = await rows('select id from match_segments where match_id=$1',[id]);
  const submit = async (actor,a) => (await f.as(actor,'select public.submit_cup_side_hole($1,$2,$3,$4,$5,$6) receipt',
    [a.p_tournament_id,a.p_match_id,a.p_segment_id,a.p_tee_id,a.p_hole,JSON.stringify(a.p_scores)]))[0].receipt;
  for (let h=1;h<=8;h++) for (const side of [0,1]) await submit(players[side].user_id,{p_tournament_id:tournament,p_match_id:id,p_segment_id:segment,
    p_tee_id:tee.id,p_hole:h,p_scores:[side,side+2].map(i=>({user_id:players[i].user_id,gross_score:frontNineGross[h-1][i]}))});
  const ledger = async () => (await rows(`select m.status,s.status as nine,s.differential,s.holes_played,
    (select count(*)::int from rounds r where r.match_id=m.id) rounds,
    (select count(*)::int from scores h join rounds r on r.id=h.round_id where r.match_id=m.id) scores,
    (select count(*)::int from match_result_audit a where a.segment_id=s.id and a.action='finalized') awards,
    public.get_public_tournament_preview()->'totals'->'blue' blue,public.get_public_tournament_preview()->'totals'->'white' white
    from matches m join match_segments s on s.match_id=m.id where m.id=$1`,[id]))[0];
  const publicPreview = () => f.db.transaction(async tx => {
    await tx.exec('set local role anon'); return (await tx.query('select public.get_public_tournament_preview() as preview')).rows[0].preview;
  });
  const savedRows=()=>rows(`select (select jsonb_agg(h order by h.id) from scores h join rounds r on r.id=h.round_id where r.match_id=$1) scores,
    (select jsonb_agg(a order by a.event_sequence) from match_result_audit a where a.segment_id=$2) audit`,[id,segment]);
  const protectedRows = () => Promise.all([
    rows('select * from rounds where id=$1',[personal]),rows('select * from scores where round_id=$1',[personal]),
    rows('select * from pair_scramble_scores where match_id=$1 order by id',[pair]),rows('select * from pair_scramble_nines where match_id=$1 order by id',[pair]),
    rows('select * from tournament_memberships where tournament_id=$1 order by user_id',[tournament]),
  ]);
  return {...f,event,id,segment,name,rows,submit,ledger,protectedRows,pair,publicPreview,savedRows};
}

const sdk = `let outstanding=0;window.standingsIdle=()=>outstanding===0;
  export const createClient=()=>({auth:{getSession:async()=>({data:{session:{user:{id:window.phoneActor}}}})},rpc:window.rpc,
  functions:{invoke:window.invoke},from(table){const filters={};let fields,options;return {select(s,o){fields=s;options=o;return this},eq(k,v){filters[k]=v;return this},
  in(k,v){filters[k]=v;return this},contains(k,v){filters[k]=v;return this},order(){return this},maybeSingle(){return window.readRows(table,fields,filters,true)},
  then(ok,no){if(table==='matches')outstanding++;return window.readRows(table,fields,filters,false,options).then(ok,no).finally(()=>{if(table==='matches')outstanding--})}}}});`;

async function phone(t, f, actor) {
  const page = await chrome.newPage({viewport:{width:360,height:640},serviceWorkers:'block'}); t.after(()=>page.close());
  await page.context().setOffline(true); page.setDefaultTimeout(4500);
  await page.addInitScript(id=>{window.phoneActor=id;},actor);
  const errors = [], p = {page,loads:0,writes:[],reads:[],recaps:0}; page.on('pageerror',e=>errors.push(e.message)); t.after(()=>assert.deepEqual(errors,[]));
  const query = (sql,args=[])=>f.as(actor,sql,args);
  const players = await query(`select m.user_id,m.team,m.status,m.role,jsonb_build_object('display_name',p.display_name,'handicap_index',p.handicap_index) profiles
    from tournament_memberships m join profiles p on p.id=m.user_id where tournament_id=$1 and m.status='active'`,[f.tournament]);
  const me = players.find(p=>p.user_id===actor), memberships = [{...me,tournaments:f.event}];
  const [course] = await query('select id,name from courses where id=$1',[f.tee.course_id]);
  course.tees = await query(`select t.*, (select jsonb_agg(h order by h.hole_number) from holes h where h.tee_id=t.id) holes from tees t where t.course_id=$1`,[course.id]);
  // Standings and score entry see independent SQL snapshots, as PostgREST would.
  const matches = (id=null) => query(`select m.*,jsonb_build_object('name',c.name) courses,
    (select jsonb_agg(to_jsonb(p)||jsonb_build_object('profiles',jsonb_build_object('display_name',n.display_name))) from match_players p join profiles n on n.id=p.user_id where p.match_id=m.id) match_players,
    (select jsonb_agg(to_jsonb(s)||jsonb_build_object('match_hole_outcomes',coalesce((select jsonb_agg(o) from match_hole_outcomes o where o.segment_id=s.id),'[]'),'match_segment_players',(select jsonb_agg(to_jsonb(p)||jsonb_build_object('profiles',jsonb_build_object('display_name',n.display_name)))
      from match_segment_players p join profiles n on n.id=p.user_id where p.segment_id=s.id))) from match_segments s where s.match_id=m.id) match_segments,
    coalesce((select jsonb_agg(to_jsonb(r)||jsonb_build_object('scores',coalesce((select jsonb_agg(h) from scores h where h.round_id=r.id),'[]'))) from rounds r where r.match_id=m.id and r.user_id=$3),'[]') rounds
    from matches m join courses c on c.id=m.course_id where ($1::uuid is null or m.id=$1) and m.tournament_id=$2 order by m.starts_at`,[id,f.tournament,actor]);
  await page.exposeFunction('bootstrap',async()=>{
    p.loads++; const all=await matches(),segments=all.flatMap(m=>m.match_segments);
    const headers=all.map(({rounds,match_segments,...m})=>m);
    return {tournament:f.event,profile:{id:actor,role:'player',...me.profiles},players,courses:[course],memberships,
      assignments:headers.filter(m=>m.match_players.some(p=>p.user_id===actor)).map(m=>({team:me.team,matches:m})),matches:headers,segments,
      rounds:await query('select * from rounds where user_id=$1',[actor]),events:[],statistics:[],commentaries:[],rules:[],scrambleSquads:[],holeOutcomes:segments.flatMap(s=>s.match_hole_outcomes)};
  });
  await page.exposeFunction('memberships',()=>memberships);
  await page.exposeFunction('rpc',async(name,a)=>{
    if (['get_competition_totals','get_captain_draft','get_friday_tee_sheet'].includes(name)) {
      if (name==='get_competition_totals' && p.totalsUnavailable) return {error:{message:'Offline'}};
      assert.deepEqual(a,{target_tournament_id:f.tournament}); return {data:(await query(`select public.${name}($1) v`,[f.tournament]))[0].v};
    }
    if (name==='get_cup_side_card') return {data:(await query('select public.get_cup_side_card($1,$2) v',[a.p_tournament_id,a.p_match_id]))[0].v};
    p.writes.push(name);
    if (name==='submit_match_hole_outcome') return {data:await f.saveOutcome(actor,a.target_segment_id,a.target_hole_number,a.target_winner)};
    assert.equal(name,'submit_cup_side_hole'); return {data:await f.submit(actor,a)};
  });
  await page.exposeFunction('invoke',async(name,{body})=>{
    assert.equal(name,'generate-match-commentary'); assert.deepEqual(body,{matchId:f.id,commentaryType:'post_match',regenerate:false}); p.recaps++;
    const [commentary]=await query("select * from public.create_commentary_draft($1,null,'post_match','clean_steady','offline-fixture',false)",[f.id]);
    return {data:{commentary}};
  });
  await page.exposeFunction('readRows',async(table,fields,filters,single,options)=>{
    if (table==='tournament_memberships') {assert.equal(filters.tournament_id,f.tournament);return {data:players};}
    if (table==='pair_scramble_matches') {assert.equal(filters.tournament_id,f.tournament); return {data:await query(`select m.*, (select jsonb_agg(n) from pair_scramble_nines n where n.match_id=m.id) pair_scramble_nines
      from pair_scramble_matches m where tournament_id=$1 and roster @> $2::jsonb`,[f.tournament,filters.roster])};}
    if (table==='match_players') {
      assert.equal(filters.user_id,actor);assert.equal(filters['matches.tournament_id'],f.tournament);
      if (single) assert.ok(filters.match_id);
      const all=(await matches(filters.match_id)).filter(m=>m.match_players.some(p=>p.user_id===actor));
      const assigned=all.filter(m=>!filters['matches.status'] || filters['matches.status'].includes(m.status)).map(m=>({user_id:actor,team:me.team,matches:m}));
      return {data:single ? assigned[0]??null : assigned};
    }
    // Observe the actual query contract; filter and return only the selected result fields.
    assert.equal(table,'matches'); assert.equal(filters.tournament_id,f.tournament);
    assert.doesNotMatch(fields,/\*|profiles|rounds|scores|roster|match_players/);
    const reply=await resultProjection(query,fields,filters,options);
    p.reads.push(reply.data);return {...reply,...await p.resultReply?.(reply.data)};
  });
  await page.route('**/*',async r=>{
    const u=new URL(r.request().url()); if(u.origin!==origin || r.request().method()!=='GET') return r.abort();
    const js=body=>r.fulfill({contentType:'text/javascript',body});
    if(u.pathname==='/sdk.js') return js(sdk);
    if(u.pathname==='/src/config.js') return js("export const hasSupabaseConfig=()=>true,SUPABASE_URL=location.origin,SUPABASE_PUBLISHABLE_KEY='';");
    if(u.pathname==='/src/supabase.js' && u.search!=='?original') return js(`export * from './supabase.js?original';
      export const loadPlayerData=window.bootstrap,loadOwnTournamentMemberships=window.memberships,requestTournamentMembership=async()=>{};`);
    if(!/^\/(portal\.html|[\w-]+\.css|src\/[\w-]+\.js|assets\/icon\.svg)$/.test(u.pathname)) return r.abort();
    let body=await readFile(new URL(`..${u.pathname}`,import.meta.url),'utf8');
    if(u.pathname==='/portal.html') body=body.replace('</head>','<script type="importmap">{"imports":{"https://esm.sh/@supabase/supabase-js@2":"/sdk.js"}}</script></head>');
    return r.fulfill({contentType:{html:'text/html',css:'text/css',js:'text/javascript',svg:'image/svg+xml'}[u.pathname.split('.').at(-1)],body});
  });
  await page.goto(`${origin}/portal.html`);await expect(page.locator('#dashboardView')).toBeVisible();
  p.originalDocument=await page.evaluateHandle(()=>document);return p;
}
const nav = (p,name)=>p.page.locator('#memberNav').getByRole('button',{name,exact:true}).click();
async function openCard(p,f) {
  await nav(p,'Play'); await p.page.locator(`[data-cup-match-id="${f.id}"]`).click(); await expect(p.page.locator('[data-cup-hole]')).toHaveValue('9');
}
async function post(p,f,side) {
  for (const i of [side,side+2]) await p.page.locator(`[data-cup-player="${f.players[i].user_id}"]`).fill(String(frontNineGross[8][i]));
  await p.page.getByRole('button',{name:'Save hole',exact:true}).click();
  await expect(p.page.locator('[data-cup-status]')).toContainText('Hole 9 saved.');
}
const homePoints = p=>p.page.locator('#cupScorePreview strong');
const resultRow = (p,selector,f)=>p.page.locator(`${selector} article`).filter({hasText:f.name});
const current = (final,scores)=>({status:final?'final':'scheduled',nine:final?'final':'scheduled',differential:final?1:0,holes_played:final?9:0,rounds:4,scores,awards:final?1:0,blue:final?1:0,white:0});

for (const commentary of [false,true]) test(`same-document native standings on both scorers’ phones (commentary ${commentary?'on':'off'})`,async t=>{
  const f=await field(t,commentary), before=await f.protectedRows(); assert.ok(before.every(rows=>rows.length));
  const blue=await phone(t,f,f.blue), white=await phone(t,f,f.white);
  await openCard(blue,f); await openCard(white,f); await post(blue,f,0);
  assert.deepEqual(await f.ledger(),current(false,34));
  await nav(blue,'Home'); await expect(homePoints(blue)).toHaveText(['0','0']); await expect(resultRow(blue,'#recentResults',f)).toContainText('UP NEXT');
  await nav(blue,'Cup'); await expect(resultRow(blue,'#cupMatchList',f)).toContainText('SCHEDULED');
  await expect(blue.page.locator('#cupStandingsScore:visible strong')).toHaveText(['0','0']);
  await post(white,f,1); await expect(white.page.locator('[data-cup-status]')).toContainText('Match complete');
  const settled=await f.ledger(); assert.deepEqual(settled,current(true,36));
  const beforeVisits=await f.savedRows();
  // The completing phone must hear about settlement while Play is still open; a navigation-only fix is insufficient.
  const localVerdict=async()=>({points:await homePoints(white).allTextContents(),home:await resultRow(white,'#recentResults',f).locator('.result-meta strong').textContent(),
    cup:await resultRow(white,'#cupMatchList',f).locator(':scope > strong').textContent()});
  await expect.poll(localVerdict,{message:`SQL verdict: ${JSON.stringify(settled)}`,timeout:2000}).toEqual({points:['1','0'],home:'FINAL',cup:'FINAL'});
  for (const p of [white,blue]) {
    await nav(p,'Home'); await expect(homePoints(p)).toHaveText(['1','0'],{timeout:2000});
    await expect(resultRow(p,'#recentResults',f)).toContainText('FINAL');
    await nav(p,'Cup'); await expect(resultRow(p,'#cupMatchList',f)).toContainText('FINAL');
    await expect(p.page.locator('#cupStandingsScore:visible strong')).toHaveText(['1','0']);
    await expect(resultRow(p,'#cupMatchList',f)).toContainText('Blue wins 1 Up');
    await expect(resultRow(p,'#recentResults',f)).toContainText('Blue wins 1 Up');
    assert.equal(p.loads,1,'no reload or whole-dashboard refetch'); assert.deepEqual(p.writes,['submit_cup_side_hole']);
  }
  assert.deepEqual([blue.recaps,white.recaps],[0,Number(commentary)]);
  const recaps=await f.rows('select match_id,status,commentary from match_commentaries where match_id=$1',[f.id]);
  assert.equal(recaps.length,Number(commentary));
  if(commentary){assert.equal(recaps[0].status,'approved');await nav(white,'Home');await expect(resultRow(white,'#recentResults',f)).toContainText(recaps[0].commentary);}
  assert.deepEqual(await f.savedRows(),beforeVisits,'navigating did not change any gross, owner, attribution or award');
  assert.deepEqual(await f.protectedRows(),before);assert.deepEqual(await f.ledger(),current(true,36));
  t.diagnostic(`SQL: ${settled.rounds} rounds, ${settled.scores} scores, ${settled.awards} award; Home and Cup on both phones: FINAL, Blue ${settled.blue} · White ${settled.white}; ${recaps.length} recap(s).`);
});

test('a committed final with an unavailable standings read stays locked; only verified reads restore the standings',async t=>{
  const f=await field(t,false), blue=await phone(t,f,f.blue), white=await phone(t,f,f.white);
  await openCard(blue,f); await openCard(white,f); await post(blue,f,0);
  // Keep the actual unsubmitted input across visits (not a synthetic JS-side draft).
  const editor=white.page.locator(`[data-cup-player="${f.white}"]`);
  await editor.fill('7'); await editor.evaluate(input=>{window.originalEditor=input;});
  await nav(white,'Cup'); await expect(white.page.locator('#cupStandingsScore strong')).toHaveText(['0','0']);
  const previous=structuredClone(white.reads.at(-1)); assert.equal(previous[0].status,'scheduled');
  await openCard(white,f); await expect(editor).toHaveValue('7'); assert.ok(await editor.evaluate(input=>input===window.originalEditor));
  white.resultReply=()=>({error:{message:'Offline'}});
  await post(white,f,1); await expect(white.page.locator('[data-cup-status]')).toContainText('Match complete');
  await expect(white.page.getByRole('button',{name:'Save hole',exact:true})).toBeDisabled();
  await expect(white.page.locator('#syncStatus')).toContainText('Standings unavailable');
  await nav(white,'Cup'); await expect(white.page.locator('#cupStandingsStatus')).toContainText(/unavailable.*retry/i);
  await expect(white.page.locator('#cupStandingsScore:visible strong')).toHaveText(['—','—']);
  await expect(resultRow(white,'#cupMatchList',f)).not.toContainText('SCHEDULED');
  white.resultReply=()=>({data:previous}); // A pre-settlement projection is not a successful retry.
  await nav(white,'Home'); await expect(white.page.locator('#cupPointsStatus')).toContainText(/unavailable.*retry/i);
  await expect(homePoints(white)).toHaveText(['—','—']); await expect(resultRow(white,'#recentResults',f)).not.toContainText('UP NEXT');
  white.resultReply=data=>{const wrong=structuredClone(data);wrong[0].match_segments[0].id=randomUUID();return {data:wrong};};
  await nav(white,'Cup');await expect(white.page.locator('#cupStandingsStatus')).toContainText(/unavailable.*retry/i);
  await expect(resultRow(white,'#cupMatchList',f)).toContainText('RESULT UNAVAILABLE');await expect(white.page.locator('#cupStandingsScore strong')).toHaveText(['—','—']);
  white.resultReply=null; white.totalsUnavailable=true; // Other competitions are independent of this native verdict.
  await nav(white,'Cup'); await expect(white.page.locator('#cupStandingsStatus')).toContainText(/unavailable/i);
  await expect(resultRow(white,'#cupMatchList',f)).toContainText('FINAL'); await expect(white.page.locator('#cupStandingsScore strong')).toHaveText(['—','—']);
  white.totalsUnavailable=false;
  await nav(white,'Cup'); await expect(white.page.locator('#cupStandingsScore:visible strong')).toHaveText(['1','0']);
  await expect(resultRow(white,'#cupMatchList',f)).toContainText('FINAL'); await expect(white.page.locator('#syncStatus')).toContainText('Synced');
  assert.deepEqual(white.writes,['submit_cup_side_hole']); assert.equal(white.recaps,0); assert.equal(white.loads,1);
  assert.deepEqual(await f.ledger(),current(true,36));
});

test('a late pre-settlement Home read cannot rewind Cup, and a response for a previous session is not marked current',async t=>{
  const f=await field(t,false), blue=await phone(t,f,f.blue), white=await phone(t,f,f.white);
  await openCard(blue,f); await openCard(white,f); await post(blue,f,0);
  const pause=p=>{
    const entered=Promise.withResolvers(), release=Promise.withResolvers();
    p.resultReply=async data=>{p.resultReply=null;entered.resolve(data);await release.promise;return {data};};
    return {snapshot:entered.promise,resume:release.resolve};
  };
  const old=pause(blue);await nav(blue,'Home');assert.equal((await old.snapshot)[0].status,'scheduled');
  await post(white,f,1); await nav(blue,'Cup'); await expect(blue.page.locator('#cupStandingsScore:visible strong')).toHaveText(['1','0']);
  old.resume(); await blue.page.waitForFunction(()=>window.standingsIdle());
  await expect(resultRow(blue,'#cupMatchList',f)).toContainText('FINAL'); await expect(homePoints(blue)).toHaveText(['1','0']);

  const changed=pause(blue);await nav(blue,'Home');assert.equal((await changed.snapshot)[0].status,'final');
  await blue.page.evaluate(other=>{window.phoneActor=other;},f.bluePartner); changed.resume();
  await expect(blue.page.locator('#syncStatus')).toContainText('Standings unavailable'); await expect(homePoints(blue)).toHaveText(['—','—']);
  await blue.page.evaluate(actor=>{window.phoneActor=actor;},f.blue); await nav(blue,'Cup');
  await expect(blue.page.locator('#cupStandingsScore:visible strong')).toHaveText(['1','0']);
  assert.deepEqual(blue.writes,['submit_cup_side_hole']);assert.deepEqual(white.writes,['submit_cup_side_hole']);assert.deepEqual(await f.ledger(),current(true,36));
});

async function otherNine(f, bound) {
  const name=bound?'Later Singles':'Back nine hole winners';
  const plan={name,tournament_id:f.tournament,course_id:f.tee.course_id,session:'Afternoon',starts_at:'2027-03-20T17:00:00Z'};
  const nine={segment_number:1,start_hole:10,end_hole:18,format:'singles',scoring_mode:'net',handicap_allowance:100,
    point_value:1,entry_mode:bound?'individual_scores':'hole_outcomes',players:f.players.slice(0,2)};
  const args=[JSON.stringify(plan),JSON.stringify([nine])];
  const [{id}]=bound?await f.as(f.admin,'select public.save_cup_side_match_plan($1,$2,$3) id',[...args,f.tee.id])
    :await f.as(f.admin,'select public.save_match_plan_with_entry_modes($1,$2) id',args);
  const [{id:segment}]=await f.rows('select id from match_segments where match_id=$1',[id]);
  return {id,name,segment};
}
const awards=f=>f.rows(`select l.source_match_id as match,l.source_segment_id as segment,l.cardinal_points::float8 blue,l.silver_points::float8 white
  from competition_archive_lines l join match_result_audit a on a.segment_id=l.source_segment_id and a.action='finalized'
  where l.tournament_id=$1 order by blue desc`,[f.tournament]);
async function settledPhones(t,f) {
  const blue=await phone(t,f,f.blue), white=await phone(t,f,f.white);
  await openCard(blue,f);await openCard(white,f);await post(blue,f,0);await post(white,f,1);
  await expect(white.page.locator('[data-cup-status]')).toContainText('Match complete');
  assert.deepEqual(await f.ledger(),current(true,36));
  return [blue,white];
}
async function standings(p,points,cards) {
  for(const [view,score,list] of [['Home','#cupScorePreview','#recentResults'],['Cup','#cupStandingsScore','#cupMatchList']]) {
    await nav(p,view);await expect(p.page.locator(`${score}:visible strong`)).toHaveText(points);
    for (const [card,status,verdict] of cards) {
      const row=resultRow(p,list,card);
      await expect(row.locator(view==='Home'?'.result-meta strong':':scope > strong')).toHaveText(status==='scheduled'?(view==='Home'?'UP NEXT':'SCHEDULED'):status);
      if (verdict) await expect(row).toContainText(verdict);
    }
  }
  assert.ok(await p.page.evaluate(original=>original===document,p.originalDocument),'same reporter document');
  assert.equal(p.loads,1,'no whole-dashboard refetch');
}

test('split nines: both retained phones see the Best Ball and null-tee hole-winner awards',async t=>{
  const f=await field(t,false),back=await otherNine(f,false),[blue,white]=await settledPhones(t,f);
  const best=[f,'FINAL','Blue wins 1 Up'];
  for (const p of [blue,white]) await standings(p,['1','0'],[best,[back,'scheduled']]);
  await nav(white,'Play');await white.page.locator(`[data-cup-match-id="${back.id}"]`).click();
  for (let i=0;i<5;i++) {
    const hole=white.page.locator('#holeOutcomeRows .outcome-hole-row').nth(i);
    await hole.getByLabel('Hole result').selectOption('silver');await hole.getByRole('button',{name:'Save hole',exact:true}).click();
    await expect(hole.getByRole('button',{name:'Locked',exact:true})).toBeDisabled();
  }
  await expect(white.page.locator('#saveMessage')).toContainText('Match complete');
  const paid=[{match:f.id,segment:f.segment,blue:1,white:0},{match:back.id,segment:back.segment,blue:0,white:1}];
  assert.deepEqual(await awards(f),paid);
  const preview=await f.publicPreview();assert.deepEqual([preview.totals.blue,preview.totals.white],[1,1]);
  assert.deepEqual(preview.matches.map(m=>[m.name,m.status,m.segments[0].status,m.segments[0].result]),
    [[f.name,'final','final',{differential:1,holesPlayed:9}],[back.name,'final','final',{differential:-5,holesPlayed:5}]]);
  assert.deepEqual(await f.rows('select cup_tee_id,(select count(*)::int from rounds where match_id=m.id) rounds from matches m where id=$1',[back.id]),[{cup_tee_id:null,rounds:0}]);

  // Independent fresh-document control also exercises the unmodified loadPlayerData bootstrap.
  const writes=[],fresh=await openMixedPage(t,chrome,{...f,cup:f.tournament},f.blue,'portal.html',writes);
  await expect(fresh.locator('#cupScorePreview:visible strong')).toHaveText(['1','1']);
  await nav({page:fresh},'Cup');await expect(fresh.locator('#cupStandingsScore:visible strong')).toHaveText(['1','1']);
  const both=[best,[back,'FINAL','White wins 5 & 4']];
  await standings(blue,['1','1'],both); // Original non-submitting phone, not the fresh-document control.
  await expect(homePoints(white)).toHaveText(['1','1']); // The native hole-winner receipt, before leaving Play.
  await expect(resultRow(white,'#cupMatchList',back)).toContainText('White wins 5 & 4');
  await standings(white,['1','1'],both);
  assert.deepEqual(blue.writes,['submit_cup_side_hole']);assert.deepEqual(white.writes,['submit_cup_side_hole',...Array(5).fill('submit_match_hole_outcome')]);
  assert.deepEqual(await awards(f),paid);assert.deepEqual(writes,[]);
  t.diagnostic('Native public/award rows and original Blue/White Home + Cup: 1–1; Blue wins 1 Up, White wins 5 & 4, one award per nine.');
});

test('organizer changes the tee and later rebuilds another unplayed lineup; the verified final and Cup score survive on both phones',async t=>{
  const f=await field(t,false),later=await otherNine(f,true),phones=await settledPhones(t,f);
  const cards=[[f,'FINAL','Blue wins 1 Up'],[later,'scheduled']],one=[{match:f.id,segment:f.segment,blue:1,white:0}];
  const before=await f.protectedRows(), frozen=await f.savedRows(), publicBefore=await f.publicPreview();
  assert.deepEqual([publicBefore.totals.blue,publicBefore.totals.white],[1,0]);
  const plan=async()=>(await f.rows(`select m.cup_tee_id tee,m.status,s.id segment,s.status nine,
    (select array_agg(p.user_id order by p.playing_order) from match_segment_players p where p.segment_id=s.id) lineup,
    (select count(*)::int from rounds where match_id=m.id) rounds from matches m join match_segments s on s.match_id=m.id where m.id=$1`,[later.id]))[0];
  const original=await plan();assert.deepEqual(original,{tee:f.tee.id,status:'scheduled',segment:later.segment,nine:'scheduled',lineup:[f.blue,f.white],rounds:0});
  assert.deepEqual(await awards(f),one);for (const p of phones) await standings(p,['1','0'],cards);
  const writes=[],admin=await openMixedPage(t,chrome,{...f,cup:f.tournament},f.admin,`admin.html?tool=matches&edition=${f.tournament}`,writes);
  const form=admin.locator('#matchPlanForm');await form.locator('#matchPlanExisting').selectOption(later.id);
  const save=async()=>{await form.getByRole('button',{name:'Save match plan'}).click();await expect(form.locator('#matchPlanMessage')).toHaveText('Match plan saved.');};
  await expect(form.locator('#matchTee')).toHaveValue(f.tee.id);await form.locator('#matchTee').selectOption(f.alternate.id);await save();
  const changed=await plan();assert.deepEqual(changed,{...original,tee:f.alternate.id});assert.deepEqual(await f.ledger(),current(true,36));assert.deepEqual(await awards(f),one);
  const fresh=await phone(t,f,f.blue);await standings(fresh,['1','0'],cards);
  for (const p of phones) await standings(p,['1','0'],cards);

  await form.locator('[data-player-select]').first().selectOption(f.bluePartner);await save();
  const rebuilt=await plan();assert.notEqual(rebuilt.segment,original.segment);
  assert.deepEqual(rebuilt,{...changed,segment:rebuilt.segment,lineup:[f.bluePartner,f.white]});
  for (const p of phones) {await standings(p,['1','0'],cards);assert.deepEqual(p.writes,['submit_cup_side_hole']);}
  await nav(phones[0],'Play');await expect(phones[0].page.locator(`[data-cup-match-id="${f.pair}"]`)).toBeVisible();
  await expect(phones[0].page.locator(`[data-cup-match-id="${later.id}"]`)).toHaveCount(0);
  assert.deepEqual(writes.map(w=>[w.name,w.args.match_payload.id,w.args.p_tee_id]),Array(2).fill(['save_cup_side_match_plan',later.id,f.alternate.id]));
  assert.deepEqual(await f.ledger(),current(true,36));assert.deepEqual(await awards(f),one);assert.deepEqual(await f.protectedRows(),before);
  const after=await f.publicPreview();assert.deepEqual(after.totals,publicBefore.totals);assert.deepEqual(after.matches[0],publicBefore.matches[0]);
  assert.deepEqual(await f.savedRows(),frozen,'every locked gross, owner, reporter, and the original final audit row survived both edits');
  t.diagnostic('Native tee change kept the scheduled segment; lineup rebuild replaced it. Final stayed Blue 1 Up, one award, 1–0 in both original documents.');
});

test('a card published after login is discoverable; an incomplete or wrong-edition reply cannot mask a verified correction',async t=>{
  const f=await field(t,false),[blue,white]=await settledPhones(t,f);
  const best=[f,'FINAL','Blue wins 1 Up'];await standings(blue,['1','0'],[best]);
  const later=await otherNine(f,false);await standings(blue,['1','0'],[best,[later,'scheduled']]);
  const [{id:round}]=await f.rows('select id from rounds where match_id=$1 and user_id=$2',[f.id,f.white]);
  await f.as(f.admin,"select public.correct_hole_score($1,9,'Scorecard confirms a birdie',3,false)",[round]);
  // The actual correction changes the result, not the segment ID or the number of awards.
  const preview=await f.publicPreview();assert.deepEqual([preview.totals.blue,preview.totals.white,preview.matches[0].segments[0].result],[0.5,0.5,{differential:0,holesPlayed:9}]);
  assert.deepEqual(await awards(f),[{match:f.id,segment:f.segment,blue:0.5,white:0.5}]);
  const corrected=[f,'FINAL','Match Halved'];
  for (const bad of [rows=>rows.filter(m=>m.id!==later.id),rows=>rows.map(m=>m.id===later.id?{...m,tournament_id:randomUUID(),name:'Foreign edition result'}:m)]) {
    blue.resultReply=rows=>({data:bad(rows)});
    await standings(blue,['—','—'],[corrected,[later,'RESULT UNAVAILABLE']]);
    await expect(blue.page.locator('#cupStandingsStatus')).toContainText(/unavailable.*retry/i);
    await expect(blue.page.locator('#cupMatchList')).not.toContainText('Foreign edition result');
  }
  blue.resultReply=null;
  for (const p of [blue,white]) {await standings(p,['0.5','0.5'],[corrected,[later,'scheduled']]);assert.deepEqual(p.writes,['submit_cup_side_hole']);}
  assert.equal((await f.ledger()).awards,1);
});
