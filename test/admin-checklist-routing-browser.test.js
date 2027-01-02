import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';
import { reviewFridaySheet, publishReviewedFriday } from '../e2e/helpers/friday-handoff.mjs';
import { fillOutcomePlaces } from '../e2e/helpers/rules2027-journey.mjs';

// Exercise the real Admin page, account loader, chooser, native editors and event handlers.
// Only the SDK transport is replaced. No request can leave this isolated browser context.
const root = new URL('../', import.meta.url);
const id = n => `90000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [A,B,actor,member,blue,white,other,pair1,pair2] = Array.from({length:9},(_,i)=>id(i+1));
const url = (tool, edition=A, rest={}) => `${origin}/admin.html?${new URLSearchParams({tool,...(edition && {edition}),...rest})}`;
const sdk = `export function createClient() { return { auth:{getSession:()=>window.readSession()}, rpc:window.readRpc,
  from(table){const q={table,filters:{}};return {select(s){q.select=s;return this;},eq(k,v){q.filters[k]=v;return this;},
  order(){return this;},limit(){return this;},range(){return this;},single(){return window.readRows(q,true);},
  maybeSingle(){return window.readRows(q,true);},then(ok,fail){return window.readRows(q,false).then(ok,fail);}};} }; }`;
let chrome, server, origin;
before(async()=>{
  // Chrome can fetch the first document of a Ctrl+click before automation attaches to the tab.
  const html=(await readFile(new URL('admin.html',root),'utf8')).replace('</head>','<script type="importmap">{"imports":{"https://esm.sh/@supabase/supabase-js@2":"/sdk.js"}}</script></head>');
  server=createServer((req,res)=>{if(new URL(req.url,'http://localhost').pathname==='/admin.html'){res.writeHead(200,{'Content-Type':'text/html'});res.end(html);}else{res.writeHead(404);res.end();}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));origin=`http://127.0.0.1:${server.address().port}`;
  chrome=await chromium.launch({channel:'chrome'});
});
after(async()=>{await chrome?.close();server?.close();});

function fixture() {
  const tournaments=[{id:B,name:'Other edition',edition_year:2098,status:'live'}, {id:A,name:'Friday Cup',edition_year:2027,status:'open'}];
  const profiles=[{id:actor,role:'admin',display_name:'Organizer',handicap_index:4}, {id:member,role:'player',display_name:'Player',handicap_needs_entry:true}];
  const membership=(e,p,role)=>({tournament_id:e,user_id:p,role,status:'active',team:'cardinal',tournaments:tournaments.find(t=>t.id===e),profiles:profiles.find(row=>row.id===p)});
  const match=(i,e,name)=>({id:i,tournament_id:e,name,status:'live',format:'foursomes',rounds:[],texas_scramble_squads:null,match_segments:[{id:id(80+[blue,white,other].indexOf(i)),match_id:i,segment_number:1,format:'foursomes',start_hole:1,end_hole:9,point_value:1,match_segment_players:[],match_hole_outcomes:[]}]});
  const pair=(i,name)=>({id:i,name,tournament_id:A,read_only:false,roster:[],holes:[],nines:[1,2].map(nine=>({nine,settled:false,played:0,result_label:'All square'}))});
  return {actor,allowed:new Set([A,B]),tables:{profiles,tournaments,tournament_memberships:[membership(A,actor,'admin'),membership(A,member,'player')],
    matches:[match(blue,A,'Blue · 08:00'),match(white,A,'White · 08:10'),match(other,B,'Other · 08:00')]},
    pairs:[pair(pair1,'Early pair'),pair(pair2,'Late pair')],contests:['long_drive','cradle'].map((kind,i)=>({kind,id:id(50+i),tournament_id:A,state:'running',revision:1,entries:[],podium:[]})),
    items:[{kind:'scorecard',match:blue,name:'Blue · 08:00'},{kind:'scorecard',match:white,name:'White · 08:10'},
      {kind:'handicap',member,name:'Player'},{kind:'pair',pair:pair2,nine:2,name:'Late pair',started:true,played:1},{kind:'skills',contest:'cradle'}]};
}
async function visit(t,f,href) {
  const context=await chrome.newContext({serviceWorkers:'block'});t.after(()=>context.close());
  const errors=[],writes=[],calls=[];
  context.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
  t.after(()=>{assert.deepEqual(errors,[]);assert.deepEqual(writes,[],'navigation does not submit a form or issue a write RPC');});
  await context.exposeFunction('readSession',()=>({data:{session:{user:{id:f.actor}}}}));
  await context.exposeFunction('readRows',async(q,one)=>{
    calls.push(q);
    const special=await f.rows?.(q);if(special!==undefined)return {data:one?(special[0]??null):special};
    const rows=(f.tables[q.table] || []).filter(row=>Object.entries(q.filters).every(([k,v])=>row[k]===v));
    return {data:one?(rows[0]??null):rows};
  });
  await context.exposeFunction('readRpc',async(name,args)=>{
    calls.push({name,args});
    if(name==='get_notification_preferences'){
      assert.deepEqual(Object.keys(args),['target_tournament_id']);
      return {data:{reminders_enabled:true,schedule_updates_enabled:true,new_member_admin_enabled:true,draft_pick_email_enabled:true}};
    }
    if(name==='publish_friday_tee_sheet' && f.publishFridayOnce){const publish=f.publishFridayOnce;delete f.publishFridayOnce;return {data:await publish(args)};}
    if(name==='start_skills_contest' && f.startSkillsOnce){const start=f.startSkillsOnce;delete f.startSkillsOnce;return {data:await start(args)};}
    if(name==='record_skills_outcome' && f.recordSkillsOnce){
      const record=f.recordSkillsOnce;delete f.recordSkillsOnce;
      try{return {data:await record(args)};}catch(e){if(e.code!=='P0001') throw e;return {data:null,error:{code:e.code,message:e.message}};}
    }
    if(name==='reopen_skills_contest' && f.reopenSkillsOnce){const reopen=f.reopenSkillsOnce;delete f.reopenSkillsOnce;return {data:await reopen(args)};}
    if(!['is_tournament_admin','get_organizer_attention','get_pair_scramble_cards','get_skills_contests','get_competition_totals'].includes(name)
      && !(f.fridayReads && ['get_friday_tee_sheet','get_captain_draft'].includes(name))) {
      writes.push(name);return {error:{message:'Unexpected write or RPC'}};
    }
    const special=await f.rpc?.(name,args);if(special!==undefined)return special;
    const e=args.target_tournament_id;
    if(name==='is_tournament_admin')return {data:f.allowed.has(e)};
    if(name==='get_organizer_attention')return {data:{tournament_id:e,state:'open',page:1,page_size:25,total:f.items.length,items:f.items}};
    if(name==='get_pair_scramble_cards')return {data:f.pairs.filter(p=>p.tournament_id===args.p_tournament_id)};
    if(name==='get_skills_contests')return {data:{tournament_id:e,editable:f.allowed.has(e),contests:f.contests.filter(c=>c.tournament_id===e)}};
    return {data:{event_count:0,pending_count:0,blue:0,white:0}};
  });
  await context.route('**/*',async r=>{
    const u=new URL(r.request().url());if(u.origin!==origin)return r.abort();
    if(u.pathname==='/sdk.js')return r.fulfill({contentType:'text/javascript',body:sdk});
    if(u.pathname==='/src/config.js')return r.fulfill({contentType:'text/javascript',body:`export const hasSupabaseConfig=()=>true,SUPABASE_URL=location.origin,SUPABASE_PUBLISHABLE_KEY='test';`});
    if(!/^\/(admin\.html|[\w-]+\.css|src\/[\w-]+\.js|assets\/icon\.svg)$/.test(u.pathname))return r.abort();
    let body=await readFile(new URL(u.pathname.slice(1),root),'utf8');
    if(u.pathname==='/admin.html')body=body.replace('</head>','<script type="importmap">{"imports":{"https://esm.sh/@supabase/supabase-js@2":"/sdk.js"}}</script></head>');
    return r.fulfill({contentType:({js:'text/javascript',html:'text/html',css:'text/css',svg:'image/svg+xml'})[u.pathname.split('.').at(-1)],body});
  });
  const page=await context.newPage();page.setDefaultTimeout(4000);await page.goto(href);
  return {page,calls};
}
const tool=(p,key)=>p.selectOption('#adminTool',key);
const checklist=(p,kind)=>p.locator(`[data-attention-kind=${kind}] a`).first();
const blocked=async (p,label)=>{await expect(p.locator('#adminStatus'),label).toContainText(/not available|could not be verified|unavailable/i,{timeout:1600});await expect(p.locator('#adminContent'),label).toBeHidden();};

