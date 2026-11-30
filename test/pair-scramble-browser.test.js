import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';

// Real Chrome and a fresh PostgreSQL/WASM migration chain. Bridge only transport/JWT identity;
// bind named PostgREST arguments to the real SQL signatures. No network or hosted credentials.
const origin = 'http://127.0.0.1';
let f,browser,players,courses;
before(async () => {
  f = await createMixedEntryFixture({ throughMigration: 44 });
  browser = await chromium.launch({channel:'chrome'});
  for (const [i,p] of f.players.entries()) await f.db.query('update public.profiles set display_name=$2,handicap_index=$3 where id=$1',
    [p.user_id,['River <North>','Quinn','Jamie','Alex'][i],[20.2,0,4.2,0][i]]);
  await f.db.query("update public.tees set name='White' where id=$1",[f.tee.id]);
  players = (await f.db.query(`select p.id,p.display_name as name,m.team,p.handicap_index as handicap
    from public.profiles p join public.tournament_memberships m on m.user_id=p.id where m.tournament_id=$1 and m.status='active'`,[f.tournament])).rows;
  courses = (await f.db.query(`select c.id,c.name,(select jsonb_agg(to_jsonb(t)||jsonb_build_object('holes',
    (select jsonb_agg(to_jsonb(h) order by h.hole_number) from public.holes h where h.tee_id=t.id))) from public.tees t where t.course_id=c.id) as tees
    from public.courses c where c.id=$1`,[f.tee.course_id])).rows;
});
after(async () => { await browser?.close(); await f?.db.close(); });
const argsByMethod = {
  is_tournament_admin:['target_tournament_id'],
  get_pair_scramble_cards:['p_tournament_id'],
  save_pair_scramble_match:['p_tournament_id','p_match_id','p_expected_version','p_name','p_course_id','p_tee_id','p_blue','p_white','p_tie_rule','p_tee_confirmed'],
  submit_pair_scramble_gross:['p_tournament_id','p_match_id','p_plan_version','p_side','p_hole','p_gross'],
  correct_pair_scramble_gross:['p_tournament_id','p_match_id','p_side','p_hole','p_score_id','p_expected_revision','p_gross','p_reason'],
};
async function open(t,{actor=f.admin,mode='admin',tournamentId=f.tournament,catalog=courses,visible=true,intercept}={}) {
  const context = await browser.newContext({viewport:{width:390,height:780}});
  t.after(()=>context.close());
  const page = await context.newPage(); const errors=[],calls=[];
  page.on('pageerror',err=>errors.push(err.message));
  t.after(()=>assert.deepEqual(errors,[]));
  await page.exposeFunction('pairRPC', async (name,a) => {
    calls.push(name);
    const names=argsByMethod[name]; assert.ok(names,name); assert.deepEqual(Object.keys(a).sort(),[...names].sort());
    const params=names.map(k=>a[k]); const sql=`public.${name}(${names.map((k,i)=>`${k} => $${i+1}`).join(',')})`;
    try {
      const composite = ['submit_pair_scramble_gross','correct_pair_scramble_gross'].includes(name);
      const res = await f.as(actor,composite?`select * from ${sql}`:`select ${sql} as value`,params);
      return (await intercept?.(name,a,res)) ?? { data:composite?res:res[0].value,error:null };
    } catch(e) { return {data:null,error:{code:e.code,message:e.message}}; }
  });
  await page.exposeFunction('pairRead',async q=>{
    calls.push(q.table);
    if(q.table==='tournaments' || q.table==='legacy_editions') {
      assert.equal(q.key,q.table==='tournaments'?'id':'source_tournament_id');assert.equal(q.value,tournamentId);
      const sql=q.table==='tournaments'?'select id,status from public.tournaments where id=$1':'select source_tournament_id from public.legacy_editions where source_tournament_id=$1';
      return {data:(await f.as(actor,sql,[q.value]))[0] ?? null};
    }
    if(q.table==='pair_scramble_audit') {
      assert.equal(q.key,'match_id');assert.equal(q.order,'event_sequence');assert.equal(q.desc,true);
      return {data:await f.as(actor,'select * from public.pair_scramble_audit where match_id=$1 order by event_sequence desc offset $2 limit $3',[q.value,q.lo,q.hi-q.lo+1])};
    }
    assert.equal(q.table,'tees');assert.equal(q.key,'course_id');
    return {data:await f.as(actor,`select t.*,(select jsonb_agg(to_jsonb(h)) from public.holes h where h.tee_id=t.id) as holes
      from public.tees t where course_id=$1`,[q.value])};
  });
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin) return route.abort();
    if(url.pathname==='/') return route.fulfill({contentType:'text/html',body:'<!doctype html><meta name="viewport" content="width=device-width"><main id="host"></main>'});
    if(!/^\/src\/(pair-scramble(?:-[a-z-]+)?|admin-helpers|cup-2027-rules)\.js$/.test(url.pathname)) return route.abort();
    try { return await route.fulfill({contentType:'text/javascript',body:await readFile(new URL(`..${url.pathname}`,import.meta.url),'utf8')}); }
    catch(e) { if(e.code==='ENOENT') return route.fulfill({status:404,body:'Not implemented'}); throw e; }
  });
  await page.goto(origin);
  const start = () => page.evaluate(async ({tournamentId,actor,mode,players,catalog,visible}) => {
    window.pairAbort?.abort(); window.pairAbort=new AbortController(); window.pairVisible=visible;
    const { mount } = await import('/src/pair-scramble.js');
    const from = table=>{const q={table}; return {select() {return this;},eq(key,value){Object.assign(q,{key,value});return this;},
      order(order,o){Object.assign(q,{order,desc:!o.ascending});return this;},range(lo,hi){Object.assign(q,{lo,hi});return this;},maybeSingle(){return window.pairRead(q);},then(y,n){return window.pairRead(q).then(y,n);} };};
    await mount(document.querySelector('#host'),{ client:{rpc:window.pairRPC,from},tournament:{id:tournamentId,name:'Disposable Cup',status:'open'},
      userId:actor,mode,players,courses:catalog,signal:window.pairAbort.signal,isVisible:()=>window.pairVisible });
  },{tournamentId,actor,mode,players,catalog,visible});
  await start(); return {page,calls,start};
}

