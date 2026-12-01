import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';

// Real organizer page, auth gate, data adapters and controls. Only the SDK transport is local.
const origin = 'http://127.0.0.1', root = new URL('../', import.meta.url);
const id = n => `98000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [cup, other, organizer, blue, partner, white, rival, pine, dunes, copper, gold, sand, saved] = Array.from({length:13}, (_,n) => id(n+1));
const holes = Array.from({length:18}, (_, i) => ({hole_number:i+1, stroke_index:18-i, par:4}));
function fixture() {
  const tournaments = [
    {id:cup, slug:'hereford-cup-2027', edition_year:2027, name:'Test Cup', status:'open'},
    {id:other, slug:'other-cup', edition_year:2027, name:'Other edition', status:'open'},
  ];
  const profiles = [organizer,blue,partner,white,rival].map((id,i) => ({id, role:i?'player':'admin', display_name:`Test golfer ${i}`, handicap_index:12}));
  const memberships = profiles.map((p,i) => ({user_id:p.id, tournament_id:cup, status:'active', role:'player', team:i<3?'cardinal':'silver', profiles:p, tournaments:tournaments[0]}));
  const tee = (course_id,id,name,extra={}) => ({course_id,id,name,rating_category:'M',rating:71.3,slope:121,par:72,rating_par:72,holes,...extra});
  const course = (id,name,tees) => ({id,name,tees,active:true,available_from:null,unavailable_until:null});
  const courses = [course(pine,'Test Pines',[
    tee(pine,copper,'White'), tee(pine,gold,'Gold',{rating_category:'U'}), tee(pine,id(20),'Blue / White'),
    tee(pine,id(21),'White',{rating:null,slope:null}), tee(pine,id(22),'Red',{rating_category:'F'}),
    tee(pine,id(23),'Forward',{holes:holes.map(h=>({...h,stroke_index:1}))}),
  ]), course(dunes,'Test Dunes',[tee(dunes,sand,'Sand')])];
  return {actor:organizer, tournaments, profiles, memberships, courses, matches:[], rounds:[], reads:[], writes:[]};
}
const sdk = `export const createClient=()=>({auth:{getSession:()=>window.testSession()},rpc:window.testRpc,
  from(table){const q={table,filters:{}};return {select(s){q.select=s;return this},eq(k,v){q.filters[k]=v;return this},
    in(){return this},order(){return this},limit(){return this},range(){return this},abortSignal(){return this},
    single(){return window.testRows(q,true)},maybeSingle(){return window.testRows(q,true)},then(ok,no){return window.testRows(q,false).then(ok,no)}}}});`;
let chrome;
before(async () => { chrome = await chromium.launch({channel:'chrome'}); });
after(async () => { await chrome?.close(); });
async function open(t,f,query='?tool=matches') {
  const page = await chrome.newPage({serviceWorkers:'block', viewport:{width:375,height:667}, timezoneId:'America/New_York'});
  t.after(() => page.close());
  const errors = []; page.on('pageerror', e => errors.push(e.message)); t.after(() => assert.deepEqual(errors, []));
  page.setDefaultTimeout(4000);
  await page.exposeFunction('testSession', () => ({data:{session:{user:{id:f.actor}}}}));
  await page.exposeFunction('testRows', async (q, one) => {
    f.reads.push(q);
    const special = await f.read?.(q); if (special !== undefined) return special;
    const tables = {tournaments:f.tournaments, profiles:f.profiles, tournament_memberships:f.memberships, courses:f.courses,
      tees:f.courses.flatMap(c=>c.tees), matches:f.matches, rounds:f.rounds, legacy_editions:f.archives};
    let rows = (tables[q.table] ?? []).filter(r=>Object.entries(q.filters).every(([k,v])=>k.includes('.') || r[k]===v));
    if (q.table==='courses' && !q.select.includes('holes(')) rows = rows.map(c=>({...c,tees:c.tees.map(({holes,course_id,...compact})=>compact)}));
    return {data:one ? rows[0] ?? null : rows};
  });
  await page.exposeFunction('testRpc', async (name,args) => {
    if (name==='is_tournament_admin') return {data:f.profiles.find(p=>p.id===f.actor)?.role==='admin' || f.memberships.some(m=>m.user_id===f.actor && m.tournament_id===args.target_tournament_id && m.role==='admin' && m.status==='active')};
    if (name==='get_competition_totals') return {data:{blue:0,white:0,event_count:0,pending_count:0}};
    if (name==='get_captain_draft') return {data:{tournament_id:cup,status:'not_started',entries:[],roster:f.profiles}};
    if (!['save_match_plan_with_entry_modes','save_cup_side_match_plan'].includes(name)) throw Error(`Unexpected RPC: ${name}`);
    f.writes.push({name,args});
    const special = await f.write?.(name,args); if (special !== undefined) return special;
    const m=args.match_payload, key=m.id ?? saved, existing=f.matches.find(r=>r.id===key);
    if (m.intent==='rename') { existing.name=m.name; return {data:existing.id}; }
    const row={...existing,...m, id:key, cup_tee_id:args.p_tee_id ?? existing?.cup_tee_id ?? null,format:args.segment_payload[0].format,
      match_segments:args.segment_payload.map(({players,...s},i)=>({...s,match_id:key,id:id(50+i),match_stroke_cap:1,status:'scheduled',match_segment_players:players,match_hole_outcomes:[]}))};
    f.matches=[...f.matches.filter(r=>r.id!==key),row];return {data:key};
  });
  await page.route('**/*',async r=>{
    const u=new URL(r.request().url()); if (u.origin!==origin || r.request().method()!=='GET') return r.abort();
    const js=body=>r.fulfill({contentType:'text/javascript',body});
    if(u.pathname==='/local-sdk.js') return js(sdk);
    if(u.pathname==='/src/config.js') return js("export const hasSupabaseConfig=()=>true,SUPABASE_URL=location.origin,SUPABASE_PUBLISHABLE_KEY='local';");
    if(!/^\/(?:admin\.html|[\w-]+\.css|src\/[\w-]+\.js|assets\/icon\.svg)$/.test(u.pathname)) return r.abort();
    let body=await readFile(new URL(u.pathname.slice(1),root),'utf8');
    if(u.pathname==='/admin.html') body=body.replace('</head>','<script type="importmap">{"imports":{"https://esm.sh/@supabase/supabase-js@2":"/local-sdk.js"}}</script></head>');
    return r.fulfill({contentType:{html:'text/html',css:'text/css',js:'text/javascript',svg:'image/svg+xml'}[u.pathname.split('.').at(-1)],body});
  });
  await page.goto(`${origin}/admin.html${query}`); await page.locator('#adminContent').waitFor().catch(async error=>{throw Error(await page.locator('#adminStatus').innerText() || error.message);});return page;
}
const values = locator => locator.evaluateAll(list=>list.map(el=>el.value));
async function bestBall(form) {
  await form.locator('[name=matchName]').fill('Morning Best Ball');
  await form.locator('[name=session]').fill('Saturday morning');
  await form.locator('[name=startsAt]').fill('2027-03-20T08:30');
  await form.locator('.remove-segment').last().click();
  await form.locator('[name=format]').selectOption('fourball');
  for (const [i,who] of [blue,partner,white,rival].entries()) await form.locator('[data-player-select]').nth(i).selectOption(who);
}

test('the organizer chooses an eligible course tee for a Best Ball nine; its native ID and tee reopen after save', async t=>{
  const f=fixture(), page=await open(t,f), form=page.locator('#matchPlanForm');
  await bestBall(form);
  await form.locator('#matchCourse').selectOption(pine);
  const tee=form.getByRole('combobox',{name:'Match tee',exact:true});
  await expect(tee).toBeVisible(); await expect(tee).toBeEnabled();
  assert.deepEqual(await values(tee.locator('option')),['',gold,copper]);
  await expect(tee).toHaveValue('');
  assert.equal(f.writes.length,0);
  await tee.selectOption(gold);
  const fits=await tee.evaluate(el=>{const r=el.getBoundingClientRect();return r.left>=0 && r.right<=innerWidth && document.documentElement.scrollWidth===innerWidth;});
  assert.ok(fits,'the organizer can reach the tee selector at phone width without horizontal scrolling');
  await form.getByRole('button',{name:'Save match plan'}).click();
  await expect(form.locator('#matchPlanMessage')).toHaveText('Match plan saved.');
  assert.equal(f.writes.length,1);
  const [{name,args}]=f.writes;
  assert.equal(name,'save_cup_side_match_plan');assert.equal(args.p_tee_id,gold);assert.equal(args.match_payload.course_id,pine);
  assert.deepEqual(Object.keys(args).sort(),['match_payload','p_tee_id','segment_payload']);
  const [nine]=args.segment_payload;
  assert.deepEqual([nine.start_hole,nine.end_hole,nine.point_value,nine.format,nine.entry_mode,nine.handicap_allowance],[1,9,1,'fourball','individual_scores',90]);
  assert.deepEqual(nine.players.map(p=>p.user_id),[blue,partner,white,rival]);
  await expect(form.locator('#matchPlanExisting')).toHaveValue(saved);await expect(tee).toHaveValue(gold);
  assert.ok(f.reads.some(q=>q.table==='matches' && q.filters.tournament_id===cup),'scoped post-save readback');
});
function savedSingles(overrides={}) {
  const match={id:id(61),tournament_id:cup,name:'Original plan',session:'Morning',starts_at:'2027-03-20T12:15:00Z',course_id:pine,
    format:'singles',scoring_mode:'net',status:'scheduled',cup_tee_id:null};
  match.match_segments=[{id:id(62),match_id:match.id,segment_number:1,start_hole:1,end_hole:9,format:'singles',scoring_mode:'net',
    entry_mode:'individual_scores',point_value:1,handicap_allowance:100,match_stroke_cap:1,status:'scheduled',holes_played:0,match_hole_outcomes:[],
    match_segment_players:[{user_id:blue,team:'cardinal',side:'cardinal',playing_order:1},{user_id:white,team:'silver',side:'silver',playing_order:2}]}];
  return Object.assign(match,overrides);
}

test('opening or renaming an unbound match keeps its original scorecard; explicit setup binds the same ID', async t=>{
  const f=fixture(), old=savedSingles();f.matches=[old];
  const page=await open(t,f), form=page.locator('#matchPlanForm'), pick=form.locator('#matchPlanExisting'), tee=form.locator('#matchTee');
  const setup=form.getByRole('button',{name:'Set up side scoring',exact:true});
  await pick.selectOption(old.id); await expect(tee).toBeHidden(); await expect(setup).toBeVisible();
  await expect(form.locator('#matchLegacyHelp')).toContainText('original score');
  assert.equal(f.writes.length,0); assert.equal(f.reads.filter(r=>r.table==='tees').length,0);
  await form.locator('[name=matchName]').fill('Renamed only'); await form.locator('[type=submit]').click();
  await expect(form.locator('#matchPlanMessage')).toHaveText('Match plan saved.');
  assert.equal(f.writes[0].name,'save_match_plan_with_entry_modes'); assert.equal(f.matches[0].cup_tee_id,null);
  assert.equal(f.writes[0].args.match_payload.id,old.id); await expect(tee).toBeHidden();
  await setup.click(); await expect(tee).toBeEnabled(); await expect(tee).toHaveValue('');
  assert.equal(f.writes.length,1); await tee.selectOption(copper); await form.locator('[type=submit]').click();
  await expect(form.locator('#matchPlanMessage')).toHaveText('Match plan saved.');
  await expect(pick).toHaveValue(old.id); await expect(tee).toHaveValue(copper);
  assert.equal(f.writes[0].args.match_payload.enable_side_scoring,undefined);
  assert.equal(f.writes[1].args.match_payload.enable_side_scoring,true,'conversion requires a separate affirmative intent, not just a rename with a tee');
  assert.deepEqual(f.writes.map(w=>[w.name,w.args.match_payload.id,w.args.p_tee_id]),[
    ['save_match_plan_with_entry_modes',old.id,undefined],['save_cup_side_match_plan',old.id,copper]]);
});

test('a started round locks the bound setup even with zero scores; the unbound counterpart cannot opt in', async t=>{
  const f=fixture(), bound=savedSingles({cup_tee_id:gold}), legacy=savedSingles({id:id(78)}); f.matches=[bound,legacy];
  f.rounds=[{id:id(79),match_id:bound.id,scores:[]},{id:id(80),match_id:legacy.id,scores:[]}];
  const page=await open(t,f), form=page.locator('#matchPlanForm'), pick=form.locator('#matchPlanExisting'), tee=form.locator('#matchTee');
  await pick.selectOption(bound.id); await expect(tee).toHaveValue(gold); await expect(tee).toBeDisabled();
  await expect(form.locator('#matchCourse')).toBeDisabled(); await expect(form.locator('[name=format]')).toBeDisabled();
  assert.equal(f.reads.filter(r=>r.table==='tees').length,0);
  await form.locator('[name=matchName]').fill('Name only');await form.locator('[type=submit]').click();
  await expect(form.locator('#matchPlanMessage')).toHaveText('Match plan saved.');
  assert.deepEqual(f.writes[0],{name:'save_cup_side_match_plan',args:{match_payload:{intent:'rename',id:bound.id,tournament_id:cup,name:'Name only'},segment_payload:[],p_tee_id:null}});
  await expect(tee).toHaveValue(gold);await expect(tee).toBeDisabled();
  await pick.selectOption(legacy.id); await expect(tee).toBeHidden();
  await expect(form.getByRole('button',{name:'Set up side scoring'})).toBeHidden();
  assert.equal(f.writes.length,1);
});

test('switching course invalidates a delayed tee list; changing edition cannot discard an unsubmitted Cup lineup silently', async t=>{
  const f=fixture(), readStarted=Promise.withResolvers(), oldCourse=Promise.withResolvers();
  f.read=async q=>{if(q.table==='tees' && q.filters.course_id===pine){readStarted.resolve();return await oldCourse.promise;}};
  const page=await open(t,f), form=page.locator('#matchPlanForm'), course=form.locator('#matchCourse'), tee=form.locator('#matchTee');
  await bestBall(form);await course.selectOption(pine);await readStarted.promise;
  await course.selectOption(dunes);await expect(tee).toHaveValue(sand);
  oldCourse.resolve({data:f.courses[0].tees});
  const edition=form.locator('#matchTournament'); let prompted=0;
  page.once('dialog',async dialog=>{prompted++;await dialog.dismiss();});
  await edition.selectOption(other);
  assert.equal(prompted,1,'ask before discarding the practice lineup');
  await expect(edition).toHaveValue(cup);await expect(tee).toHaveValue(sand);
  assert.deepEqual(await values(form.locator('[data-player-select]')),[blue,partner,white,rival]);
  page.once('dialog',async dialog=>dialog.accept());await edition.selectOption(other);await expect(tee).toBeHidden();
  await edition.selectOption(cup);await expect(course).toHaveValue('');await expect(tee).toHaveValue('');
  assert.equal(f.writes.length,0);
});

test('an edition admin, not a global admin, can plan for their own edition only',async t=>{
  const f=fixture();f.profiles[0].role='player';f.memberships[0].role='admin';f.tournaments[1].status='setup';
  f.memberships.push({...f.memberships[0],role:'player',tournament_id:other,tournaments:f.tournaments[1]});
  const page=await open(t,f), form=page.locator('#matchPlanForm');
  assert.deepEqual(await values(form.locator('#matchTournament option')),[cup]);
  await bestBall(form);await form.locator('#matchCourse').selectOption(dunes);await expect(form.locator('#matchTee')).toHaveValue(sand);
  await form.locator('[type=submit]').click();await expect(form.locator('#matchPlanMessage')).toHaveText('Match plan saved.');
  assert.equal(f.writes[0].args.match_payload.tournament_id,cup);
  assert.equal(f.profiles[0].role,'player');
});

test('changing a time keeps an eligible chosen tee; an unavailable playing date and a stale tee cannot be saved',async t=>{
  const f=fixture();f.courses[0].available_from='2027-03-19';
  const page=await open(t,f), form=page.locator('#matchPlanForm'), tee=form.locator('#matchTee'), time=form.locator('[name=startsAt]');
  await bestBall(form);await form.locator('#matchCourse').selectOption(pine);await tee.selectOption(gold);
  await time.fill('2027-03-21T09:00');await expect(tee).toHaveValue(gold);
  await time.fill('2027-03-18T09:00');await expect(tee).toBeDisabled();await expect(form.locator('#matchTeeHelp')).toContainText('not available');
  await form.locator('[type=submit]').click();await expect(form.locator('#matchPlanMessage')).toContainText('eligible rated tee');
  await time.fill('2027-03-20T09:00');await expect(tee).toBeEnabled();await expect(tee).toHaveValue('');
  await tee.evaluate((el,v)=>{el.add(new Option('Previous course tee',v));el.value=v;},sand);
  await form.locator('[type=submit]').click();await expect(form.locator('#matchPlanMessage')).toContainText('eligible rated tee');
  assert.equal(f.writes.length,0);
});

test('a wrong-tee readback for the saved match locks the draft rather than reporting success or making a second insert',async t=>{
  const f=fixture();f.read=q=>{
    if(q.table==='matches' && q.filters.tournament_id===cup && f.writes.length) return {data:[{...f.matches[0],cup_tee_id:copper}, {...f.matches[0],id:id(75)}]};
  };
  const page=await open(t,f), form=page.locator('#matchPlanForm');await bestBall(form);
  await form.locator('#matchCourse').selectOption(pine);await form.locator('#matchTee').selectOption(gold);
  await form.locator('[type=submit]').click();await expect(form.locator('#matchPlanMessage')).toContainText(/course and tee do not match/i);
  await expect(form.locator('#matchPlanExisting')).toHaveValue(saved);await expect(form.locator('#matchTee')).toHaveValue(gold);
  await expect(form.locator('[type=submit]')).toBeDisabled();await form.evaluate(el=>el.requestSubmit());assert.equal(f.writes.length,1);
});

for (const issue of ['wrong ID','wrong name','missing tee']) {
  test(`an unverified bound rename (${issue}) keeps the form and asks to reopen, not to submit again`, async t => {
    const f=fixture(), bound=savedSingles({cup_tee_id:gold}); f.matches=[bound];
    if (issue==='wrong ID') f.write=()=>({data:id(89)});
    else f.read=q=>{
      if(q.table==='matches' && f.writes.length) return {data:[{...bound,...(issue==='wrong name'?{name:'Other name'}:{cup_tee_id:null})}]};
    };
    const page=await open(t,f), form=page.locator('#matchPlanForm');
    await form.locator('#matchPlanExisting').selectOption(bound.id);
    await form.locator('[name=matchName]').fill('Keep this draft');
    await form.locator('[type=submit]').click();
    await expect(form.locator('#matchPlanMessage')).toContainText(/rename could not be (?:confirmed|verified).*reopen/i);
    await expect(form.locator('#matchPlanExisting')).toHaveValue(bound.id);
    await expect(form.locator('[name=matchName]')).toHaveValue('Keep this draft');
    await expect(form.locator('[type=submit]')).toBeDisabled();
    await form.evaluate(el=>el.requestSubmit()); assert.equal(f.writes.length,1);
  });
}

test('an interrupted Cup plan submission cannot be repeated blindly; a database refusal leaves a retryable draft',async t=>{
  const f=fixture(); f.write=()=>({error:f.writes.length===1 ? {code:'P0001',message:'The tee is no longer available.'} : {code:'',message:'Failed to fetch'}});
  const page=await open(t,f), form=page.locator('#matchPlanForm'), save=form.locator('[type=submit]');await bestBall(form);
  await form.locator('#matchCourse').selectOption(dunes);await expect(form.locator('#matchTee')).toHaveValue(sand);
  await save.click();await expect(form.locator('#matchPlanMessage')).toHaveText('The tee is no longer available.');await expect(save).toBeEnabled();
  await expect(form.locator('[name=matchName]')).toHaveValue('Morning Best Ball');await save.click();
  await expect(form.locator('#matchPlanMessage')).toContainText(/may have saved|not confirmed/i);
  await expect(save).toBeDisabled();await form.evaluate(el=>el.requestSubmit());assert.equal(f.writes.length,2);
});

test('a hole-winner nine still uses its native planner without binding a tee or reading hole geometry',async t=>{
  const f=fixture(), page=await open(t,f), form=page.locator('#matchPlanForm');await bestBall(form);
  await form.locator('[name=entryMode]').selectOption('hole_outcomes');await expect(form.locator('#matchTee')).toBeHidden();
  await form.locator('[type=submit]').click();await expect(form.locator('#matchPlanMessage')).toHaveText('Match plan saved.');
  assert.deepEqual(f.writes.map(w=>[w.name,w.args.p_tee_id,w.args.match_payload.course_id]),[['save_match_plan_with_entry_modes',undefined,null]]);
  assert.equal(f.reads.filter(r=>r.table==='tees').length,0);
});

test('a tournament-only organizer can explicitly set up an unplayed Singles card, but cannot save with the global-only older RPC',async t=>{
  const f=fixture(), old=savedSingles();f.profiles[0].role='player';f.memberships[0].role='admin';f.matches=[old];
  const page=await open(t,f,`?tool=matches&edition=${cup}`), form=page.locator('#matchPlanForm'), save=form.locator('[type=submit]');
  await form.locator('#matchPlanExisting').selectOption(old.id);await expect(save).toBeDisabled();
  await form.getByRole('button',{name:'Set up side scoring'}).click();await form.locator('#matchTee').selectOption(gold);
  await expect(save).toBeEnabled();await save.click();await expect(form.locator('#matchPlanMessage')).toHaveText('Match plan saved.');
  assert.deepEqual(f.writes.map(w=>[w.name,w.args.match_payload.enable_side_scoring]),[['save_cup_side_match_plan',true]]);
});

test('closed and scored historical nines never offer side setup, even when no individual rounds are present',async t=>{
  const f=fixture(), recorded=savedSingles(), closed=savedSingles({id:id(70),status:'final'});
  recorded.match_segments[0].status='final';f.matches=[recorded,closed];
  const page=await open(t,f), form=page.locator('#matchPlanForm'), pick=form.locator('#matchPlanExisting');
  for (const m of f.matches) {
    await pick.selectOption(m.id);await expect(form.locator('#matchSetupTee')).toBeHidden();await expect(form.locator('#matchTee')).toBeHidden();
    await expect(form.locator('[name=format]')).toBeDisabled();
  }
  assert.equal(f.writes.length,0);assert.equal(f.reads.filter(r=>r.table==='tees').length,0);
});

async function nativePlanningFixture(t, organizers) {
  const db=await createMixedEntryFixture();t.after(()=>db.db.close());
  await db.db.query("update public.tournaments set slug='hereford-cup-2027',edition_year=2027,starts_on='2027-03-18',ends_on='2027-03-21' where id=$1",[db.tournament]);
  for (const actor of organizers) await db.as(db.admin,"select public.set_tournament_member_role($1,$2,'admin')",[db.tournament,db[actor]]);
  return db;
}
async function nativeOrganizer(db, actor, courseIds=[db.tee.course_id]) {
  const read=(sql,args=[])=>db.as(actor,sql,args), f=fixture();f.actor=actor;
  f.tournaments=await read('select * from public.tournaments where id=$1',[db.tournament]);
  f.profiles=await read('select id,role,display_name from public.profiles where id=any($1::uuid[])',[db.players.map(p=>p.user_id)]);
  f.memberships=await read(`select m.*,to_jsonb(p) profiles,to_jsonb(t) tournaments from public.tournament_memberships m join public.profiles p on p.id=m.user_id join public.tournaments t on t.id=m.tournament_id where t.id=$1`,[db.tournament]);
  f.courses=await read(`select c.*, (select jsonb_agg(to_jsonb(t)||jsonb_build_object('holes',(select jsonb_agg(to_jsonb(h)) from public.holes h where h.tee_id=t.id))) from public.tees t where t.course_id=c.id) tees from public.courses c where c.id=any($1::uuid[])`,[courseIds]);
  f.read=async q=>q.table==='matches'?{data:await read(`select m.*,(select jsonb_agg(to_jsonb(s)||jsonb_build_object('match_segment_players',(select jsonb_agg(to_jsonb(p) order by p.playing_order) from public.match_segment_players p where p.segment_id=s.id),'match_hole_outcomes','[]'::jsonb)) from public.match_segments s where s.match_id=m.id) match_segments from public.matches m where tournament_id=$1`,[q.filters.tournament_id??db.tournament])}:undefined;
  f.write=async (name,a)=>{assert.equal(name,'save_cup_side_match_plan');try{return {data:(await read('select public.save_cup_side_match_plan($1,$2,$3) id',[JSON.stringify(a.match_payload),JSON.stringify(a.segment_payload),a.p_tee_id]))[0].id};}
    catch(e){return {error:{code:e.code,message:e.message}};}};
  return f;
}

test('the real organizer form opts an existing unplayed match into side scoring without changing its nine or starting any round',async t=>{
  const db=await nativePlanningFixture(t,['blue']), f=await nativeOrganizer(db,db.blue), read=(sql,args)=>db.as(db.blue,sql,args);
  const payload={tournament_id:db.tournament,name:'Unplayed group',session:'Morning',course_id:db.tee.course_id,starts_at:'2027-03-20T12:15:00Z'};
  const nine={segment_number:1,start_hole:1,end_hole:9,format:'fourball',scoring_mode:'net',entry_mode:'individual_scores',point_value:1,handicap_allowance:90,players:db.players};
  const [{id:old}]=await db.as(db.admin,'select public.save_match_plan_with_entry_modes($1,$2) id',[JSON.stringify(payload),JSON.stringify([nine])]);
  const [original]=await read('select id from public.match_segments where match_id=$1',[old]);
  const page=await open(t,f,`?tool=matches&edition=${db.tournament}`),form=page.locator('#matchPlanForm');
  await form.locator('#matchPlanExisting').selectOption(old);await form.locator('#matchSetupTee').click();await form.locator('#matchTee').selectOption(db.alternate.id);
  assert.equal(f.writes.length,0);await form.locator('[type=submit]').click();
  await expect.poll(async()=>(await form.locator('#matchPlanMessage').textContent())==='Match plan saved.',{message:'Organizer saved and reopened the same match'}).toBe(true);
  assert.equal(await form.locator('#matchPlanExisting').inputValue(),old);assert.equal(await form.locator('#matchTee').inputValue(),db.alternate.id);
  assert.deepEqual(await read(`select m.cup_tee_id,s.id,s.match_stroke_cap,(select count(*)::int from public.rounds r where r.match_id=m.id) rounds from public.matches m join public.match_segments s on s.match_id=m.id where m.id=$1`,[old]),[{cup_tee_id:db.alternate.id,id:original.id,match_stroke_cap:1,rounds:0}]);
});

test('two organizers: a stale name-only save preserves the current tee, course and lineup and reopens that plan', async t => {
  const db = await nativePlanningFixture(t,['blue','white']);
  const [away] = (await db.db.query(`select t.id,t.course_id from public.tees t join public.courses c on c.id=t.course_id
    where c.name='Pinehurst No. 2' and t.name='White' and t.rating_category='M'`)).rows;
  const payload = {tournament_id:db.tournament, course_id:db.tee.course_id, name:'Morning match', session:'Morning', starts_at:'2027-03-20T12:15:00Z'};
  const nine = {segment_number:1,start_hole:1,end_hole:9,format:'singles',scoring_mode:'net',entry_mode:'individual_scores',point_value:1,handicap_allowance:100,players:db.players.slice(0,2)};
  const [{id}] = await db.as(db.blue,'select public.save_cup_side_match_plan($1,$2,$3) id',[JSON.stringify(payload),JSON.stringify([nine]),db.tee.id]);
  const forms = [];
  for (const actor of [db.blue,db.white]) {
    const f = await nativeOrganizer(db, actor, [db.tee.course_id,away.course_id]);
    const page = await open(t,f,`?tool=matches&edition=${db.tournament}`), form = page.locator('#matchPlanForm');
    await form.locator('#matchPlanExisting').selectOption(id);
    await expect(form.locator('#matchTee')).toHaveValue(db.tee.id);
    forms.push(form);
  }
  const [planner,renamer] = forms;
  const read = async () => (await db.as(db.bluePartner, `select m.id,m.name,m.status,m.session,m.course_id,m.cup_tee_id,to_jsonb(s) as nine,
    (select jsonb_agg(a order by a.playing_order) from public.match_segment_players a where a.segment_id=s.id) as lineup,
    (select jsonb_agg(a order by a.user_id) from public.match_players a where a.match_id=m.id) as players
    from public.matches m join public.match_segments s on s.match_id=m.id where m.id=$1`,[id]))[0];
  const save = async form => {
    await form.locator('[type=submit]').click();
    await expect(form.locator('#matchPlanMessage')).toHaveText('Match plan saved.');
  };
  // First a tee-only change; then a different course; finally different assignments on the SAME tee.
  for (const [label,tee,player] of [['New tee',db.alternate,db.blue],['New course',away,db.blue],['New opponent',away,db.bluePartner]]) {
    const prior = await read();
    await expect(renamer.locator('#matchTee')).toHaveValue(prior.cup_tee_id);
    await renamer.locator('[name=matchName]').fill(label);
    if (tee.course_id!==prior.course_id) await planner.locator('#matchCourse').selectOption(tee.course_id);
    if (tee.id!==prior.cup_tee_id) await planner.locator('#matchTee').selectOption(tee.id);
    else await planner.locator('[data-player-select]').first().selectOption(player);
    await save(planner);
    const current = await read();
    assert.deepEqual([current.course_id,current.cup_tee_id,current.lineup.map(p=>p.user_id)], [tee.course_id,tee.id,[player,db.white]]);
    await save(renamer);
    assert.deepEqual(await read(), {...current,name:label}, 'renaming must not replay even one stale structural field');
    await expect(renamer.locator('#matchPlanExisting')).toHaveValue(id);
    await expect(renamer.locator('#matchCourse')).toHaveValue(tee.course_id);
    await expect(renamer.locator('#matchTee')).toHaveValue(tee.id);
    await expect(renamer.locator('[name=matchName]')).toHaveValue(label);
    assert.deepEqual(await values(renamer.locator('[data-player-select]')), [player,db.white,'','']);
  }
  const repeated = await read(); await save(renamer); assert.deepEqual(await read(),repeated);
  // The target can also stop being eligible while the organizer has unsaved text.
  await renamer.locator('[name=matchName]').fill('Keep my draft');
  await db.db.query("update public.matches set status='cancelled' where id=$1",[id]);
  const closed = await read(); assert.equal(closed.status,'cancelled');
  await renamer.locator('[type=submit]').click();
  await expect(renamer.locator('#matchPlanMessage')).toContainText(/reopen the match plan/i);
  await expect(renamer.locator('#matchPlanExisting')).toHaveValue(id);
  await expect(renamer.locator('[name=matchName]')).toHaveValue('Keep my draft');
  assert.deepEqual(await read(),closed);
});