test('keyboard checklist navigation and Back retain the original Saturday planner and its selections',async t=>{
  const {page}=await visit(t,fixture(),url('scramble',null));
  await page.selectOption('#texasScrambleTournament',A);
  const name=page.locator('#texasScrambleForm [name=name]'), player=page.locator('[data-scramble-player]').first();
  await name.fill('Unsaved Saturday lineup');await player.selectOption(member);const node=await name.elementHandle();
  await tool(page,'attention');const link=checklist(page,'scorecard');await expect(link).toHaveAttribute('href',url('scorecards',A,{match:blue}).slice(origin.length+1));
  await link.focus();await link.press('Enter');await expect(page.locator('#resultMatch')).toHaveValue(blue);
  await expect(page.locator('#resultMatch')).toBeFocused();
  await tool(page,'scramble');await expect(name).toHaveValue('Unsaved Saturday lineup');await expect(player).toHaveValue(member);
  assert.ok(await node.evaluate(n=>n===document.querySelector('#texasScrambleForm [name=name]')));
  await page.goBack();await expect(page.locator('#resultMatch')).toHaveValue(blue);await page.goBack();await expect(link).toBeFocused({timeout:1500});
  const popup=page.context().waitForEvent('page');await link.click({modifiers:['ControlOrMeta']});const tab=await popup;
  await expect(tab).toHaveURL(url('scorecards',A,{match:blue}));await tab.close();await expect(link).toBeVisible();
});

test('a direct Blue bookmark, manual White selection and Finish keep history and the submitting controls in agreement',async t=>{
  const {page}=await visit(t,fixture(),url('scorecards',A,{match:blue}));const picker=page.locator('#resultMatch');
  await expect(picker).toHaveValue(blue);await picker.selectOption(white);
  assert.equal(new URL(page.url()).searchParams.get('match'),white,'the White editor must display the White bookmark');
  await tool(page,'completion');await expect(page).not.toHaveURL(/match=/);
  await expect(page.locator('#completionTournament')).toHaveValue(A);await expect(page.locator('#completionConfirmation')).toHaveAttribute('placeholder',/2027/);
  await page.goBack();await expect(picker).toHaveValue(white);await page.goForward();await expect(page.locator('#completionTournament')).toHaveValue(A);
});

test('a direct Finish link uses the named edition, not the first tournament in the organizer list',async t=>{
  const {page}=await visit(t,fixture(),url('completion',A));await expect(page.locator('#completionTournament')).toHaveValue(A,{timeout:1500});
  await expect(page.locator('#adminEditionScope')).toHaveText('Friday Cup · 2027');
});

test('reopening the same exact manual result or member keeps the unsaved value, without submitting',async t=>{
  const {page}=await visit(t,fixture(),url('scorecards',A,{match:blue}));await expect(page.locator('#resultMatch')).toHaveValue(blue);
  const diff=page.locator('#resultFinalizationForm [name=differential]');await diff.fill('3');
  await tool(page,'attention');await checklist(page,'scorecard').click();await expect(diff).toHaveValue('3',{timeout:1500});
  await tool(page,'attention');await checklist(page,'handicap').click();const input=page.locator(`[data-member-id="${member}"] input[type=number]`);
  await expect(input).toBeFocused();await input.fill('7.2');await tool(page,'attention');await checklist(page,'handicap').click();await expect(input).toHaveValue('7.2');
});

test('the production account loader opens only the edition this player organizes even when the live playing edition outranks it',async t=>{
  const db=await createMixedEntryFixture();t.after(()=>db.db.close());const own=db.tournament, user=db.blue;
  await db.db.query("update public.tournaments set edition_year=2027,status='open' where id=$1",[own]);
  await db.as(db.admin,"select public.set_tournament_member_role($1,$2,'admin')",[own,user]);
  await db.db.query("insert into public.tournaments(id,name,slug,edition_year,status,created_by) values ($1,'Live playing edition','routing-other',2027,'live',$2)",[B,db.admin]);
  await db.db.query("insert into public.tournament_memberships(tournament_id,user_id,role,status) values($1,$2,'player','active') on conflict(tournament_id,user_id) do update set role='player',status='active'",[B,user]);
  const f=fixture();f.actor=user;f.tables={};
  f.rows=async({table,filters})=>{
    if(table==='profiles')return db.as(user,'select * from public.profiles where id=$1',[filters.id]);
    if(table==='tournament_memberships')return db.as(user,`select m.*,to_jsonb(t) tournaments,to_jsonb(p) profiles from public.tournament_memberships m join public.tournaments t on t.id=m.tournament_id join public.profiles p on p.id=m.user_id where ($1::uuid is null or m.user_id=$1) and ($2::uuid is null or m.tournament_id=$2) and ($3::text is null or m.status=$3)`,[filters.user_id??null,filters.tournament_id??null,filters.status??null]);
    if(table==='tournaments')return db.as(user,'select * from public.tournaments where ($1::uuid is null or id=$1) order by edition_year desc',[filters.id??null]);
    return [];
  };
  f.rpc=async(name,args)=>{if(name==='is_tournament_admin'||name==='get_organizer_attention'){
    const sql=name==='is_tournament_admin'?'select public.is_tournament_admin($1) data':'select public.get_organizer_attention($1,1) data';
    try{return (await db.as(user,sql,[args.target_tournament_id]))[0];}catch(e){return {error:{message:e.message}};}
  }};
  const {page,calls}=await visit(t,f,url('attention',own));await expect(page.locator('[data-attention-list]')).toBeVisible({timeout:2000});
  assert.ok(calls.some(c=>c.name==='is_tournament_admin'&&c.args.target_tournament_id===own));
  await tool(page,'completion');await expect(page.locator('#completionTournament')).toHaveValue(own);
  await tool(page,'courses');await expect(page.locator('#adminStatus')).toContainText(/global administrator/i,{timeout:1500});await expect(page.locator('#courseForm')).toBeHidden();
  const denied=await visit(t,f,url('attention',B));await blocked(denied.page);assert.ok(!denied.calls.some(c=>c.name==='get_organizer_attention'));
});

