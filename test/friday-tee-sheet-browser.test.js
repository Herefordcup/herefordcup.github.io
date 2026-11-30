import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { draftFixture } from './fixtures/captain-draft.mjs';
import { chromium, expect } from '@playwright/test';

let browser;
before(async()=>{browser=await chromium.launch({channel:'chrome'});});
after(async()=>{await browser?.close();});
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const origin = 'http://127.0.0.1';
const tournament = {id:uuid(10),status:'open',starts_on:'2027-03-18',ends_on:'2027-03-21'};
const players = ['Blue One','Blue Two','White One','White Two','Outside Draft'].map((name,i)=>({id:uuid(i+1),name,team:i<2?'cardinal':'silver',handicap:i-1}));
const holes = Array.from({length:18},(_,i)=>({hole_number:i+1,stroke_index:i+1,par:4}));
const courses = [3,4].map(n=>({id:uuid(20+n),name:`Pinehurst No. ${n}`,active:true,available_from:null,unavailable_until:null,tees:[
  {id:uuid(30+n),name:'White',rating:71.2,slope:122,par:72,rating_category:'M',holes},
  {id:uuid(40+n),name:'Unrated',rating:null,slope:null,par:72,rating_category:'M',holes}]}));
const draft = {tournament_id:tournament.id,version:3,status:'complete',writable:true,roster:players.map(({id,name,team})=>({id,name,team})),
  entries:players.slice(0,4).map((p,i)=>({id:p.id,name:p.name,side:p.team,is_captain:i%2===0,pick_no:i===1?1:i===3?2:null}))};

// Local component transport. No navigation or RPC is sent to Supabase or another external host.
async function open(t,control={}) {
  const page=await browser.newPage({viewport:{width:375,height:720},timezoneId:'America/Los_Angeles',serviceWorkers:'block'});
  t.after(()=>page.close()); const errors=[],calls=[];
  page.on('console',m=>{if(m.type()==='error') errors.push(m.text());});
  page.on('pageerror',e=>errors.push(e.message)); t.after(()=>assert.deepEqual(errors,[]));
  await page.route('**/*',async route=>{
    const u=new URL(route.request().url());
    if (u.hostname==='fonts.googleapis.com') return route.fulfill({contentType:'text/css',body:''}); // no external font/network
    if (u.origin!==origin) return route.abort();
    if (u.pathname==='/') return route.fulfill({contentType:'text/html',body:'<!doctype html><meta name="viewport" content="width=device-width"><link rel="icon" href="data:,"><link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/portal.css"><link rel="stylesheet" href="/admin.css"><link rel="stylesheet" href="/competition-tools.css"><link rel="stylesheet" href="/friday-tee-sheet.css?v=weekend-flow-1"><main id="host" class="admin-panel"></main>'});
    if (/^\/src\/(friday-tee-sheet[\w-]*|admin-helpers|cup-2027-rules)\.js$/.test(u.pathname) || ['/friday-tee-sheet.css','/competition-tools.css','/styles.css','/admin.css','/portal.css'].includes(u.pathname)) {
      try { return await route.fulfill({contentType:u.pathname.endsWith('.js')?'text/javascript':'text/css',body:await readFile(new URL('..'+u.pathname,import.meta.url))}); }
      catch { return route.fulfill({status:404,body:'Component asset unavailable'}); }
    }
    return route.abort();
  });
  await page.exposeFunction('rpc',async(name,args)=>{
    assert.equal(args.target_tournament_id,control.tournament?.id ?? tournament.id);
    assert.deepEqual(Object.keys(args).sort(), (name==='publish_friday_tee_sheet'?['target_tournament_id','request_id','sheet_payload','draft_version']:['target_tournament_id']).sort());
    calls.push({name,args});
    const custom=await control.intercept?.(name,args); if(custom) return custom;
    switch(name) {
      case 'get_friday_tee_sheet':return {data:{tournament_id:tournament.id,sheet:control.sheet??null}};
      case 'get_captain_draft':return {data:control.draft??draft};
      case 'is_tournament_admin':return {data:control.organizer??true};
      default:throw Error(`Unexpected RPC: ${name}`);
    }
  });
  await page.exposeFunction('getPlayers',()=>control.players??players);
  await page.exposeFunction('readNative',q=>{assert.ok(control.readNative,'Unexpected table read');return control.readNative(q);});
  await page.goto(origin);
  await page.evaluate(async ({tournament,courses,mode,userId})=>{
    const {mount}=await import('/src/friday-tee-sheet.js');
    window.visible=true; window.life=new AbortController();
    window.dispose=await mount(document.querySelector('main'),{tournament,courses,mode,userId,players:await window.getPlayers(),
      refreshPlayers:window.getPlayers,client:{rpc:window.rpc,from(table){const q={table};return {select(cols){q.cols=cols;return this;},eq(col,val){q.eq=[col,val];return this;},in(col,ids){q.in=[col,ids];return this;},then(y,n){return window.readNative(q).then(y,n);}};}},isVisible:()=>window.visible,signal:window.life.signal});
  },{tournament:{...tournament,...control.tournament},courses:control.courses??courses,mode:control.mode??'admin',userId:control.userId??uuid(5)});
  return {page,calls};
}