test('empty cards never grant New match: check this edition, current role and open status even on refresh or click', async t=>{
  const {rows:[other]} = await f.db.query(`insert into public.tournaments(name,slug,edition_year,status,created_by)
    values ('Other fixture','pair-other-fixture',2098,'open',$1) returning id`,[f.admin]);
  const role=(id,value)=>f.db.query(`insert into public.tournament_memberships(tournament_id,user_id,status,role) values ($1,$2,'active',$3)
    on conflict(tournament_id,user_id) do update set status='active',role=excluded.role`,[id,f.blue,value]);
  await role(other.id,'admin'); await role(f.tournament,'player');
  t.after(()=>role(f.tournament,'player'));
  let fault;
  const {page,calls} = await open(t,{actor:f.blue,intercept:name=>name==='is_tournament_admin' && fault ? fault : null});
  const create=page.getByRole('button',{name:'New match'}), refresh=page.getByRole('button',{name:'Refresh cards'});
  assert.equal(await create.count(),0,'an organizer from the other edition is only a reader here');
  await role(f.tournament,'admin'); await refresh.click(); await expect(create).toBeVisible();
  await role(f.tournament,'player'); await create.click(); await expect(create).toHaveCount(0);
  await expect(page.locator('[data-pair-plan]')).toHaveCount(0); assert.ok(!calls.includes('save_pair_scramble_match'));
  await role(f.tournament,'admin'); await refresh.click(); await expect(create).toBeVisible();
  fault={data:null}; await refresh.click(); await expect(create).toHaveCount(0);
  await expect(page.locator('[data-pair-status]')).toContainText('could not be verified');
  fault=null; await refresh.click(); await expect(create).toBeVisible();
  fault={data:true,error:{message:'Access unavailable'}}; await refresh.click(); await expect(create).toHaveCount(0);
  await expect(page.locator('[data-pair-status]')).toContainText('could not be verified');
  const global=await open(t,{tournamentId:other.id}); await expect(global.page.getByRole('button',{name:'New match'})).toBeVisible();
  await f.db.query("update public.tournaments set status='complete' where id=$1",[other.id]);
  await global.page.getByRole('button',{name:'Refresh cards'}).click(); await expect(global.page.getByRole('button',{name:'New match'})).toHaveCount(0);
  await expect(global.page.locator('[data-pair-status]')).toContainText('read-only');
});