test('the exact pair and nine survive traversal, including manual choices and an already mounted planner',async t=>{
  const f=fixture();f.pairs[1].holes=[{hole:10,stroke_index:1,blue_score:{id:id(70),match_id:pair2,revision:1,side:'cardinal',hole:10,gross:5}}];
  const {page}=await visit(t,f,url('pairs',A,{pair:pair1,nine:'1'}));
  const host=page.locator('[data-competition-slot=pairs]'), picked=host.locator('[name=match]');
  const active=n=>host.locator(`[data-pair-action=nine-${n}][aria-pressed=true]`);
  await expect(active(1)).toBeVisible();await picked.selectOption(pair2);await host.locator('[data-pair-action=nine-2]').click();
  await expect(page).toHaveURL(url('pairs',A,{pair:pair2,nine:'2'}));
  await host.getByRole('button',{name:'Edit Blue hole 10'}).click();const reason=host.locator('[data-pair-edit] [name=reason]');await reason.fill('Unsaved score correction');
  await tool(page,'attention');assert.ok(!new URL(page.url()).searchParams.has('pair'));assert.ok(!new URL(page.url()).searchParams.has('nine'));
  await checklist(page,'pair').click();await expect(active(2)).toBeFocused();await expect(picked).toHaveValue(pair2);
  await expect(reason).toHaveValue('Unsaved score correction');await host.locator('[data-pair-action=cancel-correction]').click();
  await page.goBack();await expect(checklist(page,'pair')).toBeFocused();await page.goForward();await expect(active(2)).toBeFocused();
  await page.goBack();await page.goBack();await expect(active(2)).toBeVisible();await page.goBack();await page.goBack();
  await expect(page).toHaveURL(url('pairs',A,{pair:pair1,nine:'1'}));await expect(picked).toHaveValue(pair1);await expect(active(1)).toBeVisible();
});

test('a contest bookmark follows the selected contest and returning to the same podium keeps the actual note',async t=>{
  const f=fixture(), {page}=await visit(t,f,url('skills',A,{contest:'long_drive'}));
  const picker=page.locator('[name=contest_kind]'), podium=page.locator('[data-skills=podium]'), note=podium.locator('[name=decision_note]');
  await expect(picker).toHaveValue('long_drive');await picker.selectOption('cradle');
  await expect(page).toHaveURL(url('skills',A,{contest:'cradle'}));await podium.locator('..').locator('summary').click();await note.fill('Keep this podium note');
  await tool(page,'attention');await checklist(page,'skills').click();await expect(note).toHaveValue('Keep this podium note');
  page.once('dialog',d=>d.dismiss());await picker.selectOption('long_drive');await expect(picker).toHaveValue('cradle',{timeout:1500});await expect(note).toHaveValue('Keep this podium note');
  await page.goBack();await expect(checklist(page,'skills')).toBeFocused();await page.goBack();await expect(note).toHaveValue('Keep this podium note');
  // Going farther Back requests a different, real contest; decline rather than losing the first draft.
  const prompt=page.waitForEvent('dialog').then(async d=>{const message=d.message();await d.dismiss();return message;});
  await page.goBack();assert.match(await prompt,/unsaved/i);await expect(page.locator('#adminContent')).toBeHidden();
  await page.goForward();await expect(picker).toHaveValue('cradle');await expect(note).toHaveValue('Keep this podium note');
});

test('after starting the Cradle, Needs attention opens its already-mounted podium without losing either unsaved form',async t=>{
  const db=await createMixedEntryFixture();t.after(()=>db.db.close());
  const {tournament,admin}=db, read=(sql,args)=>db.as(admin,sql,args);
  const rpc=async(name,...args)=>(await read(`select public.${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) result`,args))[0].result;
  const f=fixture();f.actor=admin;f.tables={
    profiles:await read('select * from public.profiles where id=$1',[admin]),
    tournaments:await read('select * from public.tournaments where id=$1',[tournament]),
    tournament_memberships:await read('select m.*,to_jsonb(p) profiles,to_jsonb(e) tournaments from public.tournament_memberships m join public.profiles p on p.id=m.user_id join public.tournaments e on e.id=m.tournament_id where e.id=$1',[tournament])};
  f.rpc=(name,args)=>rpc(name,args.target_tournament_id,...(name==='get_organizer_attention'?[args.page_number]:[])).then(data=>({data}));
  f.startSkillsOnce=args=>{assert.deepEqual(args,{target_tournament_id:tournament,contest_kind:'cradle'});return rpc('start_skills_contest',tournament,'cradle');};
  const {page,calls}=await visit(t,f,url('skills',tournament)), host=page.locator('[data-competition-slot=skills]');
  const picker=host.locator('[name=contest_kind]'), podium=host.locator('form[data-skills=podium]'), entry=host.locator('form[data-skills=entry]');
  await picker.selectOption('cradle');await host.getByRole('button',{name:'Start The Cradle',exact:true}).click();
  await expect(host.locator('[role=status]')).toHaveText('Contest started.');
  const before=await rpc('get_skills_contests',tournament);assert.equal(before.contests.length,1);assert.equal(before.contests[0].state,'running');
  const decision=podium.locator('[name=decision_note]'), draft=entry.locator('[name=result_note]');
  await podium.locator('..').locator('summary').click();await decision.fill('Unsubmitted podium note');const original=await decision.elementHandle();
  await entry.locator('..').locator('summary').click();await draft.fill('Unsubmitted qualifying note');await expect(podium).toBeHidden();
  const mark=calls.length;await tool(page,'attention');await checklist(page,'skills').click();
  await expect(page).toHaveURL(url('skills',tournament,{contest:'cradle'}));await expect(picker).toHaveValue('cradle');
  await expect(podium).toBeVisible({timeout:2000});await expect(decision).toHaveValue('Unsubmitted podium note');
  assert.ok(await original.evaluate(n=>n===document.querySelector('[data-skills=podium] [name=decision_note]')));
  await entry.locator('..').locator('summary').click();await expect(draft).toHaveValue('Unsubmitted qualifying note');
  assert.deepEqual(await rpc('get_skills_contests',tournament),before);assert.equal(calls.filter(c=>c.name==='start_skills_contest').length,1);
  assert.ok(calls.slice(mark).filter(c=>c.name).every(c=>/^(get_|is_)/.test(c.name)));
});

// Actual Admin menu -> named golfer -> a single transaction in PostgreSQL; no score-entry shortcuts in this adapter.
async function outcomeDesk(t) {
  const db=await createMixedEntryFixture();t.after(()=>db.db.close());const trip=db.tournament, organizer=db.bluePartner;
  await db.db.query("update public.tournaments set slug='hereford-cup-2027',edition_year=2027 where id=$1",[trip]);
  await db.as(db.admin,"select public.set_tournament_member_role($1,$2,'admin')",[trip,organizer]);
  for(const [id,name] of [[db.blue,'River North'],[db.white,'Rowan West'],[db.bluePartner,'Lee East'],[db.whitePartner,'Sky South']])
    await db.db.query('update public.profiles set display_name=$2 where id=$1',[id,name]);
  const f=fixture();f.actor=organizer;
  const read=(sql,args)=>db.as(organizer,sql,args);
  f.tables={profiles:await read('select * from public.profiles where id=$1',[organizer]),tournaments:await read('select * from public.tournaments where id=$1',[trip]),
    tournament_memberships:await read('select m.*,to_jsonb(p) profiles,to_jsonb(e) tournaments from public.tournament_memberships m join public.profiles p on p.id=m.user_id join public.tournaments e on e.id=m.tournament_id where e.id=$1',[trip])};
  const rpcRead={is_tournament_admin:'select public.is_tournament_admin($1) value',get_skills_contests:'select public.get_skills_contests($1) value',
    get_competition_totals:'select public.get_competition_totals($1) value',get_organizer_attention:'select public.get_organizer_attention($1,$2) value'};
  f.rpc=async(name,args)=>({data:(await read(rpcRead[name],name==='get_organizer_attention'?[args.target_tournament_id,args.page_number]:[args.target_tournament_id]))[0].value});
  function allowSave(kind,winner,points,eventId=null,revision=null){
    const players=[winner].flat(), amounts=[points].flat();
    f.recordSkillsOnce=async args=>{
      assert.deepEqual(args,{target_tournament_id:trip,contest_kind:kind,target_event_id:eventId,expected_revision:revision,podium_players:players,place_points:amounts});
      return (await read('select public.record_skills_outcome(target_tournament_id=>$1,contest_kind=>$2,target_event_id=>$3,expected_revision=>$4,podium_players=>$5,place_points=>$6) value',
        [trip,kind,eventId,revision,players,amounts]))[0].value;
    };
  }
  const memberSheet=async()=>(await db.as(db.white,'select public.get_skills_contests($1) v',[trip]))[0].v;
  const memberPoints=async()=>(await db.as(db.blue,'select public.get_competition_totals($1) v',[trip]))[0].v;
  return {db,f,trip,read,allowSave,memberSheet,memberPoints};
}