test('only a verified organizer in an open edition with a finished field gets the builder', async t=>{
  const {page,calls}=await open(t);
  await expect(page.getByRole('heading',{name:'Blue roster'})).toBeVisible();
  await expect(page.getByRole('heading',{name:'White roster'})).toBeVisible();
  await expect(page.getByLabel('Friday date')).toHaveValue('2027-03-19');
  await expect(page.getByText(/Outside Draft/).first()).toBeVisible();
  await expect(page.getByRole('button',{name:'Publish Friday tee sheet'})).toHaveCount(0);
  assert.ok(calls.every(c=>c.name!=='publish_friday_tee_sheet'));
  for(const control of [{organizer:false},{mode:'member'},{draft:{...draft,writable:false}},{tournament:{status:'complete'}},{draft:{...draft,status:'open'}}]) {
    const {page:p}=await open(t,control);
    await expect(p.getByLabel('Friday date')).toHaveCount(0); await expect(p.locator('main')).toContainText(/organizer|published|closed|finish/i);
  }
});

const action=(p,key)=>p.locator(`[data-friday-action="${key}"]`);
const round=(p,k)=>p.locator(`[data-friday-round="${k}"]`);
async function fillRound(page,kind) {
  const r=round(page,kind), isTexas=kind==='texas';
  await action(page,`show-${kind}`).click();
  await r.locator('[name=course]').selectOption(uuid(isTexas?23:24));
  await r.locator('[name=tee]').selectOption(uuid(isTexas?33:34));
  await r.locator('[name=confirmed]').check();
  if (isTexas) await r.locator('[name=required_tee_shots]').fill('4');
  else await r.locator('[name=tie_rule]').selectOption('split');
  const groups=r.locator('[data-friday-group]');
  for (const [i,ids] of (isTexas?[[1,2],[3,4]]:[[1,2,3,4]]).entries()) {
    const g=groups.nth(i); await g.locator('[name=time]').fill(isTexas?['08:00','08:10'][i]:'14:30');
    const slots=g.locator('[data-friday-slot]');
    for (const [j,id] of ids.entries()) await slots.nth(j).selectOption(uuid(id));
  }
}
async function preview(page) { await fillRound(page,'texas'); await fillRound(page,'pairs'); await action(page,'review').click(); }

test('keyboard review shows every group in ET, and going back to edit requires a new review',async t=>{
  const {page,calls}=await open(t); page.setDefaultTimeout(3500);
  await preview(page);
  const sheet=page.locator('[data-friday-preview]'); await expect(sheet).toBeVisible();
  await expect(sheet.locator('[data-friday-row]')).toHaveCount(3);
  for(const name of ['Blue One','Blue Two','White One','White Two','Pinehurst No. 3','Pinehurst No. 4','White','8:00 AM ET','8:10 AM ET','2:30 PM ET','4 selected drives','½']) await expect(sheet).toContainText(name);
  await expect(sheet.locator('[name=time], select')).toHaveCount(0);
  await expect(action(page,'publish')).toBeDisabled();
  await page.getByLabel('I reviewed both Friday rounds').check(); await expect(action(page,'publish')).toBeEnabled();
  await action(page,'edit').focus(); await page.keyboard.press('Enter');
  await expect(sheet).toHaveCount(0); await expect(action(page,'publish')).toHaveCount(0);
  await round(page,'pairs').locator('[name=time]').fill('14:45'); await action(page,'review').click();
  await expect(sheet).toContainText('2:45 PM ET'); await expect(action(page,'publish')).toBeDisabled();
  assert.ok(calls.every(c=>c.name!=='publish_friday_tee_sheet'));
});

// Predetermined readback, not an echo of the form. 047 exposes the request UUID only as sheet.id.
function savedFrom({request_id}) {
  const group=(kind,time,card,blue,white)=>({kind,starts_at:`2027-03-19T${time}:00+00:00`,card_id:uuid(card),
    course_id:uuid(kind==='texas'?23:24),tee_id:uuid(kind==='texas'?33:34),course_name:`Pinehurst No. ${kind==='texas'?3:4}`,tee_name:'White',blue:blue.map(uuid),white:white.map(uuid)});
  return {id:request_id,draft_version:3,date:'2027-03-19',texas:{course_id:uuid(23),tee_id:uuid(33),required_tee_shots:4},
    pairs:{course_id:uuid(24),tee_id:uuid(34),tie_rule:'split'},groups:[group('texas','12:00',60,[1,2],[]),group('texas','12:10',61,[],[3,4]),group('pairs','18:30',62,[1,2],[3,4])]};
}
const pubCount=calls=>calls.filter(c=>c.name==='publish_friday_tee_sheet').length;
async function confirmPublish(page) { await page.getByLabel('I reviewed both Friday rounds').check(); await action(page,'publish').click(); }