test('organizer chooses four eligible roster entries; the form suggests only an actual White tee and requires a tie decision', async t=>{
  const alternateId='unrated-course', localTee={...courses[0].tees[0],course_id:alternateId};
  const alternate = { id:alternateId,name:'Other links',tees:[{...localTee,id:'unrated',name:'White',rating:null},
    {...localTee,id:'black',name:'Black'}, {...localTee,id:'bad-index',name:'Invalid',holes:Array(18).fill({hole_number:1,stroke_index:1})},
    {...courses[0].tees[0],id:'wrong-course',name:'White'}] };
  const {page,calls}=await open(t,{catalog:[...courses,alternate]});
  assert.deepEqual(calls.toSorted(),['get_pair_scramble_cards','is_tournament_admin','legacy_editions','tournaments']);
  await page.getByRole('button',{name:'New match'}).click();
  const form=page.locator('[data-pair-plan]');
  await form.locator('[name=course]').selectOption(alternate.id);
  await expect(form.locator('[name=tee]')).toHaveValue('');
  assert.deepEqual(await form.locator('[name=tee] option').evaluateAll(o=>o.map(x=>x.value)),['','black']);
  await form.locator('[name=course]').selectOption(f.tee.course_id);
  await expect(form.locator('[name=tee]')).toHaveValue(f.tee.id);
  await expect(form.locator('[name=tieRule]')).toHaveValue('');
  await form.locator('[name=matchName]').fill('Morning group');
  for (const [name,id] of Object.entries({blue1:f.blue,blue2:f.bluePartner,white1:f.white,white2:f.whitePartner})) {
    await form.locator(`[name=${name}]`).selectOption(id);
  }
  assert.equal(await form.locator(`[name=blue2] option[value="${f.blue}"]`).isEnabled(),false);
  assert.equal(await form.locator(`[name=white1] option[value="${f.blue}"]`).count(),0);
  await form.locator('[name=tieRule]').selectOption('split');
  assert.equal(await form.evaluate(f=>f.checkValidity()),false);
  await form.locator('[name=teeConfirmed]').check();
  await form.getByRole('button',{name:'Save match'}).click();
  await expect(page.locator('[data-pair-card]')).toContainText('Morning group');
  const [{id,name,blue_handicap:b,white_handicap:w,confirmed_by:admin}] = (await f.db.query("select * from public.pair_scramble_matches where name='Morning group'")).rows;
  assert.deepEqual([name,b,w,admin],['Morning group',5,0,f.admin]);
  await page.getByRole('button',{name:'Edit setup'}).click();
  await expect(form.locator('[name=blue2]')).toHaveValue(f.bluePartner);
  await expect(form.locator('[name=tee]')).toHaveValue(f.tee.id);
  await form.getByRole('button',{name:'Cancel'}).click();
  assert.equal((await f.db.query('select count(*)::int as c from public.pair_scramble_nines where match_id=$1',[id])).rows[0].c,2);
});

async function seedCard(name) {
  const id=crypto.randomUUID();
  await f.as(f.admin,'select public.save_pair_scramble_match($1,$2,0,$3,$4,$5,$6,$7,$8,true)',
    [f.tournament,id,name,f.tee.course_id,f.tee.id,[f.blue,f.bluePartner],[f.white,f.whitePartner],'split']);
  return id;
}
const choose = (page,id) => page.locator('[name=match]').selectOption(id);
const enter = async (page,gross) => {
  const form=page.locator('[data-pair-entry]');
  await form.locator('[name=gross]').fill(String(gross));
  await form.getByRole('button',{name:'Save team gross'}).click();
  await expect(page.locator('[data-pair-status]')).toContainText('Gross saved');
};

test('Home opens the exact assigned pair and checklist opens the exact nine; a draft gross is never replaced',async t=>{
  const first=await seedCard('Early slot'), second=await seedCard('Later slot');
  const {page,calls,start}=await open(t,{actor:f.blue,mode:'member'});
  async function target(id,nine,send,edition=f.tournament) {
    await page.evaluate(({id,nine,send,edition})=>{const host=document.querySelector('#host');
      Object.assign(host.dataset,{flowEdition:edition,flowPair:id});if(nine)host.dataset.flowNine=String(nine);else delete host.dataset.flowNine;
      if(send)host.dispatchEvent(new CustomEvent('hereford:pair-target'));},{id,nine,send,edition});
  }
  await target(second,2,false);await start();
  await expect(page.locator('[data-pair-card]')).toHaveAttribute('data-pair-card',second,{timeout:1500});
  await expect(page.locator('[data-pair-action=nine-2]')).toHaveAttribute('aria-pressed','true');
  await page.locator('[data-pair-entry] [name=gross]').fill('5');
  await target(first,1,true);await expect(page.locator('[data-pair-entry] [name=gross]')).toHaveValue('5');
  await expect(page.locator('[data-pair-card]')).toHaveAttribute('data-pair-card',second);
  await expect(page.locator('[data-pair-status]')).toContainText(/unsaved/i);
  await page.locator('[data-pair-entry] [name=gross]').fill('');await target(first,1,true);
  await expect(page.locator('[data-pair-card]')).toHaveAttribute('data-pair-card',first);
  await target(second,2,true,crypto.randomUUID());await expect(page.locator('[data-pair-card]')).toHaveCount(0);
  assert.ok(!calls.includes('submit_pair_scramble_gross'));
});