test('the Skills contests menu posts a named winner and custom points with no pre-existing event or golfer scorecard',async t=>{
  const {db,f,trip,memberSheet,memberPoints,allowSave}=await outcomeDesk(t);
  const {page,calls}=await visit(t,f,url('home',trip));await page.setViewportSize({width:390,height:844});
  await page.getByRole('link',{name:'Tournament tools',exact:true}).click();await page.getByRole('link',{name:'Skills contests',exact:true}).click();
  const host=page.locator('[data-competition-slot=skills]'),kind=host.locator('[name=contest_kind]'),form=host.locator('form[data-skills=outcome]');
  await kind.selectOption('long_drive');await expect(form,'Winner and points should be available without a Start button').toBeVisible({timeout:2000});
  await expect(form.locator('[name=place_1]')).toHaveValue('');
  assert.equal(await host.locator('[name=drive_attempts]:visible,[name=stage]:visible,[name=decision_note]:visible,input[type=datetime-local]:visible').count(),0);
  await form.locator('[name=place_1]').selectOption(db.white);await form.locator('[name=points_1]').fill('2.5');
  assert.deepEqual((await memberSheet()).contests,[]);allowSave('long_drive',db.white,2.5);
  await form.getByRole('button',{name:'Save result',exact:true}).click();await expect(host.locator('[data-skills=official]')).toContainText('Rowan West');
  const first=(await memberSheet()).contests;assert.equal(first.length,1);assert.deepEqual([first[0].kind,first[0].entries,first[0].podium.map(p=>[p.player_id,p.display_name,p.side,p.points])],['long_drive',[],[[db.white,'Rowan West','silver',2.5]]]);
  assert.deepEqual(await memberPoints(),{blue:0,white:2.5,event_count:1,pending_count:0});
  // Open the saved event, then explicitly choose the still-unplayed one. A new event has no record bookmark yet.
  await page.goto(url('skills',trip,{contest:'long_drive'}));await expect(host.locator('[data-skills=official]')).toContainText('Rowan West');
  await kind.selectOption('cradle');await expect(form).toBeVisible();await expect(page).not.toHaveURL(/contest=/);
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await expect(page.locator('#adminContent')).toBeVisible();
  await form.locator('[name=place_1]').selectOption(db.blue);await form.locator('[name=points_1]').fill('1.5');allowSave('cradle',db.blue,1.5);
  await form.getByRole('button',{name:'Save result',exact:true}).click();await expect(host.locator('[data-skills=official]')).toContainText('River North');
  assert.deepEqual(await memberPoints(),{blue:1.5,white:2.5,event_count:2,pending_count:0});
  assert.deepEqual((await memberSheet()).contests.map(c=>[c.kind,c.entries.length,c.podium.map(p=>[p.player_id,p.points])]),[['long_drive',0,[[db.white,2.5]]],['cradle',0,[[db.blue,1.5]]]]);
  assert.deepEqual((await db.db.query('select (select count(*)::int from public.matches) matches,(select count(*)::int from public.rounds) rounds,(select count(*)::int from public.tournament_events) itinerary,(select count(*)::int from public.skills_entries) entries')).rows,[{matches:0,rounds:0,itinerary:0,entries:0}]);
  assert.deepEqual(calls.map(c=>c.name).filter(n=>n&&!/^(get_|is_)/.test(n)),['record_skills_outcome','record_skills_outcome']);
});

test('the organizer can correct an actual three-place Cradle result to two awards without re-entering any scores',async t=>{
  const {db,f,trip,read,allowSave,memberSheet,memberPoints}=await outcomeDesk(t);
  const {page,calls}=await visit(t,f,url('skills',trip));const host=page.locator('[data-competition-slot=skills]');
  await host.locator('[name=contest_kind]').selectOption('cradle');const form=host.locator('form[data-skills=outcome]');
  const places=[{id:db.white,name:'Rowan West',points:2},{id:db.blue,name:'River North',points:1.5},{id:db.whitePartner,name:'Sky South',points:1}];
  const save=(rows,e)=>{allowSave('cradle',rows.map(p=>p.id),rows.map(p=>p.points),e?.id,e?.revision);return form.getByRole('button',{name:'Save result',exact:true}).click();};
  await fillOutcomePlaces(form,places,true);assert.deepEqual((await memberSheet()).contests,[]);await save(places);
  const official=host.locator('[data-skills=official]');await expect(official).toContainText('Sky South');
  const [first]=(await memberSheet()).contests;
  assert.deepEqual(first.podium.map(p=>[p.player_id,p.display_name,p.points]),places.map(p=>[p.id,p.name,p.points]));
  const re=host.locator('form[data-skills=reopen]');await re.locator('..').locator(':scope > summary').click();
  const reason='Verified the two awarded places.';await re.locator('[name=change_reason]').fill(reason);
  f.reopenSkillsOnce=async a=>{
    assert.deepEqual(a,{target_tournament_id:trip,target_event_id:first.id,expected_revision:first.revision,change_reason:reason});
    return (await read('select public.reopen_skills_contest($1,$2,$3,$4) value',[trip,first.id,first.revision,reason]))[0].value;
  };
  await re.getByRole('button',{name:'Reopen for correction',exact:true}).click();await expect(form).toBeVisible();
  const [running]=(await memberSheet()).contests;assert.deepEqual([running.id,running.state,running.podium],[first.id,'running',[]]);
  const revised=[{...places[2],points:2.5},{...places[1],points:1}];await fillOutcomePlaces(form,revised,false);
  assert.deepEqual(await memberPoints(),{blue:0,white:0,event_count:1,pending_count:1});await save(revised,running);
  await expect(official).toContainText('Sky South');const [final]=(await memberSheet()).contests;
  assert.deepEqual(final.podium.map(p=>[p.source_id,p.player_id,p.points]),revised.map((p,i)=>[first.podium[i].source_id,p.id,p.points]));
  assert.deepEqual([final.entries,await memberPoints()],[[],{blue:1,white:2.5,event_count:1,pending_count:0}]);
  assert.deepEqual(calls.map(c=>c.name).filter(n=>n&&!/^(get_|is_)/.test(n)),['record_skills_outcome','reopen_skills_contest','record_skills_outcome']);
});

test('a checklist link to a previously running Cradle preserves a drafted winner, not a qualifying form',async t=>{
  const {db,f,trip,read,memberSheet,allowSave}=await outcomeDesk(t);
  const [event]=await read("select public.start_skills_contest($1,'cradle') id",[trip]); // a contest saved by the old UI
  const {page}=await visit(t,f,url('skills',trip));const host=page.locator('[data-competition-slot=skills]'),form=host.locator('form[data-skills=outcome]');
  await host.locator('[name=contest_kind]').selectOption('cradle');await expect(form).toBeVisible({timeout:2000});
  await form.locator('[name=place_1]').selectOption(db.white);await form.locator('[name=points_1]').fill('3');const node=await form.elementHandle();
  await tool(page,'attention');await checklist(page,'skills').click();await expect(form).toBeVisible();await expect(form.locator('[name=points_1]')).toHaveValue('3');
  assert.ok(await node.evaluate(n=>n===document.querySelector('form[data-skills=outcome]')));assert.deepEqual((await memberSheet()).contests[0].podium,[]);
  allowSave('cradle',db.white,3,event.id,1);await form.getByRole('button',{name:'Save result',exact:true}).click();await expect(host.locator('[data-skills=official]')).toContainText('Rowan West');
  const c=(await memberSheet()).contests[0];assert.deepEqual([c.id,c.entries.length,c.podium[0].player_id,c.podium[0].points],[event.id,0,db.white,3]);
});