test('publishing once disables repeated clicks; fresh readback and replay show the actual immutable native cards',async t=>{
  let release;
  const control={intercept:async(name,args)=>{
    if(name!=='publish_friday_tee_sheet') return;
    await new Promise(resolve=>{release=resolve;});control.sheet=savedFrom(args);
    return {data:{tournament_id:tournament.id,sheet:control.sheet}};
  }};
  const {page,calls}=await open(t,control); await preview(page); await confirmPublish(page);
  await expect.poll(()=>pubCount(calls)).toBe(1);
  await page.evaluate(()=>document.querySelector('[data-friday-action=publish]')?.click());
  release(); const sent=calls.find(c=>c.name==='publish_friday_tee_sheet').args;const sheet=page.locator(`[data-friday-published="${sent.request_id}"]`); await expect(sheet).toBeVisible();
  assert.equal(pubCount(calls),1); assert.equal(calls.at(-1).name,'get_friday_tee_sheet');
  const {args}=calls.find(c=>c.name==='publish_friday_tee_sheet');assert.match(args.request_id,/^[0-9a-f-]{36}$/i);assert.equal(args.draft_version,3);
  assert.deepEqual(args.sheet_payload.groups.map(g=>g.starts_at),['2027-03-19T12:00:00.000Z','2027-03-19T12:10:00.000Z','2027-03-19T18:30:00.000Z']);
  await expect(page.getByRole('status')).toContainText(/verified/i);
  for(const id of [60,61,62]) await expect(sheet.locator(`[data-friday-card="${uuid(id)}"]`)).toBeVisible();
  const {page:again,calls:replay}=await open(t,control); await expect(again.locator('[data-friday-published]')).toContainText('White Two');
  await expect(again.locator('[data-friday-editor], [data-friday-action=publish]')).toHaveCount(0);assert.equal(pubCount(replay),0);
});

test('an unreported index blocks setup and links to that roster row; a reported scratch 0 does not',async t=>{
  const control={players:players.map((p,i)=>({...p,handicap:i===0?null:i===1?0:p.handicap}))};
  const {page,calls}=await open(t,control);
  await expect(page.locator('main')).toContainText('Blue One needs a handicap index');
  const link=page.getByRole('link',{name:/Blue One.*roster|roster.*Blue One/});
  await expect(link).toHaveAttribute('href',`admin.html?tool=roster&edition=${tournament.id}&member=${uuid(1)}`);
  await expect(page.locator('main')).not.toContainText('Blue Two needs a handicap index');
  await expect(page.locator('[data-friday-editor]')).toHaveCount(0);assert.equal(pubCount(calls),0);
});

test('phone and desktop keep keyboard controls reachable and make both team rosters scannable',async t=>{
  const {page}=await open(t); const r=round(page,'texas');
  for(const [width,height] of [[320,568],[740,360],[1150,770]]) {
    await page.setViewportSize({width,height});
    const dimensions=await page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth,
      picks:[...document.querySelectorAll('[data-friday-slot]')].filter(e=>e.checkVisibility()).map(e=>e.getBoundingClientRect().height),
      cols:getComputedStyle(document.querySelector('.friday-rosters')).gridTemplateColumns.split(' ').length}));
    assert.ok(dimensions.scroll<=dimensions.width);assert.ok(dimensions.picks.every(h=>h>=44));
    if(width>740) assert.equal(dimensions.cols,2);
  }
  await expect(r).toBeVisible(); await expect(round(page,'pairs')).toBeHidden();
  await action(page,'show-pairs').focus(); await page.keyboard.press('Space'); await expect(round(page,'pairs')).toBeVisible();
  await expect(action(page,'show-pairs')).toBeFocused(); await expect(r).toBeHidden();
});