test('a checklist link requires current organizer access and the exact nine to exist; a member link requires a place on that card',async t=>{
  const id=await seedCard('Named Friday card');
  for(const [actor,mode,missingNine] of [[f.blue,'admin',false],[f.admin,'member',false],[f.blue,'member',true]]) {
    const {page,start,calls}=await open(t,{actor,mode,intercept:(name,args,rows)=>{
      if(missingNine && name==='get_pair_scramble_cards')return {data:rows[0].value.map(c=>c.id===id?{...c,nines:c.nines.filter(n=>n.nine===1)}:c)};
    }});
    await page.evaluate(({edition,id})=>Object.assign(document.querySelector('#host').dataset,{flowEdition:edition,flowPair:id,flowNine:'2'}),{edition:f.tournament,id});
    await start();await expect(page.locator('[data-pair-card]')).toHaveCount(0,{timeout:1600});
    await expect(page.locator('[data-pair-status]')).toContainText(/not available/i);
    assert.ok(!calls.includes('submit_pair_scramble_gross'));
  }
});

test('player prints all 18 pre-play allocations without portal controls, then partners hand off the shared card in Chrome', async t=>{
  const id=await seedCard('Print and play');
  const blue=await open(t,{actor:f.blue,mode:'member'}); await choose(blue.page,id);
  const card=blue.page.locator('[data-pair-card]');
  await expect(card).toContainText('River <North> & Jamie');
  await expect(card).toContainText('Blue receives 5');
  assert.equal(await card.locator('[data-pair-action=edit-score]').count(),0);
  const popup=blue.page.waitForEvent('popup',{timeout:3500});
  await card.getByRole('button',{name:'Print stroke sheet'}).click({timeout:3000});
  const sheet=await popup;
  await expect(sheet.locator('[data-pair-sheet]')).toContainText('Print and play');
  const printed=await sheet.locator('tbody tr[data-hole]').evaluateAll(rs=>rs.map(r=>[+r.dataset.hole,...[...r.cells].slice(2,5).map(c=>+c.textContent)]));
  assert.deepEqual(printed,Array.from({length:18},(_,i)=>[i+1,i+1,i<5?1:0,0]));
  await sheet.emulateMedia({media:'print'});
  assert.equal(await sheet.locator('button:visible,input,select').count(),0);
  // Chrome has already started its own print job. Exercise PDF output on the exact generated document, not a second job on that window.
  const pdfPage=await blue.page.context().newPage();
  await pdfPage.setContent(await sheet.content());
  assert.equal((await pdfPage.pdf({format:'Letter'})).subarray(0,4).toString(),'%PDF');
  await pdfPage.close(); await sheet.close();
  await enter(blue.page,4);
  await expect(card.locator('[data-pair-hole="1"]')).toContainText('4');
  assert.equal(await card.locator('[data-pair-entry]').count(),0,'the second Blue partner cannot overwrite a submitted score');
  const partner=await open(t,{actor:f.bluePartner,mode:'member'}); await choose(partner.page,id);
  await expect(partner.page.locator('[data-pair-card]')).toContainText('Waiting for White');
  const white=await open(t,{actor:f.white,mode:'member'}); await choose(white.page,id); await enter(white.page,4);
  await partner.page.getByRole('button',{name:'Refresh cards'}).click();
  await expect(partner.page.locator('[data-pair-hole="1"] [data-pair-result]')).toHaveText('Blue');
  await expect(partner.page.locator('[data-pair-entry]')).toContainText('Hole 2');
  await enter(partner.page,5);
  await partner.page.reload(); await partner.start(); await choose(partner.page,id);
  await expect(partner.page.locator('[data-pair-hole="2"]')).toContainText('5');
  await partner.page.getByRole('button',{name:'Back 9',exact:true}).click();
  await expect(partner.page.locator('[data-pair-entry]')).toContainText('Hole 10');
  assert.equal(await partner.page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  assert.deepEqual((await f.db.query('select side,hole,gross,submitted_by from public.pair_scramble_scores where match_id=$1 order by hole,side',[id])).rows,
    [{side:'cardinal',hole:1,gross:4,submitted_by:f.blue},{side:'silver',hole:1,gross:4,submitted_by:f.white},{side:'cardinal',hole:2,gross:5,submitted_by:f.bluePartner}]);
});

const seedScore = async (id,who,side,gross) => (await f.as(who,'select * from public.submit_pair_scramble_gross($1,$2,1,$3,1,$4)',[f.tournament,id,side,gross]))[0];
test('refresh removes demoted setup, correction and history controls; an open correction rechecks before writing',async t=>{
  const id=await seedCard('Role change');
  const role=value=>f.db.query('update public.tournament_memberships set role=$3 where tournament_id=$1 and user_id=$2',[f.tournament,f.blue,value]);
  await role('admin'); t.after(()=>role('player'));
  const {page,calls}=await open(t,{actor:f.blue}); await choose(page,id);
  const editPlan=page.getByRole('button',{name:'Edit setup'}), refresh=page.getByRole('button',{name:'Refresh cards'});
  await expect(editPlan).toBeVisible(); await role('player'); await refresh.click(); await expect(editPlan).toHaveCount(0);
  await expect(page.locator('[data-pair-status]')).toContainText('Only an administrator');
  await expect(page.locator('[data-pair-history]')).toHaveCount(0); await expect(page.locator('[data-pair-card]')).toContainText('Role change');
  const score=await seedScore(id,f.blue,'cardinal',4); await role('admin'); await refresh.click();
  const edit=page.getByRole('button',{name:'Edit Blue hole 1'}); await edit.click();
  const form=page.locator('[data-pair-edit]'); await form.locator('[name=correctedGross]').fill('5'); await form.locator('[name=reason]').fill('Checked the card');
  await role('player'); await form.getByRole('button',{name:'Save correction'}).click();
  await expect(edit).toHaveCount(0); await expect(form).toHaveCount(0); await expect(page.locator('[data-pair-action=new]')).toHaveCount(0);
  assert.ok(!calls.includes('correct_pair_scramble_gross')); assert.deepEqual(await f.as(f.blue,'select gross,revision from public.pair_scramble_scores where id=$1',[score.id]),[{gross:4,revision:1}]);
  await role('admin'); await refresh.click(); const history=page.locator('[data-pair-history]');
  await history.locator('summary').click(); await expect(history).toContainText('No corrections.'); await history.locator('summary').click();
  await role('player'); await history.locator('summary').click(); await expect(history).toHaveCount(0, {timeout: 1500});
});

test('an organizer edits the keyed saved row with a reason; the real card and lazy audit show its recalculated result',async t=>{
  const id=await seedCard('Correction fixture'); const score=await seedScore(id,f.blue,'cardinal',4); await seedScore(id,f.white,'silver',4);
  const {page,calls}=await open(t); await choose(page,id);
  assert.equal(calls.includes('pair_scramble_audit'),false);
  await expect(page.locator('[data-pair-hole="1"] [data-pair-result]')).toHaveText('Blue');
  assert.equal(await page.getByRole('button',{name:'Edit setup'}).count(),0);
  await page.getByRole('button',{name:'Edit Blue hole 1'}).click({timeout:3000});
  const form=page.locator(`[data-pair-edit="${score.id}"]`);
  await expect(form.locator('[name=correctedGross]')).toHaveValue('4');
  assert.equal(await form.evaluate(f=>f.checkValidity()),false);
  await form.locator('[name=correctedGross]').fill('6'); await form.locator('[name=reason]').fill('Checked <both> cards');
  await form.getByRole('button',{name:'Save correction'}).click();
  await expect(page.locator('[data-pair-status]')).toContainText('Correction saved');
  await expect(page.locator('[data-pair-hole="1"] [data-pair-result]')).toHaveText('White');
  await page.locator('[data-pair-history] summary').click();
  await expect(page.locator('[data-pair-history]')).toContainText('Checked <both> cards');
  assert.deepEqual((await f.as(f.admin,'select score_id,changed_by,old_gross,new_gross,reason from public.pair_scramble_audit where match_id=$1',[id])),
    [{score_id:score.id,changed_by:f.admin,old_gross:4,new_gross:6,reason:'Checked <both> cards'}]);
});

test('a lost receipt cannot resubmit a correction even after closing the editor; manual refresh recovers the committed row',async t=>{
  const id=await seedCard('Lost reply'); const s=await seedScore(id,f.blue,'cardinal',3);
  const {page,calls}=await open(t,{intercept:name=>name==='correct_pair_scramble_gross'?{error:{message:'Offline'},data:null}:null});
  await choose(page,id); const edit=page.getByRole('button',{name:'Edit Blue hole 1'}); await edit.click({timeout:3000});
  const form=page.locator('[data-pair-edit]'); await form.locator('[name=correctedGross]').fill('5');
  await form.locator('[name=reason]').fill('Printed score verified'); await form.getByRole('button',{name:'Save correction'}).click();
  await expect(page.locator('[data-pair-status]')).toContainText('may have saved');
  await form.getByRole('button',{name:'Cancel'}).click(); await edit.click();
  await expect(form.getByRole('button',{name:'Save correction'})).toBeDisabled();
  assert.equal(calls.filter(n=>n==='correct_pair_scramble_gross').length,1);
  await page.getByRole('button',{name:'Refresh cards'}).click(); await edit.click();
  await expect(form.locator('[name=correctedGross]')).toHaveValue('5');
  assert.deepEqual(await f.as(f.admin,'select old_gross,new_gross from public.pair_scramble_audit where score_id=$1',[s.id]),[{old_gross:3,new_gross:5}]);
});

test('hidden and aborted hosts do not load; a compact course catalog fetches holes only when setup opens',async t=>{
  const hidden=await open(t,{visible:false});assert.deepEqual(hidden.calls,[]);
  await hidden.page.evaluate(()=>{window.pairAbort.abort();window.pairVisible=true;window.dispatchEvent(new Event('focus'));});
  assert.deepEqual(hidden.calls,[]);
  const compact=courses.map(c=>({...c,tees:c.tees.map(({holes,...t})=>t)}));
  const {page,calls}=await open(t,{catalog:compact});assert.ok(!calls.includes('tees'));
  await page.getByRole('button',{name:'New match'}).click();await expect(page.locator('[name=tee]')).toHaveValue(f.tee.id);
  assert.equal(calls.filter(n=>n==='tees').length,1);
  await page.evaluate(()=>window.pairAbort.abort());
  assert.equal(await page.locator('#host').innerText(),'','aborting the auth/tournament scope must remove the old private controls and roster');
});

test('four ordinary players finish the Blue net reversal and a split back nine in Chrome without entering holes 8 or 9',async t=>{
  const id=await seedCard('Two independent nines');
  const pages=await Promise.all([f.blue,f.white,f.bluePartner,f.whitePartner].map(actor=>open(t,{actor,mode:'member'})));
  for(const {page} of pages) await choose(page,id);
  const expected=[];
  for(const h of [1,2,3,4,5,6,7,10,11,12,13,14,15,16,17,18]) {
    for(const [index,side,gross] of [[h%2?0:2,'cardinal',4],[h%2?3:1,'silver',[4,5].includes(h)?3:4]]) {
      const {page}=pages[index]; await page.getByRole('button',{name:'Refresh cards'}).click();
      await expect(page.locator('[data-pair-entry]')).toContainText(`Hole ${h} ·`);
      await enter(page,gross); expected.push([h,side,gross,[f.blue,f.white,f.bluePartner,f.whitePartner][index]]);
    }
  }
  const {page}=pages[0]; await page.reload();await pages[0].start();await choose(page,id);
  await expect(page.locator('[data-pair-card]')).toContainText('Front 9: Blue wins 3 & 2');
  await expect(page.locator('[data-pair-card]')).toContainText('Back 9: Nine halved - half a point each');
  assert.equal(await page.locator('[data-pair-entry], [data-pair-action=edit-score]').count(),0);
  await expect(page.locator('[data-pair-hole="8"] [data-pair-result]')).toHaveText('Not played');
  const persisted=await f.as(f.blue,'select hole,side,gross,submitted_by from public.pair_scramble_scores where match_id=$1 order by hole,side',[id]);
  assert.deepEqual(persisted.map(r=>[r.hole,r.side,r.gross,r.submitted_by]),expected);
  const awards=await f.as(f.blue,`select r.* from public.pair_scramble_cup_rows r join public.pair_scramble_nines n on n.id=r.source_id
    where n.match_id=$1 order by n.nine`,[id]);
  assert.equal(new Set(awards.map(r=>r.source_id)).size,2);
  assert.deepEqual(awards.map(r=>[Number(r.blue_points),Number(r.white_points)]),[[1,0],[0.5,0.5]]);
});