test('an exact Cradle bookmark recovers a committed four-point award after readback fails, without replaying Save',async t=>{
  const {db,f,trip,read,allowSave,memberSheet,memberPoints}=await outcomeDesk(t);
  await read("select public.start_skills_contest($1,'cradle')",[trip]);
  const href=url('skills',trip,{contest:'cradle'}), {page,calls}=await visit(t,f,href);
  const host=page.locator('[data-competition-slot=skills]'), form=host.locator('form[data-skills=outcome]');
  const refresh=host.getByRole('button',{name:'Refresh results'}), status=host.getByRole('status');
  await expect(form).toBeVisible(); const documentHandle=await page.evaluateHandle(()=>document);
  const staleSheet=await f.rpc('get_skills_contests',{target_tournament_id:trip}), [before]=staleSheet.data.contests;
  await form.locator('[name=place_1]').selectOption(db.white); await form.locator('[name=points_1]').fill('4');
  allowSave('cradle',db.white,4,before.id,before.revision);
  const readRpc=f.rpc; let interrupt=true, replayOld=false;
  f.rpc=(name,args)=>{
    if(name==='get_skills_contests' && interrupt){interrupt=false;return {status:503,error:{code:'08006',message:'Connection lost during readback'}};}
    if(name==='get_skills_contests' && replayOld){replayOld=false;return staleSheet;}
    return readRpc(name,args);
  };
  await form.getByRole('button',{name:'Save result'}).click();
  await expect(status).toHaveText(/not verified.*refresh results/i); await expect(status).toBeVisible({timeout:1500});
  await expect(refresh).toBeEnabled(); await expect(host.locator('form')).toHaveCount(0);
  await expect(host.locator('[name=contest_kind]')).toBeDisabled(); await expect(page).toHaveURL(href);
  assert.deepEqual(await memberPoints(),{blue:0,white:4,event_count:1,pending_count:0});
  // Returning focus while the sheet is still offline must not take away the only recovery action.
  interrupt=true; await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect.poll(()=>interrupt).toBe(false); await expect(page.locator('#adminContent')).not.toHaveAttribute('inert','');
  await expect(refresh).toBeVisible({timeout:1500}); await expect(status).toContainText(/not verified/i);
  interrupt=true; await refresh.click(); await expect(status).toContainText(/connection lost/i); await expect(refresh).toBeVisible();
  // Even a well-formed old sheet is not permission to submit the old revision again.
  replayOld=true; await refresh.click(); await expect(status).toContainText(/refresh/i);
  await expect(refresh).toBeVisible(); await expect(host.locator('form')).toHaveCount(0);
  const mark=calls.length; await refresh.click();
  await expect(host.locator('[data-skills=official] li')).toHaveText(['1st · Rowan West · White · 4 Cup points']);
  const correction=host.locator('form[data-skills=reopen]'); await correction.locator('..').locator('summary').click();
  await expect(correction.locator('[name=change_reason]')).toBeEditable();
  await expect(form).toHaveCount(0); await expect(page).toHaveURL(href); assert.ok(await documentHandle.evaluate(d=>d===document));
  const {contests}=await memberSheet(); assert.equal(contests.length,1);
  assert.deepEqual([contests[0].id,contests[0].revision,contests[0].entries,contests[0].podium.map(p=>[p.player_id,p.points])],
    [before.id,before.revision+1,[],[[db.white,4]]]);
  assert.ok(calls.slice(mark).some(c=>c.name==='is_tournament_admin' && c.args.target_tournament_id===trip),'recheck this organizer before offering correction');
  assert.deepEqual(calls.map(c=>c.name).filter(n=>n&&!/^(get_|is_)/.test(n)),['record_skills_outcome']);
});

test('an exact bookmark can recover an undelivered Save without inventing a new revision or retrying the write',async t=>{
  const {db,f,trip,read,allowSave,memberSheet,memberPoints}=await outcomeDesk(t);
  await read("select public.start_skills_contest($1,'cradle')",[trip]);
  const [event]=(await memberSheet()).contests,href=url('skills',trip,{contest:'cradle'}),{page,calls}=await visit(t,f,href);
  const host=page.locator('[data-competition-slot=skills]'),form=host.locator('form[data-skills=outcome]'),status=host.getByRole('status');
  const doc=await page.evaluateHandle(()=>document);const refresh=host.getByRole('button',{name:'Refresh results'});
  await form.locator('[name=place_1]').selectOption(db.blue);await form.locator('[name=points_1]').fill('2.5');
  f.recordSkillsOnce=()=>{throw new Error('Connection interrupted before the request was delivered');};
  await form.getByRole('button',{name:'Save result'}).click();await expect(status).toContainText(/may have been saved/i);
  await expect(form).toHaveCount(0);assert.deepEqual((await memberSheet()).contests,[event]);
  const mark=calls.length;await refresh.click();
  await expect(form,'a verified unchanged record must be actionable after an unacknowledged Save').toBeVisible({timeout:1800});
  await expect(status).toContainText(/unchanged|no new result/i);await expect(form.locator('[name=place_1]')).toHaveValue(db.blue);
  await expect(form.locator('[name=points_1]')).toHaveValue('2.5');await expect(page).toHaveURL(href);assert.ok(await doc.evaluate(d=>d===document));
  assert.ok(calls.slice(mark).some(c=>c.name==='is_tournament_admin'));assert.ok(calls.slice(mark).every(c=>!c.name || /^(get_|is_)/.test(c.name)));
  assert.deepEqual((await memberSheet()).contests,[event]);
  allowSave('cradle',db.blue,2.5,event.id,event.revision);await form.getByRole('button',{name:'Save result'}).click();
  await expect(host.locator('[data-skills=official] li')).toHaveText(['1st · River North · Blue · 2.5 Cup points']);
  assert.deepEqual(await memberPoints(),{blue:2.5,white:0,event_count:1,pending_count:0});
});

test('a second organizer with a stale reopened Cradle bookmark can read the winning correction, not resubmit theirs',async t=>{
  const {db,f,trip,allowSave,memberSheet,memberPoints}=await outcomeDesk(t);
  const record=(event,player,points)=>db.as(db.admin,"select public.record_skills_outcome($1,'cradle',$2,$3,$4,$5)",
    [trip,event?.id??null,event?.revision??null,[player],[points]]);
  await record(null,db.white,1); const [first]=(await memberSheet()).contests;
  await db.as(db.admin,"select public.reopen_skills_contest($1,$2,$3,'Check the winner')",[trip,first.id,first.revision]);
  const [reopened]=(await memberSheet()).contests;
  const href=url('skills',trip,{contest:'cradle'}), {page,calls}=await visit(t,f,href);
  const host=page.locator('[data-competition-slot=skills]'), form=host.locator('form[data-skills=outcome]');
  await expect(form.locator('[name=place_1]')).toHaveValue(db.white); await form.locator('[name=points_1]').fill('7.5');
  const doc=await page.evaluateHandle(()=>document), staleForm=await form.elementHandle();
  // The other authorized actor commits while this organizer is editing the withdrawn result.
  await record(reopened,db.blue,4); const latest=await memberSheet();
  allowSave('cradle',db.white,7.5,reopened.id,reopened.revision); await form.getByRole('button',{name:'Save result'}).click();
  await expect(host.getByRole('status')).toContainText(/revision changed.*refresh/i,{timeout:1500});
  await expect(host.locator('form')).toHaveCount(0); await expect(host.locator('[name=contest_kind]')).toBeDisabled();
  await staleForm.evaluate(f=>f.requestSubmit()); // Even the detached editor cannot write a second time.
  await host.getByRole('button',{name:'Refresh results'}).click();
  await expect(host.locator('[data-skills=official] li')).toHaveText(['1st · River North · Blue · 4 Cup points']);
  await expect(host.locator('[data-skills-event]')).toHaveAttribute('data-skills-revision',String(reopened.revision+1));
  await expect(page).toHaveURL(href); assert.ok(await doc.evaluate(d=>d===document));
  assert.deepEqual(await memberSheet(),latest); assert.equal(latest.contests.length,1); assert.deepEqual(latest.contests[0].entries,[]);
  assert.deepEqual(await memberPoints(),{blue:4,white:0,event_count:1,pending_count:0});
  assert.deepEqual(calls.map(c=>c.name).filter(n=>n&&!/^(get_|is_)/.test(n)),['record_skills_outcome']);
});