test('lost acknowledgement plus failed readback locks writes; Refresh reconciles only the exact saved request',async t=>{
  const control={failRead:false,intercept:async(name,args)=>{
    if(name==='publish_friday_tee_sheet') {control.committed=savedFrom(args);control.failRead=true;return {error:{message:'Connection closed after dispatch'}};}
    if(name==='get_friday_tee_sheet' && control.failRead) return {error:{message:'Read unavailable'}};
  }};
  const {page,calls}=await open(t,control); await preview(page); await confirmPublish(page);
  await expect(page.getByRole('status')).toContainText('Read unavailable');await expect(action(page,'publish')).toHaveCount(0);
  const afterFailure=calls.length;control.failRead=false;await action(page,'refresh').click();
  await expect(page.getByRole('status')).toContainText('No saved sheet'); await expect(page.locator('[data-friday-editor]')).toHaveCount(0);
  control.sheet=control.committed;await action(page,'refresh').click();
  await expect(page.locator('[data-friday-published]')).toContainText('8:00 AM ET'); await expect(page.getByRole('status')).toContainText('verified against');
  assert.deepEqual(calls.slice(afterFailure).map(c=>c.name),['get_friday_tee_sheet','get_friday_tee_sheet']);assert.equal(pubCount(calls),1);
});

test('a conflicting saved sheet is displayed as saved, never reported as the reviewed publication',async t=>{
  const control={intercept:async(name,args)=>{
    if(name==='publish_friday_tee_sheet') {control.sheet=savedFrom(args);control.sheet.pairs.tie_rule='no_award';return {error:{message:'Reply lost'}};}
  }};
  const {page,calls}=await open(t,control);await preview(page);await confirmPublish(page);
  await expect(page.getByRole('status')).toContainText('does not match');await expect(page.locator('[data-friday-published]')).toContainText('no award');
  await expect(action(page,'publish')).toHaveCount(0);assert.equal(pubCount(calls),1);
});

test('a lost reply and an identical sheet with another 047 request ID never confirm this publication',async t=>{
  const control={intercept:async(name,args)=>{
    if(name!=='publish_friday_tee_sheet') return;
    control.sheet=savedFrom({...args,request_id:uuid(987)});return {error:{message:'Reply lost'}};
  }};
  const {page,calls}=await open(t,control);await preview(page);await confirmPublish(page);
  await expect(page.locator(`[data-friday-published="${uuid(987)}"]`)).toContainText('Pinehurst No. 3');
  await expect(page.getByRole('status')).toContainText(/another (request|confirmation)/i);
  await expect(page.getByRole('status')).not.toContainText('verified against');assert.equal(pubCount(calls),1);
});

test('a received but inconsistent native receipt is not silently discarded as a lost reply',async t=>{
  const control={intercept:async(name,args)=>{
    if(name!=='publish_friday_tee_sheet')return;
    control.sheet=savedFrom(args);const ack=savedFrom(args);delete ack.groups[0].card_id;
    return {data:{tournament_id:tournament.id,sheet:ack}};
  }};
  const {page,calls}=await open(t,control);await preview(page);await confirmPublish(page);
  await expect(page.getByRole('status')).toContainText('does not match');await expect(page.locator('[data-friday-published]')).toBeVisible();assert.equal(pubCount(calls),1);
});

test('every publish rechecks draft version, current active sides, access and tournament closure before any write',async t=>{
  for(const [change,why] of [[c=>{c.draft={...draft,version:4};},'changed'],[c=>{c.players=players.map((p,i)=>i===0?{...p,team:'silver'}:p);},'drafted Blue'],
    [c=>{c.organizer=false;},'Only an organizer'],[c=>{c.draft={...draft,writable:false};},'closed or archived']]) {
    const control={};const {page,calls}=await open(t,control);await preview(page);change(control);await confirmPublish(page);
    await expect(page.locator('main')).toContainText(why);await expect(action(page,'publish')).toHaveCount(0);assert.equal(pubCount(calls),0);
  }
});

test('a database refusal about existing native cards never produces replacements or a retry',async t=>{
  const control={intercept:async name=>name==='publish_friday_tee_sheet'?{error:{code:'P0001',message:'Existing Friday scorecards must not be duplicated'}}:null};
  const {page,calls}=await open(t,control);await preview(page);await confirmPublish(page);
  await expect(page.getByRole('status')).toContainText('Existing Friday scorecards');await expect(action(page,'publish')).toHaveCount(0);
  await action(page,'refresh').click();await expect(action(page,'review')).toBeVisible();await expect(action(page,'publish')).toHaveCount(0);assert.equal(pubCount(calls),1);
});

