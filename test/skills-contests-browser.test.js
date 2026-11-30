import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { before, after, test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';
import { draftFixture } from './fixtures/captain-draft.mjs';

// No auth service or network. A Supabase-shaped adapter invokes real named
// SQL parameters under SET LOCAL ROLE authenticated and the fixture user's UID.
const names = {
  get_captain_draft:['target_tournament_id'], pick_captain_draft:['target_tournament_id','player_id','expected_version'],
  get_skills_contests: ['target_tournament_id'], start_skills_contest: ['target_tournament_id','contest_kind'],
  save_skills_entry: ['target_tournament_id','target_event_id','expected_revision','target_player_id','target_stage','drive_attempts','qualifying_strokes','result_note','change_reason'],
  remove_skills_entry: ['target_tournament_id','target_event_id','expected_revision','target_player_id','target_stage','change_reason'],
  confirm_skills_podium: ['target_tournament_id','target_event_id','expected_revision','podium_players','counts_for_cup','place_points','decision_note'],
  end_skills_without_points: ['target_tournament_id','target_event_id','expected_revision','place_points','decision_note'],
  reopen_skills_contest: ['target_tournament_id','target_event_id','expected_revision','change_reason'],
};
const origin = 'http://127.0.0.1';
let browser;
before(async()=>{browser=await chromium.launch({channel:'chrome'});});
after(async()=>{await browser?.close();});
async function fixture(t) {
  const f=await createMixedEntryFixture({throughMigration:45}); t.after(()=>f.db.close());
  f.organizer=f.bluePartner;
  await f.as(f.admin,"select public.set_tournament_member_role($1,$2,'admin')",[f.tournament,f.organizer]);
  f.roster=[[f.blue,'Ada','cardinal'],[f.white,'Bea','silver'],[f.organizer,'Cy','cardinal'],[f.whitePartner,'<img src=x>','silver']]
    .map(([id,name,team])=>({id,name,team}));
  for(const p of f.roster) await f.db.query('update public.profiles set display_name=$2 where id=$1',[p.id,p.name]);
  return f;
}
const activeRoster=(f,user)=>f.as(user, `select m.user_id as id,p.display_name as name,m.team from public.tournament_memberships m
  join public.profiles p on p.id=m.user_id where m.tournament_id=$1 and m.status='active' order by p.display_name`,[f.tournament]);
async function visit(t,f,{user=f.organizer,mode='admin',width=320,intercept,tool='skills-contests',targetContest,refreshPlayers=()=>activeRoster(f,user)}={}) {
  const page=await browser.newPage({viewport:{width,height:480},serviceWorkers:'block'}); t.after(()=>page.close());
  const errors=[],calls=[]; page.on('pageerror',err=>errors.push(err.message));
  await page.exposeFunction('refreshPlayers',refreshPlayers);
  await page.exposeFunction('skillsRpc',async(name,args)=>{
    calls.push(name); assert.ok(Object.hasOwn(names,name)); assert.equal(args.target_tournament_id,f.tournament);
    const keys=names[name]; assert.deepEqual(Object.keys(args).sort(),[...keys].sort());
    const injected=await intercept?.(name,args); if(injected) return injected;
    try {
      const [row]=await f.as(user,`select public.${name}(${keys.map((key,i)=>`${key} => $${i+1}`).join(',')}) as value`,keys.map(k=>args[k]));
      return {data:row.value,error:null};
    } catch(e) {return {data:null,error:{message:e.message,code:e.code}};}
  });
  await page.route('**/*',async route=>{
    const u=new URL(route.request().url()); if(u.origin!==origin) return route.abort();
    if(u.pathname==='/') return route.fulfill({contentType:'text/html',body:'<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><main></main>'});
    if(!/^\/src\/(?:captain-draft|skills-contests(?:-[a-z-]+)?|cup-2027-rules)\.js$/.test(u.pathname)) return route.abort();
    let body; try {body=await readFile(new URL(`..${u.pathname}`,import.meta.url),'utf8');} catch{return route.fulfill({status:404,body:''});}
    return route.fulfill({contentType:'text/javascript',body});
  });
  await page.goto(origin);
  await page.evaluate(async({user,mode,players,id,tool,targetContest})=>{
    const {mount}=await import(`/src/${tool}.js`);
    window.stillVisible=true; window.abortMount=new AbortController();
    window.ctx={client:{rpc:(...args)=>window.skillsRpc(...args)},tournament:{id,name:'Synthetic Cup',status:'open'},userId:user,mode,players,refreshPlayers:window.refreshPlayers,courses:[],signal:window.abortMount.signal,isVisible:()=>window.stillVisible};
    const host=document.querySelector('main');if(targetContest)Object.assign(host.dataset,{flowEdition:id,flowContest:targetContest});
    await mount(host,window.ctx);
  },{user,mode,players:f.roster,id:f.tournament,tool,targetContest});
  t.after(()=>assert.deepEqual(errors,[])); return {page,calls};
}
const button=(p,name)=>p.getByRole('button',{name,exact:true});
const form=(p,key)=>p.locator(`form[data-skills="${key}"]`);
const field=(p,name)=>p.locator(`[name="${name}"]`);
async function openForm(p,key) {
  const box=form(p,key).locator('..');
  if(await box.getAttribute('open')===null) await box.locator('summary').click();
  return form(p,key);
}
async function enter(p,id,stage,value,note='') {
  const entry=await openForm(p,'entry');
  await field(entry,'stage').selectOption(stage);
  await field(entry,'entrant').selectOption(id);
  if(value!==null) await entry.locator('[name=drive_attempts]:visible,[name=qualifying_strokes]:visible').fill(String(value));
  if(note) await field(entry,'result_note').fill(note);
  await button(entry,'Save entry').click(); await expect(p.getByRole('status')).toHaveText(/Entry saved/);
}
async function verifyWidth(page,width){
  assert.equal(await page.evaluate(()=>Math.max(document.documentElement.scrollWidth,document.body.scrollWidth)),width);
  for(const target of await page.locator('button:visible,select:visible,summary:visible').all()) assert.ok((await target.boundingBox()).height>=44);
}

test('Cradle: enter seven-hole totals, record a chip-off, choose either explicit schedule, withdraw and re-confirm from the reviewed decision',async t=>{
  const f=await fixture(t),{page:p}=await visit(t,f,{width:390});
  await field(p,'contest_kind').selectOption('cradle'); await button(p,'Start The Cradle').click();
  await enter(p,f.blue,'qualifying',24); await enter(p,f.white,'qualifying',21); await enter(p,f.organizer,'qualifying',21);
  await enter(p,f.white,'elimination',null,'Advanced on the eighth'); await enter(p,f.white,'final',null,'Tied on the ninth');
  await enter(p,f.organizer,'tiebreak',null,'Won the chip-off');
  const board=p.locator('[data-skills=board]');
  assert.deepEqual(await board.locator('details').first().locator('li strong').allTextContents(),['T1 · Bea — 21 strokes','T1 · Cy — 21 strokes','3 · Ada — 24 strokes']);
  let podium=await openForm(p,'podium'); await field(podium,'cup_choice').selectOption('count');
  assert.deepEqual(await field(podium,'point_preset').locator('option').evaluateAll(o=>o.map(x=>x.value)),['','1.5/1/0.5','1/0.5/0.5','custom']);
  await field(podium,'point_preset').selectOption('1.5/1/0.5');
  for(const [i,who] of [f.organizer,f.white,f.blue].entries()) await field(podium,`place_${i+1}`).selectOption(who);
  await field(podium,'decision_note').fill('Cy won the chip-off'); await button(podium,'Confirm podium').click();
  await expect(p.getByRole('status')).toHaveText(/Podium confirmed/);
  const rows=()=>f.as(f.blue,'select * from public.skills_cup_rows where tournament_id=$1 order by display_order',[f.tournament]);
  const first=await rows(); assert.deepEqual(first.map(r=>[Number(r.blue_points),Number(r.white_points)]),[[1.5,0],[0,1],[0.5,0]]);
  const reopen=await openForm(p,'reopen'); await field(reopen,'change_reason').fill('Organizer checked the points schedule'); await button(reopen,'Reopen for correction').click();
  await expect(p.getByRole('status')).toHaveText(/Previous awards withdrawn/); assert.deepEqual(await rows(),[]);
  podium=await openForm(p,'podium'); await expect(field(podium,'place_1')).toHaveValue('');
  await button(podium,'Use previous podium for review').click();
  await expect(field(podium,'place_1')).toHaveValue(f.organizer); await expect(field(podium,'points_1')).toHaveValue('1.5');
  await expect(field(podium,'decision_note')).toHaveValue('');
  await field(podium,'point_preset').selectOption('1/0.5/0.5'); await field(podium,'decision_note').fill('Chip-off unchanged; organizer confirmed revised schedule.');
  await button(podium,'Confirm podium').click(); await expect(p.getByRole('status')).toHaveText(/Podium confirmed/);
  assert.deepEqual((await rows()).map(r=>[r.source_id,Number(r.blue_points),Number(r.white_points)]),[[first[0].source_id,1,0],[first[1].source_id,0,0.5],[first[2].source_id,0.5,0]]);
  const {page:m}=await visit(t,f,{user:f.white,mode:'admin'}); await field(m,'contest_kind').selectOption('cradle');
  assert.equal(await m.locator('form').count(),0,'requesting admin mode does not turn a player into an organizer');
  await expect(m.locator('[data-skills=official]')).toContainText('revised schedule'); await verifyWidth(m,320);
});

test('scoped forms gate concurrent writes, aborted mounts and ambiguous readback; unknown results must be refreshed, not blindly retried',async t=>{
  const f=await fixture(t), gate=Promise.withResolvers(); let waitStart=true, failRead=false;
  const {page:p,calls}=await visit(t,f,{intercept:async name=>{
    if(name==='start_skills_contest' && waitStart){waitStart=false; await gate.promise;}
    if(name==='get_skills_contests' && failRead){failRead=false; return {data:null,error:{message:'Offline'}};}
  }});
  const start=button(p,'Start Long Drive'); await start.click();
  await expect(button(p,'Refresh results')).toBeDisabled();
  await start.evaluate(n=>{n.dispatchEvent(new MouseEvent('click',{bubbles:true}));});
  assert.equal(calls.filter(n=>n==='start_skills_contest').length,1);
  failRead=true; gate.resolve(); await expect(p.getByRole('status')).toHaveText(/Saved, but readback failed/);
  assert.equal(await p.locator('form').count(),0); assert.equal((await f.as(f.blue,'select * from public.skills_cup_events where tournament_id=$1',[f.tournament])).length,1);
  await button(p,'Refresh results').click(); const end=await openForm(p,'end'); await field(end,'decision_note').fill('Weather stopped play');
  await p.evaluate(()=>{window.stillVisible=false;}); await end.evaluate(n=>n.requestSubmit()); assert.equal(calls.includes('end_skills_without_points'),false);
  await p.evaluate(()=>{window.stillVisible=true;}); await button(end,'End contest · 0 / 0 / 0').click();
  await expect(p.locator('[data-skills=official]')).toContainText('Ended without a podium');
  assert.deepEqual(await f.as(f.blue,'select finished from public.skills_cup_events where tournament_id=$1',[f.tournament]),[{finished:true}]);
  const reopen=await openForm(p,'reopen'); await p.evaluate(()=>{window.orphan=document.querySelector('[data-skills=reopen]');window.abortMount.abort();window.orphan.dispatchEvent(new Event('submit',{cancelable:true}));});
  assert.equal(await reopen.count(),0); assert.equal(calls.includes('reopen_skills_contest'),false);
});


test('member picker opens the registered contest, not a fictional blocker; an archived organizer cannot edit',async t=>{
  const f=await fixture(t),{page:p}=await visit(t,f,{user:f.blue,mode:'member'});
  await expect(p.getByText('No Saturday skills contests have started.')).toBeVisible({timeout:1500});
  await f.as(f.organizer,"select public.start_skills_contest($1,'cradle')",[f.tournament]);
  await button(p,'Refresh results').click(); await expect(field(p,'contest_kind')).toHaveValue('cradle');
  assert.deepEqual(await field(p,'contest_kind').locator('option').allTextContents(),['The Cradle']);
  const {page:a}=await visit(t,f); await field(a,'contest_kind').selectOption('cradle');
  await enter(a,f.blue,'qualifying',24); const entry=await openForm(a,'entry'); await field(entry,'entrant').selectOption(f.blue);
  await expect(field(entry,'qualifying_strokes')).toHaveValue('24'); await field(entry,'qualifying_strokes').fill('23'); await field(entry,'change_reason').fill('Checked the seventh hole');
  await button(entry,'Save entry').click(); await expect(a.locator('[data-skills=board]')).toContainText('23 strokes');
  await field(entry,'entrant').selectOption(f.blue); await field(entry,'change_reason').fill('Wrong entrant on paper sheet'); await button(entry,'Remove this entry').click();
  await expect(a.getByRole('status')).toHaveText('Entry removed.'); await expect(a.locator('[data-skills=board]')).toContainText('No results entered yet.');
  await f.as(f.admin,"update public.tournaments set status='archived' where id=$1",[f.tournament]);
  await button(a,'Refresh results').click(); await expect(a.locator('form')).toHaveCount(0);
  assert.deepEqual((await f.as(f.organizer,'select action from public.skills_contest_audit where tournament_id=$1 order by revision',[f.tournament])).map(a=>a.action),['start','entry','correct_entry','remove_entry']);
});

test('a hidden workspace cannot submit or leave a settled mutation stuck on Saving',async t=>{
  const f=await fixture(t),gate=Promise.withResolvers();
  const {page:p}=await visit(t,f,{intercept:async name=>{if(name==='start_skills_contest') await gate.promise;}});
  await button(p,'Start Long Drive').click(); await p.evaluate(()=>{window.stillVisible=false;}); gate.resolve();
  await expect(button(p,'Refresh results')).toBeEnabled(); await p.evaluate(()=>{window.stillVisible=true;});
  await expect(p.getByRole('status')).toHaveText(/Refresh results/i,{timeout:1500});
  await button(p,'Refresh results').click(); await expect(form(p,'entry')).toHaveCount(1);
});


test('a same-revision readback with the wrong score is not advertised as a verified save',async t=>{
  const f=await fixture(t); let mismatch=false;
  const {page:p}=await visit(t,f,{intercept:async name=>{
    if(name!=='get_skills_contests' || !mismatch) return; mismatch=false;
    const [{sheet}]=await f.as(f.organizer,'select public.get_skills_contests($1) as sheet',[f.tournament]);
    sheet.contests[0].entries[0].drive_attempts=[50]; return {data:sheet,error:null};
  }});
  await button(p,'Start Long Drive').click(); const entry=await openForm(p,'entry');
  await field(entry,'entrant').selectOption(f.blue); await field(entry,'drive_attempts').fill('250');
  mismatch=true; await button(entry,'Save entry').click();
  await expect(p.getByRole('status')).toHaveText(/Saved, but readback failed/,{timeout:1500});
  await button(p,'Refresh results').click(); await expect(p.locator('[data-skills=board]')).toContainText('Attempts (yd): 250');
});

test('a removed host cannot write, and a failed refresh during navigation cannot revive old organizer controls',async t=>{
  const f=await fixture(t), gate=Promise.withResolvers(); let interrupt=false;
  const {page:p,calls}=await visit(t,f,{intercept:async name=>{
    if(name==='get_skills_contests' && interrupt){interrupt=false; await gate.promise; return {data:null,error:{code:'P0001',message:'Active tournament access required'}};}
  }});
  await p.evaluate(()=>{const main=document.querySelector('main'); main.remove();
    const start=[...main.querySelectorAll('button')].find(b=>b.textContent==='Start Long Drive'); start.click(); document.body.append(main);});
  assert.equal(calls.includes('start_skills_contest'),false,'detached host with a still-true visibility callback cannot dispatch a write');
  await button(p,'Start Long Drive').click(); await expect(form(p,'entry')).toHaveCount(1);
  interrupt=true; await button(p,'Refresh results').click(); await p.evaluate(()=>window.stillVisible=false); gate.resolve();
  await expect(button(p,'Refresh results')).toBeEnabled(); await p.evaluate(()=>window.stillVisible=true);
  await expect(form(p,'entry')).toHaveCount(0); await expect(p.getByRole('status')).toHaveText(/unavailable|Refresh results/i);
});


test('a checklist bookmark opens the actual Cradle podium without starting another event or awarding points',async t=>{
  const f=await fixture(t); await f.as(f.organizer,"select public.start_skills_contest($1,'cradle')",[f.tournament]);
  const {page,calls}=await visit(t,f,{targetContest:'cradle'});
  await expect(page.locator('[name=contest_kind]')).toHaveValue('cradle',{timeout:1500});
  await expect(page.locator('form[data-skills=podium]')).toBeVisible();
  assert.deepEqual(calls,['get_skills_contests']);
  const missing=await visit(t,f,{targetContest:'long_drive'});
  await expect(missing.page.getByRole('status')).toContainText(/no longer|not available/i);
  await expect(button(missing.page,'Start Long Drive')).toHaveCount(0);
  assert.deepEqual(missing.calls,['get_skills_contests']);
});

test('an open skills sheet refreshes its roster after a draft before offering podium choices',async t=>{
  const f=await fixture(t);
  const {page:p}=await visit(t,f);
  await button(p,'Start Long Drive').click(); await enter(p,f.blue,'qualifying','250');
  await p.evaluate(()=>{window.ctx.players=window.ctx.players.map(p=>({...p,team:null})); window.ctx.refreshPlayers=async()=>window.ctx.players.map(p=>({...p,team:'cardinal'}));});
  await button(p,'Refresh results').click();const podium=await openForm(p,'podium');
  await field(podium,'cup_choice').selectOption('count');
  await expect(field(podium,'place_1').locator(`option[value="${f.blue}"]`)).toBeEnabled({timeout:1500});
});

test('Skills opened before the draft offers all three newly picked qualifiers on a counted Long Drive podium without manual refresh', async t=>{
  const f=await draftFixture(45); t.after(()=>f.db.close());
  const [blue,white,...pool]=f.golfers.slice(0,5);
  f.roster=await activeRoster(f,f.organizer);
  assert.ok(pool.every(id=>f.roster.find(p=>p.id===id).team===null));
  const {page:p,calls}=await visit(t,f); // Leave the organizer's original sheet mounted.
  await f.as(f.organizer,"select public.start_captain_draft($1,$2,$3,$4,'cardinal','snake')",[f.tournament,blue,white,pool]);
  const pick=async (page,id)=>{
    await page.getByLabel('Choose player',{exact:true}).selectOption(id);
    await button(page,'Confirm pick').click();
  };
  const captain=await visit(t,f,{user:blue,mode:'member',tool:'captain-draft'});
  await pick(captain.page,pool[0]); await expect(captain.page.getByText(/Pick 2: White/)).toBeVisible();
  const other=await visit(t,f,{user:white,mode:'member',tool:'captain-draft'});
  await pick(other.page,pool[1]); await expect(other.page.getByText(/Pick 3: White/)).toBeVisible();
  await pick(other.page,pool[2]); await expect(other.page.getByText('Draft complete.',{exact:true})).toBeVisible();
  const teams=await activeRoster(f,f.organizer);
  assert.deepEqual(pool.map(id=>teams.find(p=>p.id===id).team),['cardinal','silver','silver']);
  await button(p,'Start Long Drive').click();
  for(const [i,id] of pool.entries()) await enter(p,id,'qualifying',[256,245,233][i]);
  const podium=await openForm(p,'podium'); await field(podium,'cup_choice').selectOption('count');
  for(const [i,id] of pool.entries()) {
    const select=field(podium,`place_${i+1}`), option=select.locator(`option[value="${id}"]`);
    await expect(option).toBeEnabled({timeout:1800});
    await expect(option).toHaveText(`Golfer ${i+3} · ${i===0?'Blue':'White'}`);
    await select.selectOption(id);
  }
  await field(podium,'point_preset').selectOption('1/0.5/0.5');
  await field(podium,'decision_note').fill('Final round verified.');
  await button(podium,'Confirm podium').click(); await expect(p.getByRole('status')).toHaveText(/Podium confirmed/);
  const [{sheet}]=await f.as(blue,'select public.get_skills_contests($1) as sheet',[f.tournament]);
  assert.deepEqual(sheet.contests[0].podium.map(x=>[x.player_id,x.side,x.points]),[[pool[0],'cardinal',1],[pool[1],'silver',0.5],[pool[2],'silver',0.5]]);
  assert.equal(calls.filter(n=>n==='confirm_skills_podium').length,1);
});

test('a failed counted team check blocks confirmation and retries in place without losing the decision',async t=>{
  const f=await fixture(t), gate=Promise.withResolvers(); let checks=0;
  const {page:p,calls}=await visit(t,f,{refreshPlayers:async()=>{
    checks++;
    if(checks===2){await gate.promise; throw new Error('Offline');}
    return activeRoster(f,f.organizer);
  }});
  await button(p,'Start Long Drive').click();
  for(const id of [f.blue,f.white,f.organizer]) await enter(p,id,'qualifying','254');
  const podium=await openForm(p,'podium'); await field(podium,'cup_choice').selectOption('count');
  await expect.poll(async()=>({checks,enabled:await field(podium,'place_1').isEnabled()}),{timeout:1800}).toEqual({checks:1,enabled:true});
  for(const [i,id] of [f.blue,f.white,f.organizer].entries()) await field(podium,`place_${i+1}`).selectOption(id);
  await field(podium,'point_preset').selectOption('custom');
  for(const [i,pts] of ['2','1','0.5'].entries()) await field(podium,`points_${i+1}`).fill(pts);
  const note=field(podium,'decision_note'); await note.fill('Draft decision');

  await openForm(p,'entry');
  await f.as(f.admin,'select public.set_tournament_member_team($1,$2,null)',[f.tournament,f.white]);
  await openForm(p,'podium'); // Re-enter the actual disclosure with a dirty counted decision.
  const confirm=button(podium,'Confirm podium');
  await expect(confirm).toBeDisabled();
  await note.fill('Checked the paper card while waiting');
  gate.resolve();
  const retry=button(podium,'Retry team check');
  await expect(retry).toBeVisible(); await expect(confirm).toBeDisabled();
  await expect(field(podium,'place_1')).toBeDisabled();
  await podium.evaluate(n=>n.requestSubmit());
  assert.equal(calls.includes('confirm_skills_podium'),false);
  await expect(field(podium,'place_2')).toHaveValue(f.white); // Unknown is not a revocation.
  await retry.click(); await expect(field(podium,'place_1')).toBeEnabled();
  await expect(field(podium,'place_1')).toHaveValue(f.blue); await expect(field(podium,'place_3')).toHaveValue(f.organizer);
  await expect(field(podium,'place_2')).toHaveValue('');
  await expect(field(podium,'place_2').locator(`option[value="${f.white}"]`)).toBeDisabled();
  await expect(field(podium,'point_preset')).toHaveValue('custom');
  for(const [i,pts] of ['2','1','0.5'].entries()) await expect(field(podium,`points_${i+1}`)).toHaveValue(pts);
  await expect(note).toHaveValue('Checked the paper card while waiting');
  assert.equal(checks,3); assert.equal(calls.includes('confirm_skills_podium'),false);
});

test('a late team read cannot enable a counted decision after the organizer leaves that tournament',async t=>{
  const f=await fixture(t), gate=Promise.withResolvers(), started=Promise.withResolvers();
  const {page:p,calls}=await visit(t,f,{refreshPlayers:async()=>{
    const players=await activeRoster(f,f.organizer); started.resolve(); await gate.promise; return players;
  }});
  await button(p,'Start Long Drive').click(); await enter(p,f.blue,'qualifying','240');
  const podium=await openForm(p,'podium'); await field(podium,'cup_choice').selectOption('count'); await started.promise;
  await p.evaluate(()=>{window.ctx.tournament={id:'different-edition',status:'open'};});
  gate.resolve();
  await expect(button(podium,'Retry team check')).toBeVisible({timeout:1800});
  await expect(field(podium,'place_1')).toBeDisabled(); await expect(button(podium,'Confirm podium')).toBeDisabled();
  assert.equal(calls.includes('confirm_skills_podium'),false);
});

test('phone entry explains the published qualifying cuts and rejects a fourth drive before sending it',async t=>{
  const f=await fixture(t),{page:p,calls}=await visit(t,f);
  await button(p,'Start Long Drive').click(); const entry=await openForm(p,'entry');
  await field(entry,'entrant').selectOption(f.blue); await field(entry,'drive_attempts').fill('240, X, 242, 299');
  await button(entry,'Save entry').click();
  await expect(p.getByRole('status')).toContainText(/three attempts|3 attempts/i,{timeout:1500});
  assert.equal(calls.includes('save_skills_entry'),false);
  await expect(p.locator('.skills-contests')).toContainText(/top 10.*top 5/i);
  await field(p,'contest_kind').selectOption('cradle');
  await expect(p.locator('.skills-contests')).toContainText(/top 6.*chip-off/i);
});

test('short-phone organizer records long-drive attempts and a manual podium; the member sees only the real role-scoped readback',async t=>{
  const f=await fixture(t),{page:p}=await visit(t,f);
  await expect(p.getByRole('heading',{name:'Saturday skills contests'})).toBeVisible();
  await button(p,'Start Long Drive').click();
  await enter(p,f.blue,'qualifying','X, 250'); await enter(p,f.white,'qualifying','250, 233.25');
  await enter(p,f.organizer,'qualifying','239'); await enter(p,f.whitePartner,'qualifying','X, X');
  await enter(p,f.blue,'final','251'); await enter(p,f.white,'tiebreak','254','Won the drive-off');
  await expect(p.locator('[data-skills=board]')).toContainText('No qualifying distance');
  const podium=await openForm(p,'podium');
  await expect(field(podium,'cup_choice')).toHaveValue('');
  for(const n of [1,2,3]) await expect(field(podium,`place_${n}`)).toHaveValue('');
  await field(podium,'cup_choice').selectOption('count'); await expect(field(podium,'point_preset')).toHaveValue('');
  assert.deepEqual(await field(podium,'point_preset').locator('option').evaluateAll(o=>o.map(x=>x.value)),['','1/0.5/0.5','custom']);
  assert.equal(await field(podium,'place_1').locator(`option[value="${f.whitePartner}"]`).count(),0);
  await field(podium,'place_1').selectOption(f.white); await field(podium,'place_2').selectOption(f.blue); await field(podium,'place_3').selectOption(f.organizer);
  await field(podium,'point_preset').selectOption('custom');
  await field(podium,'points_1').fill('1'); await field(podium,'points_2').fill('0.5'); await field(podium,'decision_note').fill('Bea won the drive-off');
  await button(podium,'Confirm podium').click();
  const rows=()=>f.as(f.blue,'select * from public.skills_cup_rows where tournament_id=$1 order by display_order',[f.tournament]);
  assert.deepEqual(await rows(),[],'blank third place is not zero');
  await field(podium,'points_3').fill('0'); await verifyWidth(p,320);
  await button(podium,'Confirm podium').click(); await expect(p.getByRole('status')).toHaveText(/Podium confirmed/);
  assert.deepEqual((await rows()).map(r=>[r.result_label,Number(r.blue_points),Number(r.white_points)]),[['1st · Bea · White',0,1],['2nd · Ada · Blue',0.5,0],['3rd · Cy · Blue',0,0]]);
  const {page:m,calls}=await visit(t,f,{user:f.blue,mode:'member'});
  assert.deepEqual(calls,['get_skills_contests']); assert.equal(await m.locator('form,input,textarea').count(),0);
  await expect(m.locator('[data-skills=official]')).toContainText('Bea won the drive-off');
  await expect(m.locator('[data-skills=board]')).toContainText('T1');
  await expect(m.locator('[data-skills=board]')).toContainText('Won the drive-off');
  await expect(m.locator('[data-skills=board]')).toContainText('<img src=x>');
  assert.equal(await m.locator('img').count(),0); await verifyWidth(m,320);
});