test('Cancel keeps the exact Cradle draft; accepting Discard does not resurrect it after visiting unrecorded Drive',async t=>{
  const {db,f,trip,read,memberSheet}=await outcomeDesk(t);
  await read("select public.start_skills_contest($1,'cradle')",[trip]);
  const before=await memberSheet(), href=url('skills',trip,{contest:'cradle'}), {page,calls}=await visit(t,f,href);
  const host=page.locator('[data-competition-slot=skills]'), choose=host.locator('[name=contest_kind]');
  const form=host.locator('form[data-skills=outcome]'), winner=form.locator('[name=place_1]'), points=form.locator('[name=points_1]');
  await winner.selectOption(db.white); await points.fill('7.5'); const original=await form.elementHandle();
  async function leave(accept) {
    const prompt=page.waitForEvent('dialog').then(async d=>{const message=d.message();await (accept?d.accept():d.dismiss());return message;});
    await choose.selectOption('long_drive');assert.match(await prompt,/discard/i);
  }
  await leave(false); await expect(page).toHaveURL(href); await expect(choose).toHaveValue('cradle');
  await expect(points).toHaveValue('7.5'); assert.ok(await original.evaluate(n=>n.isConnected));
  await leave(true); await expect(page).toHaveURL(url('skills',trip)); await expect(winner).toHaveValue('');
  await winner.selectOption(db.blue); await points.fill('2.5'); // In the generic tool, switching is not a Discard.
  await choose.selectOption('cradle'); await expect(winner).toHaveValue('',{timeout:1500}); await expect(points).toBeHidden();
  await choose.selectOption('long_drive'); await expect(winner).toHaveValue(db.blue); await expect(points).toHaveValue('2.5');
  await expect(page).toHaveURL(url('skills',trip)); assert.deepEqual(await memberSheet(),before);
  assert.ok(calls.filter(c=>c.name).every(c=>/^(get_|is_)/.test(c.name)));
});

test('a bookmarked outcome cannot switch to an absent, replaced, wrong-edition or unauthorized contest',async t=>{
  const {f,trip,read}=await outcomeDesk(t); await read("select public.start_skills_contest($1,'cradle')",[trip]);
  const source=(await f.rpc('get_skills_contests',{target_tournament_id:trip})).data;
  for (const [label,action,alter] of [
    ['deleted','refresh',s=>{s.contests=[];}], ['different kind','refresh',s=>{s.contests[0].kind='long_drive';}],
    ['replaced ID','refresh',s=>{s.contests[0].id=id(99);}], ['wrong edition','refresh',s=>{s.tournament_id=B;}],
    ['wrong record edition','refresh',s=>{s.contests[0].tournament_id=B;}], ['read-only sheet','refresh',s=>{s.editable=false;}],
    ['revoked role','refresh',()=>{}], ['account changed','refresh',()=>{}], ['replaced ID on focus','focus',s=>{s.contests[0].id=id(99);}],
  ]) {
    const desk={...f}, href=url('skills',trip,{contest:'cradle'}), {page}=await visit(t,desk,href);
    const host=page.locator('[data-competition-slot=skills]'); await expect(host.locator('[name=contest_kind]')).toBeFocused();
    if (label==='replaced ID') {await tool(page,'rules'); await page.goBack(); await expect(host.locator('[name=contest_kind]')).toBeFocused();}
    const next=structuredClone(source); alter(next);
    desk.rpc=(name,args)=>name==='get_skills_contests' ? {data:next}
      : name==='is_tournament_admin' && label==='revoked role' ? {data:false} : f.rpc(name,args);
    if (label==='account changed') desk.actor=member;
    if (action==='focus') await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    else await host.getByRole('button',{name:'Refresh results'}).click();
    await blocked(page,label); await expect(page,label).toHaveURL(href);
    await expect(host.locator('form:visible,button:visible'),label).toHaveCount(0);
    if (action==='refresh') await expect(host.locator('form'),label).toHaveCount(0);
    if (label==='replaced ID') {await page.goForward(); await expect(page.locator('#ruleForm')).toBeVisible(); await page.goBack(); await blocked(page,label);}
  }
});

test('a stale contest link shows the current official decision rather than reopening an obsolete podium',async t=>{
  const f=fixture(),{page}=await visit(t,f,url('skills',A));const host=page.locator('[data-competition-slot=skills]');
  await host.locator('[name=contest_kind]').selectOption('cradle');await expect(host.locator('form[data-skills=podium]')).toHaveCount(1);
  const entry=host.locator('form[data-skills=entry]'),note=entry.locator('[name=result_note]');
  await entry.locator('..').locator('summary').click();await note.fill('Keep until I discard it');
  await tool(page,'attention');const link=checklist(page,'skills');await expect(link).toBeVisible();
  const contest=f.contests.find(c=>c.kind==='cradle');Object.assign(contest,{state:'closed_no_points',revision:contest.revision+1,counts_for_cup:false,decision_note:'Closed by the other organizer.'});
  page.once('dialog',d=>d.dismiss());await link.click();await expect(page.locator('#adminStatus')).toContainText('Your unsaved changes were kept.');
  await expect(note).toHaveValue('Keep until I discard it');await page.goBack();await expect(link).toBeVisible();
  page.once('dialog',d=>d.accept());await link.click();await expect(host.locator('[data-skills=official]')).toContainText('Closed by the other organizer.',{timeout:2000});
  await expect(host.locator('form[data-skills=podium]')).toHaveCount(0);await expect(host.getByRole('button',{name:'Start The Cradle'})).toHaveCount(0);
});

test('missing, malformed and cross-edition member, match, pair/nine and contest links expose no submitting editor',async t=>{
  const f=fixture();f.pairs[1].nines=f.pairs[1].nines.slice(0,1);f.contests=f.contests.slice(0,1);
  for (const [tool,rest] of [['roster',{member:id(99)}],['scorecards',{match:other}],['scorecards',{match:'bad-id'}],
    ['pairs',{pair:id(99),nine:'1'}],['pairs',{pair:pair2,nine:'2'}],['pairs',{pair:pair1,nine:'3'}],
    ['skills',{contest:'cradle'}],['skills',{contest:'bad-contest'}],['rules',{match:blue}]]) {
    const {page}=await visit(t,f,url(tool,A,rest));await blocked(page);
  }
});

test('Back rechecks removed targets and lost authority instead of restoring an actionable cached editor',async t=>{
  for (const [key,record,invalidate] of [
    ['roster',{member},f=>{f.tables.tournament_memberships.find(m=>m.user_id===member).status='removed';}],
    ['scorecards',{match:blue},f=>{f.tables.matches.find(m=>m.id===blue).status='cancelled';}],
    ['pairs',{pair:pair2,nine:'2'},f=>{f.pairs=f.pairs.filter(p=>p.id!==pair2);}],
    ['skills',{contest:'cradle'},f=>{f.contests=f.contests.filter(c=>c.kind!=='cradle');}],
    ['scorecards',{match:blue},f=>f.allowed.delete(A)],
  ]) {
    const f=fixture(), {page}=await visit(t,f,url(key,A,record));
    const ready={roster:`[data-member-id="${member}"] input[type=number]`,scorecards:'#resultMatch',pairs:'[data-pair-action=nine-2]',skills:'[name=contest_kind]'};
    await expect(page.locator(ready[key])).toBeFocused();await tool(page,'rules');await expect(page.locator('#ruleForm')).toBeVisible();
    invalidate(f);await page.goBack();await blocked(page);
  }
});