test('moving one player or a whole lineup uses native controls and does not duplicate its assignments',async t=>{
  const {page,calls}=await open(t);await fillRound(page,'texas');
  const panel=round(page,'texas'), groups=panel.locator('[data-friday-group]');
  await action(page,'add-blue').click();await expect(groups).toHaveCount(3);
  await groups.nth(2).locator('[name=time]').fill('08:00');
  const destination=groups.nth(2).locator('[data-friday-slot=blue-1]');
  await expect(destination.locator(`option[value="${uuid(1)}"]`)).toHaveText(/move from group 1/);
  await destination.selectOption(uuid(1));await expect(destination).toBeFocused();
  await expect(groups.nth(0).locator('[data-friday-slot=blue-1]')).toHaveValue('');
  await expect(destination.locator(`option[value="${uuid(3)}"]`)).toHaveCount(0);
  await groups.nth(0).locator('[data-friday-slot=blue-2]').selectOption('');
  await action(page,'review').click();await expect(page.locator('[data-friday-issues]')).toContainText('Blue Two is not assigned');
  await expect(page.locator('[data-friday-issues]')).toContainText('08:00 ET is already used');
  await groups.nth(2).locator('[name=time]').fill('08:20');await groups.nth(2).locator('[data-friday-action=move-previous]').click();
  await expect(groups.nth(1).locator('[name=time]')).toHaveValue('08:10');await expect(groups.nth(1).locator('[data-friday-slot=blue-1]')).toHaveValue(uuid(1));
  await groups.nth(1).locator('[data-friday-action=remove-group]').click();await expect(groups).toHaveCount(2);assert.equal(pubCount(calls),0);
});


test('an aborted or hidden preflight issues no later draft request and never publishes',async t=>{
  for(const stop of ['abort','hide']) {
    let release,paused=false;const control={intercept:async name=>{
      if(paused && name==='get_friday_tee_sheet') await new Promise(resolve=>{release=resolve;});
    }};
    const {page,calls}=await open(t,control);await preview(page);paused=true;await confirmPublish(page);
    await expect.poll(()=>Boolean(release)).toBe(true);const count=calls.length;
    await page.evaluate(stop=>{if(stop==='abort') window.life.abort();else window.visible=false;},stop);
    release(); await page.waitForFunction(()=>!document.querySelector('[data-friday-action=refresh]')?.disabled);
    if(stop==='abort') await expect(page.locator('main')).toBeEmpty();
    assert.deepEqual(calls.slice(count).map(c=>c.name),[]);assert.equal(pubCount(calls),0);
  }
});

test('all 16 actual draft entries reach review using the migrated No. 3 and No. 4 course catalogs',async t=>{
  // 046 precedes the Friday migration: exercise the genuine draft/authority/catalog, not a surrogate publisher.
  const f=await draftFixture(46);t.after(()=>f.db.close());
  const [blue,white,...pool]=f.golfers;
  await f.db.query('update public.profiles set handicap_index=0 where id=any($1::uuid[])',[f.golfers]);
  await f.as(f.organizer,"select public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating')",[f.tournament,blue,white,pool]);
  for(const [i,id] of pool.entries()) await f.as(i%2?white:blue,'select public.pick_captain_draft($1,$2,$3)',[f.tournament,id,i+1]);
  const people=await f.rows(`select p.id,p.display_name as name,m.team,p.handicap_index as handicap from public.profiles p
    join public.tournament_memberships m on m.user_id=p.id where m.tournament_id=$1 and m.status='active'`,[f.tournament]);
  const catalog=await f.rows(`select c.id,c.name,c.active,c.available_from::text,c.unavailable_until::text,(select jsonb_agg(to_jsonb(t)||jsonb_build_object('holes',
    (select jsonb_agg(to_jsonb(h) order by h.hole_number) from public.holes h where h.tee_id=t.id))) from public.tees t where t.course_id=c.id) as tees
    from public.courses c where c.active and c.name in ('Pinehurst No. 3','Pinehurst No. 4') order by c.name`);
  assert.equal(catalog.length,2);
  const control={userId:f.organizer,tournament:{...tournament,id:f.tournament},players:people,courses:catalog,intercept:async name=>{
    if(name==='get_friday_tee_sheet') return {data:{tournament_id:f.tournament,sheet:null}};
    if(name==='is_tournament_admin') return {data:(await f.as(f.organizer,'select public.is_tournament_admin($1) as allowed',[f.tournament]))[0].allowed};
    if(name==='get_captain_draft') return {data:await f.read(f.organizer)};
    throw Error('Preview must never publish');
  }};
  const {page,calls}=await open(t,control);await expect(page.locator('[data-friday-roster=blue] li')).toHaveCount(8);
  await expect(page.locator('[data-friday-roster=white] li')).toHaveCount(8);
  for(const [k,kind] of ['texas','pairs'].entries()) {
    await action(page,`show-${kind}`).click();const r=round(page,kind), c=catalog[k];
    await expect(r.locator('[name=course]')).toHaveValue('');
    await expect(r.locator(`[name=course] option[value="${c.id}"]`)).toContainText(c.name);
    await expect(r.locator('[name=course] option')).toHaveCount(2); // placeholder + this round's exact course
    await r.locator('[name=course]').selectOption(c.id);await expect(r.locator('[name=tee]')).toHaveValue('');
    await r.locator('[name=tee]').selectOption(c.tees.find(t=>t.name==='White'&&t.rating_category==='M').id);
    await expect(r.locator('[name=confirmed]')).not.toBeChecked();await r.locator('[name=confirmed]').check();
    if(kind==='texas') await r.locator('[name=required_tee_shots]').fill('3');else await r.locator('[name=tie_rule]').selectOption('no_award');
    const gs=r.locator('[data-friday-group]');await expect(gs).toHaveCount(4);
    const used={blue:0,white:0}, bySide={blue:f.golfers.filter((_,i)=>!(i%2)),white:f.golfers.filter((_,i)=>i%2)};
    for(let i=0;i<4;i++) {
      const g=gs.nth(i);await g.locator('[name=time]').fill(`${k?'14':'08'}:${['00','10','20','30'][i]}`);
      for(const slot of await g.locator('[data-friday-slot]').all()) {const side=(await slot.getAttribute('data-friday-slot')).split('-')[0];await slot.selectOption(bySide[side][used[side]++]);}
    }
  }
  await action(page,'review').click();const doc=page.locator('[data-friday-preview]');await expect(doc.locator('[data-friday-row]')).toHaveCount(8);
  for(const {name,id} of people.filter(p=>f.golfers.includes(p.id))) {
    const occurrences=await doc.locator('[data-friday-row] p').allTextContents();
    assert.equal(occurrences.filter(text=>text.replace(/^(Blue|White): /,'').split(' & ').includes(name)).length,2,`two tee times for ${id}`);
  }
  assert.equal(pubCount(calls),0);assert.equal((await f.rows('select count(*)::int as n from public.matches where tournament_id=$1',[f.tournament]))[0].n,0);
  if(process.env.FRIDAY_UI_ARTIFACTS==='1') {
    const dir=new URL('../test-results/friday-tee-sheet/',import.meta.url);await mkdir(dir,{recursive:true});
    for(const [name,width,height] of [['phone',375,720],['desktop',1150,770]]) {
      await page.setViewportSize({width,height});await doc.evaluate(e=>e.scrollIntoView({block:'start',behavior:'instant'}));
      await page.screenshot({path:fileURLToPath(new URL(name+'.png',dir))});
    }
  }
});

test('real 047: an early-closed field publishes a White-first morning and a noon pair from Chrome',async t=>{
  const f=await draftFixture(48);t.after(()=>f.db.close()); // Exercise the same checked-in migrations as the site.
  const [b1,w1,b2,w2,unpicked]=f.golfers;
  const [trip]=await f.rows(`update public.tournaments set starts_on='2027-03-18',ends_on='2027-03-21' where id=$1
    returning id,status,starts_on::text,ends_on::text`,[f.tournament]);
  await f.db.query('update public.profiles set handicap_index=0 where id=any($1::uuid[])',[[b1,w1,b2,w2]]);
  await f.as(f.organizer,"select public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating')",[trip.id,b1,w1,[b2,w2,unpicked]]);
  await f.as(b1,'select public.pick_captain_draft($1,$2,1)',[trip.id,b2]);
  await f.as(w1,'select public.pick_captain_draft($1,$2,2)',[trip.id,w2]);
  await f.as(f.organizer,'select public.close_captain_draft($1,3)',[trip.id]);
  await f.as(f.organizer,"select public.set_tournament_member_team($1,$2,'cardinal')",[trip.id,unpicked]);
  const players=await f.rows(`select p.id,p.display_name as name,m.team,p.handicap_index as handicap from public.profiles p
    join public.tournament_memberships m on m.user_id=p.id where m.tournament_id=$1 and m.status='active'`,[trip.id]);
  const catalog=await f.rows(`select c.id,c.name,c.active,c.available_from::text,c.unavailable_until::text,
    (select jsonb_agg(to_jsonb(t)||jsonb_build_object('holes',(select jsonb_agg(to_jsonb(h) order by h.hole_number) from public.holes h where h.tee_id=t.id)))
     from public.tees t where t.course_id=c.id) as tees from public.courses c where c.name in ('Pinehurst No. 3','Pinehurst No. 4') order by c.name`);
  const signatures={get_captain_draft:['target_tournament_id'],is_tournament_admin:['target_tournament_id'],get_friday_tee_sheet:['target_tournament_id'],
    publish_friday_tee_sheet:['target_tournament_id','request_id','draft_version','sheet_payload']};
  const errors=[],opts={tournament:trip,players,courses:catalog};
  async function sql(actor,name,a) {
    const keys=signatures[name];assert.ok(keys);const args=keys.map((k,i)=>`${k} => $${i+1}`).join(',');
    const [{value}]=await f.as(actor,`select public.${name}(${args}) as value`,keys.map(k=>k==='sheet_payload'?JSON.stringify(a[k]):a[k]));return {data:value};
  }
  const {page,calls}=await open(t,{...opts,userId:f.organizer,intercept:async(name,a)=>{
    try {return await sql(f.organizer,name,a);} catch(e) {errors.push(e.message);return {error:{code:e.code,message:e.message}};}
  }});
  const unpickedName=players.find(p=>p.id===unpicked).name;
  await expect(page.locator('[data-friday-unpicked]')).toContainText(unpickedName);
  await expect(page.locator('[data-friday-roster=blue] li')).toHaveCount(2);await expect(page.locator('[data-friday-roster=white] li')).toHaveCount(2);
  await expect(page.locator(`[data-friday-slot] option[value="${unpicked}"]`)).toHaveCount(0);
  const slots=[[[b2,b1],[w2,w1]],[[b1,b2,w1,w2]]], times=[['09:10','08:20'],['12:00']];
  async function build(p) {
    for(const [k,kind] of ['texas','pairs'].entries()) {
      const r=round(p,kind),c=catalog[k];await action(p,`show-${kind}`).click();
      await r.locator('[name=course]').selectOption(c.id);await r.locator('[name=tee]').selectOption(c.tees.find(t=>t.name==='White'&&t.rating_category==='M').id);
      await r.locator('[name=confirmed]').check();if(k) await r.locator('[name=tie_rule]').selectOption('split');else await r.locator('[name=required_tee_shots]').fill('2');
      for(const [i,ids] of slots[k].entries()) {const g=r.locator('[data-friday-group]').nth(i);await g.locator('[name=time]').fill(times[k][i]);
        for(const [j,id] of ids.entries()) await g.locator('[data-friday-slot]').nth(j).selectOption(id);
      }
    }
    await action(p,'review').click();
  }
  // Both organizers see an empty sheet at preflight. Delay one dispatch at the transport, not in SQL.
  let releaseLoser,loserError;const loser=await open(t,{...opts,userId:f.admin,intercept:async(name,a)=>{
    if(name!=='publish_friday_tee_sheet')return sql(f.admin,name,a);
    await new Promise(resolve=>{releaseLoser=resolve;});
    try {await sql(f.admin,name,a);} catch(e) {loserError=e.message;}
    return {error:{message:'Reply lost after dispatch'}};
  }});
  await Promise.all([build(page),build(loser.page)]);const preview=page.locator('[data-friday-preview]');
  await expect(preview.locator('[data-friday-row]').first()).toContainText('8:20 AM ET');
  await expect(preview).not.toContainText(unpickedName);assert.equal(pubCount(calls),0);
  await confirmPublish(loser.page);await expect.poll(()=>Boolean(releaseLoser)).toBe(true);
  try {
    await confirmPublish(page);await expect.poll(()=>pubCount(calls)).toBe(1);
    const sendIndex=calls.findIndex(c=>c.name==='publish_friday_tee_sheet');
    await expect.poll(()=>calls.slice(sendIndex+1).some(c=>c.name==='get_friday_tee_sheet')).toBe(true);assert.deepEqual(errors,[]);
  } finally {releaseLoser();}
  const a=calls.find(c=>c.name==='publish_friday_tee_sheet').args;assert.equal(pubCount(calls),1);assert.equal(a.draft_version,4);
  const saved=page.locator(`[data-friday-published="${a.request_id}"]`);await expect(saved.locator('[data-friday-row]')).toHaveCount(3);
  await expect(page.getByRole('status')).toContainText('verified against');
  await expect(loser.page.getByRole('status')).toContainText('Another request');assert.match(loserError,/already published under a different confirmation/);
  const rejected=loser.calls.find(c=>c.name==='publish_friday_tee_sheet').args;assert.notEqual(rejected.request_id,a.request_id);
  assert.deepEqual(rejected.sheet_payload,a.sheet_payload);assert.equal(pubCount(loser.calls),1);
  await expect(loser.page.locator(`[data-friday-published="${a.request_id}"] [data-friday-card]`)).toHaveCount(3);
  const [receipt]=await f.as(w1,'select public.get_friday_tee_sheet($1) as value',[trip.id]);
  assert.deepEqual(Object.keys(receipt.value.sheet).sort(),['date','draft_version','groups','id','pairs','texas']);
  assert.equal(receipt.value.sheet.id,a.request_id);assert.equal(receipt.value.sheet.draft_version,4);
  const groups=receipt.value.sheet.groups;assert.deepEqual(groups.map(g=>[g.kind,new Date(g.starts_at).toISOString(),g.blue,g.white]),[
    ['texas','2027-03-19T12:20:00.000Z',[],[w2,w1]],['texas','2027-03-19T13:10:00.000Z',[b2,b1],[]],['pairs','2027-03-19T16:00:00.000Z',[b1,b2],[w1,w2]]]);
  const native=await f.rows(`select m.id,array_agg(p.user_id order by p.playing_order) as lineup from public.matches m
    join public.texas_scramble_squads q on q.match_id=m.id join public.texas_scramble_squad_players p on p.squad_id=q.id
    where m.tournament_id=$1 group by m.id,m.starts_at order by m.starts_at`,[trip.id]);
  assert.deepEqual(native,[{id:groups[0].card_id,lineup:[w2,w1]},{id:groups[1].card_id,lineup:[b2,b1]}]);
  const [pair]=await f.rows('select id,roster from public.pair_scramble_matches where tournament_id=$1',[trip.id]);
  assert.equal(pair.id,groups[2].card_id);assert.deepEqual(pair.roster.map(p=>p.user_id),[b1,b2,w1,w2]);
  for(const g of groups) await expect(saved.locator(`[data-friday-card="${g.card_id}"]`)).toBeVisible();
});