test('a delayed Blue read cannot replace the later White editor or submit anything after Back',async t=>{
  const f=fixture(), {page}=await visit(t,f,url('attention',A));const release=Promise.withResolvers();let waiting=false;
  f.rows=async q=>{if(q.table==='matches' && q.filters.id===blue){waiting=true;await release.promise;return f.tables.matches.filter(m=>m.id===blue);}};
  await checklist(page,'scorecard').click();await expect.poll(()=>waiting,{timeout:1500}).toBe(true);await expect(page.locator('#adminContent')).toBeHidden();
  await page.goBack();await page.locator('[data-attention-kind=scorecard] a').nth(1).click();await expect(page.locator('#resultMatch')).toHaveValue(white);
  release.resolve();await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  await expect(page).toHaveURL(url('scorecards',A,{match:white}));await expect(page.locator('#resultMatch')).toHaveValue(white);await expect(page.locator('#adminStatus')).toBeEmpty();
});

test('a late match response cannot reopen controls after the organizer loses the edition or the account changes',async t=>{
  for (const change of [f=>f.allowed.delete(A),f=>{f.actor=member;},f=>{f.tables.tournaments.find(t=>t.id===A).status='complete';}]) {
    const f=fixture(), {page}=await visit(t,f,url('attention',A));const release=Promise.withResolvers();let waiting=false;
    f.rows=async q=>{if(q.table==='matches' && q.filters.id===blue){waiting=true;await release.promise;return f.tables.matches.filter(m=>m.id===blue);}};
    await checklist(page,'scorecard').click();await expect.poll(()=>waiting,{timeout:1500}).toBe(true);
    change(f);release.resolve();await blocked(page);
  }
});

test('leaving a delayed exact pair mount does not strand its generic planner or expose the late selection',async t=>{
  const f=fixture(), {page}=await visit(t,f,url('attention',A));const release=Promise.withResolvers();let waiting=false;
  f.rpc=async(name)=>{if(name==='get_pair_scramble_cards' && !waiting){waiting=true;await release.promise;return {data:f.pairs};}};
  await checklist(page,'pair').click();await expect.poll(()=>waiting,{timeout:1500}).toBe(true);await page.goBack();await expect(checklist(page,'pair')).toBeVisible();
  await tool(page,'pairs');release.resolve();const picker=page.locator('[data-competition-slot=pairs] [name=match]');
  await expect(picker).toBeVisible({timeout:2000});await expect(picker).toHaveValue(pair1);await expect(page).not.toHaveURL(/pair=/);
});

test('a native refresh cannot silently replace a removed exact pair or offer to start a missing bookmarked contest',async t=>{
  for(const key of ['pairs','skills']) {
    const f=fixture(), {page}=await visit(t,f,key==='pairs'?url(key,A,{pair:pair2,nine:'2'}):url(key,A,{contest:'cradle'}));
    const refresh=page.getByRole('button',{name:key==='pairs'?'Refresh cards':'Refresh results',exact:true});await expect(refresh).toBeVisible();
    if(key==='pairs') f.pairs=f.pairs.filter(p=>p.id!==pair2); else f.contests=f.contests.filter(c=>c.kind!=='cradle');
    await refresh.click();await blocked(page);
  }
});

test('returning focus to a dirty, directly linked roster rechecks authority without refreshing away the edit',async t=>{
  const f=fixture(), {page}=await visit(t,f,url('roster',A,{member}));const input=page.locator(`[data-member-id="${member}"] input[type=number]`);
  await expect(input).toBeFocused();await input.fill('7.2');
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await expect(input).toHaveValue('7.2');
  f.allowed.delete(A);await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await blocked(page);
});

test('the publishing Admin document opens the new Friday card, then refreshes both native holes without disturbing Saturday',async t=>{
  const db=await createMixedEntryFixture();t.after(()=>db.db.close());
  const {tournament,admin,blue:b,bluePartner:bp,white:w,whitePartner:wp}=db;
  const rpc=async(who,name,...args)=>(await db.as(who,`select public.${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) r`,args))[0].r;
  await db.db.query("update public.tournaments set edition_year=2027,starts_on='2027-03-18',ends_on='2027-03-21' where id=$1",[tournament]);
  const people=[b,w,bp,wp].map((id,i)=>({id,name:['Blue captain','White captain','Blue partner','White partner'][i]}));
  for(const p of people){await db.as(p.id,'update public.profiles set display_name=$2,handicap_index=4 where id=$1',[p.id,p.name]);await rpc(admin,'set_tournament_member_team',tournament,p.id,null);}
  const draft=await rpc(admin,'start_captain_draft',tournament,b,w,[bp,wp],'cardinal','alternating');
  const pick=await rpc(b,'pick_captain_draft',tournament,bp,draft.version);await rpc(w,'pick_captain_draft',tournament,wp,pick.version);
  const read=(sql,args=[])=>db.as(admin,sql,args), f=fixture();f.actor=admin;f.fridayReads=true;
  f.tables={profiles:await read('select * from public.profiles where id=$1',[admin]),tournaments:(await read('select to_jsonb(t) row from public.tournaments t where id=$1',[tournament])).map(r=>r.row),
    tournament_memberships:await read('select m.*,to_jsonb(p) profiles,to_jsonb(t) tournaments from public.tournament_memberships m join public.profiles p on p.id=m.user_id join public.tournaments t on t.id=m.tournament_id where t.id=$1',[tournament]),
    courses:await read("select * from public.courses where name in ('Pinehurst No. 3','Pinehurst No. 4') order by name"),
    tees:await read("select t.*, (select jsonb_agg(h order by h.hole_number) from public.holes h where h.tee_id=t.id) holes from public.tees t join public.courses c on t.course_id=c.id where c.name in ('Pinehurst No. 3','Pinehurst No. 4')")};
  for(const c of f.tables.courses)c.tees=f.tables.tees.filter(tee=>tee.course_id===c.id);
  f.rpc=async(name,args)=>({data:await rpc(admin,name,args.target_tournament_id,...(name==='get_organizer_attention'?[args.page_number]:[]))});
  // The transport builds the requested native relations under the organizer's SQL role, never from a published receipt.
  f.rows=async({table,filters})=>{
    if(table!=='matches')return;
    const matches=await read('select * from public.matches where tournament_id=$1 and ($2::uuid is null or id=$2)',[filters.tournament_id??tournament,filters.id??null]);
    for(const m of matches){
      m.match_segments=await read('select s.*,coalesce((select jsonb_agg(p) from public.match_segment_players p where p.segment_id=s.id),\'[]\') match_segment_players,coalesce((select jsonb_agg(h) from public.match_hole_outcomes h where h.segment_id=s.id),\'[]\') match_hole_outcomes from public.match_segments s where match_id=$1',[m.id]);
      m.rounds=await read('select * from public.rounds where match_id=$1',[m.id]);assert.deepEqual(m.rounds,[]);
      [m.texas_scramble_squads]=await read(`select q.*, (select to_jsonb(s) from public.texas_scramble_sessions s where s.id=q.session_id) texas_scramble_sessions, (select jsonb_agg(to_jsonb(p)||jsonb_build_object('profiles',jsonb_build_object('display_name',u.display_name))) from public.texas_scramble_squad_players p join public.profiles u on u.id=p.user_id where p.squad_id=q.id) texas_scramble_squad_players, coalesce((select jsonb_agg(h order by h.hole_number) from public.texas_scramble_hole_scores h where h.squad_id=q.id),'[]') texas_scramble_hole_scores from public.texas_scramble_squads q where q.match_id=$1`,[m.id]);
    }return matches;
  };
  const {page,calls}=await visit(t,f,url('friday',tournament)), friday=page.locator('[data-competition-slot=friday]');
  await reviewFridaySheet(friday,people);assert.deepEqual(await read('select id from public.matches where tournament_id=$1',[tournament]),[]);
  f.publishFridayOnce=args=>rpc(admin,'publish_friday_tee_sheet',tournament,args.request_id,args.draft_version,JSON.stringify(args.sheet_payload));
  await publishReviewedFriday(friday);
  const receipt=await rpc(bp,'get_friday_tee_sheet',tournament), card=receipt.sheet.groups.find(g=>g.kind==='texas' && g.blue.includes(bp)).card_id;
  const [{id:squad}]=await read('select id from public.texas_scramble_squads where match_id=$1',[card]);
  const one=await rpc(bp,'submit_texas_scramble_hole',squad,1,5,b);assert.equal(one.hole.submitted_by,bp);
  await tool(page,'scramble');const name=page.locator('#texasScrambleForm [name=name]');await name.fill('Unsubmitted Saturday lineup');
  const original=await name.elementHandle();const mark=calls.length;
  const open=async()=>{await tool(page,'attention');await checklist(page,'scorecard').click();await expect(page.locator('#resultMatch')).toHaveValue(card,{timeout:2000});};
  const entry=row=>page.locator(`#scorecardHoles button[data-entry-id="${row.hole.id}"]`);
  await open();await expect(entry(one).locator('..')).toContainText('Gross 5 · tee shot: Blue captain');const trigger=await entry(one).elementHandle();
  await tool(page,'attention');const two=await rpc(b,'submit_texas_scramble_hole',squad,2,4,bp);assert.equal(two.hole.submitted_by,b);
  await rpc(admin,'correct_team_score_entry','texas_scramble_hole',one.hole.id,'Recorded driver and gross checked',3,bp,null,one.hole.revision);
  await checklist(page,'scorecard').click();await expect(page.locator('#scorecardHoles button')).toHaveCount(2);
  await expect(entry(one).locator('..')).toContainText('Gross 3 · tee shot: Blue partner');await expect(entry(two).locator('..')).toContainText('Gross 4 · tee shot: Blue partner');
  assert.ok(await trigger.evaluate(n=>n.isConnected));
  for(const [row,gross] of [[one,3],[two,4]]){await entry(row).click();await expect(page.locator('#holeEditDialog')).toHaveAttribute('data-entry-id',row.hole.id);await expect(page.locator('#holeEditGross')).toHaveValue(String(gross));await expect(page.locator('#holeEditDriver')).toHaveValue(bp);await page.locator('#holeEditCancel').click();}
  await tool(page,'scramble');await expect(name).toHaveValue('Unsubmitted Saturday lineup');assert.ok(await original.evaluate(n=>n===document.querySelector('#texasScrambleForm [name=name]')));
  const reads=calls.slice(mark);assert.ok(!reads.some(c=>['courses','commentary_settings','tournament_rules'].includes(c.table)),'no whole Admin reload');
  const exactReads=reads.filter(c=>c.table==='matches');assert.ok(exactReads.length>=2);
  assert.ok(exactReads.every(c=>c.filters.id===card && c.filters.tournament_id===tournament));
  for(const field of ['match_segments(','match_hole_outcomes(','rounds(','scores!scores_round_id_fkey(','texas_scramble_squads!texas_scramble_squads_match_id_fkey(','texas_scramble_squad_players!texas_scramble_squad_players_squad_id_fkey(','texas_scramble_hole_scores(']) assert.ok(exactReads.every(c=>c.select.includes(field)),field);
  assert.equal(calls.filter(c=>c.name==='publish_friday_tee_sheet').length,1);assert.ok(reads.filter(c=>c.name).every(c=>/^(is_|get_)/.test(c.name)));
  t.diagnostic(JSON.stringify({card,hole1:one.hole.id,correctedGross:3,hole2:two.hole.id,gross:4,driver:bp,sameDocument:true,navigationWrites:0}));
});

test('a retained individual card replaces corrected and added rows, preserving the manual result and exact round',async t=>{
  const f=fixture(), round=id(90), first={id:id(91),round_id:round,user_id:member,hole_number:1,gross_score:5};
  const saved={id:round,match_id:blue,user_id:member,profiles:{display_name:'Golfer'},scores:[first]};
  f.tables.rounds=[saved];f.tables.matches[0].rounds=[saved];
  const segment=id(95), winner={id:id(96),segment_id:segment,hole_number:10,winner:'silver'};
  f.tables.matches[0].match_segments.push({id:segment,match_id:blue,segment_number:2,start_hole:10,end_hole:18,format:'fourball',entry_mode:'hole_outcomes',match_segment_players:[],match_hole_outcomes:[winner]});
  const delayed=Promise.withResolvers();let reading=false,returned=false;t.after(()=>delayed.resolve());
  f.rows=async q=>{if(q.table==='matches' && q.filters.id===blue && !q.filters.tournament_id){const previous=structuredClone(f.tables.matches[0]);reading=true;await delayed.promise;returned=true;return [previous];}};
  const {page}=await visit(t,f,url('scorecards',A,{match:blue}));const diff=page.locator('#resultFinalizationForm [name=differential]');await diff.fill('3');
  await expect.poll(()=>reading).toBe(true);
  const manual=await diff.elementHandle(), history=page.locator('#scorecardHistory');await history.locator('summary').click();
  const firstButton=page.locator(`[data-entry-id="${first.id}"]`), trigger=await firstButton.elementHandle();await tool(page,'attention');
  winner.winner='halved';first.gross_score=4;saved.scores.push({id:id(92),round_id:round,user_id:member,hole_number:2,gross_score:6});await checklist(page,'scorecard').click();
  await expect(page.locator('#scorecardHoles button')).toHaveCount(2,{timeout:1500});await expect(firstButton.locator('..')).toContainText('Gross 4');
  await expect(page.locator(`[data-entry-id="${id(92)}"]`)).toHaveAttribute('data-round-id',round);await expect(diff).toHaveValue('3');assert.ok(await trigger.evaluate(n=>n.isConnected));
  assert.ok(await manual.evaluate(n=>n.isConnected));await expect(history).toHaveAttribute('open','');
  await page.selectOption('#scorecardCard',`segment:${segment}`);await expect(page.locator(`[data-entry-id="${winner.id}"]`).locator('..')).toContainText('Halved');
  delayed.resolve();await expect.poll(()=>returned).toBe(true);await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  await expect(page.locator(`[data-entry-id="${winner.id}"]`).locator('..')).toContainText('Halved');
});

test('an unverifiable retained scorecard cannot expose cached edit buttons, including on return to the generic picker',async t=>{
  const f=fixture(), round=id(90), saved={id:round,match_id:blue,user_id:member,scores:[{id:id(91),round_id:round,user_id:member,hole_number:1,gross_score:5}]};
  f.tables.rounds=[saved];f.tables.matches[0].rounds=[saved];
  const {page}=await visit(t,f,url('scorecards',A,{match:blue}));const edit=page.locator(`[data-entry-id="${id(91)}"]`);await expect(edit).toBeVisible();
  await tool(page,'attention');f.tables.matches[0].rounds=[{...saved,match_id:white}];await checklist(page,'scorecard').click();await blocked(page);
  await page.goBack();await expect(checklist(page,'scorecard')).toBeVisible();await tool(page,'scorecards');await expect(page.locator('#resultMatch')).toHaveValue(blue);
  await expect(edit).toHaveCount(0);await expect(page.locator('#openScoreCorrection')).toBeDisabled();
  f.tables.matches[0].rounds=[saved];await tool(page,'attention');await checklist(page,'scorecard').click();await expect(edit).toBeVisible();
});