test('a malformed 047 projection is neither an empty schedule nor a publication receipt',async t=>{
  for(const key of ['texas','pairs','draft_version']) {
    const sheet=savedFrom({request_id:uuid(731)});delete sheet[key];
    const {page,calls}=await open(t,{sheet});await expect(page.getByRole('status')).toContainText('could not be verified');
    await expect(page.locator('[data-friday-editor], [data-friday-published]')).toHaveCount(0);assert.equal(pubCount(calls),0);
  }
});

test('Chrome restricts each venue by date, refuses bad Texas indexes and explains Eastern half-day errors before publish',async t=>{
  const catalog=structuredClone(courses);catalog[0].available_from='2027-03-26';
  const {page,calls}=await open(t,{courses:catalog,tournament:{ends_on:'2027-03-28'}});
  const date=page.getByLabel('Friday date'), r=round(page,'texas'), course=r.locator('[name=course]');
  await expect(date).toHaveValue('');await date.fill('2027-03-19');await expect(course).toBeDisabled();
  await expect(r).toContainText('Pinehurst No. 3 is not confirmed active and available');
  await date.fill('2027-03-26');await expect(course.locator('option')).toHaveCount(2);
  await fillRound(page,'texas');await fillRound(page,'pairs');await round(page,'pairs').locator('[name=time]').fill('11:59');
  await action(page,'show-texas').click();await r.locator('[name=time]').first().fill('12:00');await action(page,'review').click();
  const issues=page.locator('[data-friday-issues]');await expect(issues).toContainText('before noon');await expect(issues).toContainText('noon or later');
  await expect(page.locator('[data-friday-preview]')).toHaveCount(0);assert.equal(pubCount(calls),0);
  await date.fill('2027-03-19');await expect(course).toHaveValue('');await expect(r.locator('[name=confirmed]')).not.toBeChecked();
  const bad=structuredClone(courses);bad[0].tees[0].holes[0].stroke_index=2;
  const {page:p}=await open(t,{courses:bad});const badRound=round(p,'texas');await badRound.locator('[name=course]').selectOption(bad[0].id);
  await expect(badRound.locator('[name=tee]')).toBeDisabled();await expect(badRound).toContainText('18 distinct stroke indexes');
  const {page:undated}=await open(t,{tournament:{starts_on:null}});await undated.getByLabel('Friday date').fill('2027-03-19');
  await expect(round(undated,'texas').locator('[name=course]')).toBeDisabled();await expect(round(undated,'texas')).toContainText('trip start and end dates');
});

test('a late compact-catalog lookup cannot resurrect a cleared course or confirm its tee',async t=>{
  let release;
  const control={courses:[{...courses[0],tees:courses[0].tees.map(({holes,...compact})=>compact)},courses[1]],readNative:async q=>{
    assert.equal(q.table,'tees');assert.deepEqual(q.eq,['course_id',courses[0].id]);
    await new Promise(resolve=>{release=resolve;});return {data:courses[0].tees.map(t=>({...t,course_id:courses[0].id}))};
  }};
  const {page,calls}=await open(t,control);const panel=round(page,'texas'), course=panel.locator('[name=course]'), tee=panel.locator('[name=tee]');
  await course.selectOption(courses[0].id);await expect.poll(()=>Boolean(release)).toBe(true);
  await course.selectOption('');release();await expect(tee).toBeDisabled();
  await expect(tee).toHaveValue('');await expect(panel.locator('[name=confirmed]')).not.toBeChecked();
  await course.selectOption(courses[0].id);await expect(tee).toHaveValue('');
  await expect(tee.locator(`option[value="${courses[0].tees[0].id}"]`)).toHaveCount(1);assert.equal(pubCount(calls),0);
});
