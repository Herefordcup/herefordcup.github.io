import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';

// Synthetic players and catalogs only. Chrome requests are fulfilled from this checkout;
// the two organizer components get an in-memory transport, never a service client.
const origin = 'http://127.0.0.1';
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const cup = {id:uuid(1), slug:'hereford-cup-2027', edition_year:2027, status:'open', starts_on:'2027-03-18', ends_on:'2027-03-21'};
const other = {...cup, id:uuid(2), slug:'other-club-2027'};
const players = ['Blue One','Blue Two','White One','White Two'].map((name,i)=>({id:uuid(10+i),name,team:i<2?'cardinal':'silver',handicap:i}));
const holes = Array.from({length:18},(_,i)=>({hole_number:i+1,stroke_index:i+1,par:4}));
function venue(n, name=`Pinehurst No. ${n}`) {
  const id=uuid(n+20);
  const tees=['White','Gold','Blue','Blue / White','Off White','White'].map((name,i)=>({
    id:uuid(100*n+i),course_id:id,name,rating_category:'M',rating:71,slope:123,holes,
  }));
  tees.at(-1).holes=holes.slice(1); // Not an eligible second White.
  return {id,name,active:true,available_from:null,unavailable_until:null,tees};
}
const catalog=[venue(3),venue(4),venue(5,'Other links')];
const compact = rows => rows.map(c=>({...c,tees:c.tees.map(({holes,...tee})=>tee)}));
let browser;
before(async()=>{browser=await chromium.launch({channel:'chrome'});});
after(async()=>{await browser?.close();});
async function open(t,{tool='friday',tournament=cup,courses=catalog,readTees,sheet=null,existing=null,audit=[]}={}) {
  const page=await browser.newPage({serviceWorkers:'block'});
  t.after(()=>page.close());
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  t.after(()=>assert.deepEqual(errors,[]));
  await page.route('**/*',async route=>{
    const u=new URL(route.request().url());
    if(u.origin!==origin) return route.abort();
    if(u.pathname==='/') return route.fulfill({contentType:'text/html',body:'<!doctype html><link rel="icon" href="data:,"><main></main>'});
    if(!/^\/src\/(friday-tee-sheet(?:-[a-z-]+)?|pair-scramble(?:-[a-z-]+)?|admin-helpers|cup-2027-rules)\.js$/.test(u.pathname)) return route.abort();
    return route.fulfill({contentType:'text/javascript',body:await readFile(new URL('..'+u.pathname,import.meta.url))});
  });
  await page.exposeFunction('lookupTees',async id=>{
    assert.ok(readTees,'unexpected lazy catalog read');
    return {data:await readTees(id)};
  });
  await page.goto(origin);
  await page.evaluate(async({tool,tournament,courses,players,sheet,existing,audit})=>{
    window.writes=[];
    const client={
      async rpc(name,args) {
        if(name==='get_pair_scramble_cards' && args.p_tournament_id===tournament.id) return {data:[existing]};
        if(args.target_tournament_id!==tournament.id) throw Error('Wrong edition');
        if(name==='get_friday_tee_sheet') return {data:{tournament_id:tournament.id,sheet}};
        if(name==='is_tournament_admin') return {data:true};
        if(name==='get_captain_draft') return {data:{tournament_id:tournament.id,version:2,status:'complete',writable:true,roster:players,
          entries:players.map(p=>({id:p.id,name:p.name,side:p.team}))}};
        window.writes.push({name,args}); throw Error('Unexpected publication');
      },
      from(table) {
        if(table==='tournaments' || table==='legacy_editions') return {select(){return this;},eq(key,id){
          if(id!==tournament.id) throw Error('Wrong edition'); return this;},maybeSingle(){return {data:table==='tournaments'?tournament:null};}};
        if(table==='pair_scramble_audit') return {select(){return this;},eq(key,id){
          if(key!=='match_id' || id!==existing.id) throw Error('Wrong audit target');return this;},order(){return this;},range(){return {data:audit};}};
        if(table!=='tees') throw Error('Wrong table');
        return {select(){return this;},eq(key,id){if(key!=='course_id') throw Error('Wrong filter'); return window.lookupTees(id);}};
      },
    };
    const ctx={tournament,courses,players,client,mode:'admin',userId:players[0].id,isVisible:()=>window.workspaceVisible!==false};
    const main=document.querySelector('main');
    if(tool==='friday') {
      const {mount}=await import('/src/friday-tee-sheet.js'); await mount(main,ctx);
    } else if(tool==='pair-card') {
      const {mount}=await import('/src/pair-scramble.js'); await mount(main,ctx);
    } else {
      const {planForm}=await import('/src/pair-scramble-plan.js');
      main.append(planForm(ctx,existing,args=>window.writes.push(args),()=>{}));
    }
  },{tool,tournament,courses,players,sheet,existing,audit});
  return page;
}
const round=(page,kind)=>page.locator(`[data-friday-round="${kind}"]`);
const field=(scope,name)=>scope.locator(`[name="${name}"]`);
const action=(p,key)=>p.locator(`[data-friday-action="${key}"]`);
const choices=loc=>loc.locator('option').evaluateAll(opts=>opts.filter(o=>o.value&&!o.disabled).map(o=>o.value));
const writes=page=>page.evaluate(()=>window.writes);

test('Cup Friday waits for both course catalogs, prefills only the unique rated White, and leaves each round unconfirmed', async t=>{
  const release=new Map();
  const page=await open(t,{courses:compact(catalog),readTees:id=>new Promise(r=>release.set(id,r))});
  for(const [i,kind] of ['texas','pairs'].entries()) {
    const r=round(page,kind);
    await expect(field(r,'course')).toHaveValue(catalog[i].id);
    await expect(field(r,'tee')).toHaveValue('');
    await expect(field(r,'confirmed')).toBeDisabled();
  }
  const time=field(round(page,'texas'),'time').first(); await time.fill('08:15');
  const slot=round(page,'texas').locator('[data-friday-slot=blue-1]').first(); await slot.selectOption(players[0].id);
  await expect.poll(()=>release.size).toBe(2);
  for(const [i,kind] of ['texas','pairs'].entries()) {
    const c=catalog[i], r=round(page,kind); release.get(c.id)(c.tees);
    await expect(field(r,'tee')).toHaveValue(c.tees[0].id);
    assert.deepEqual(await choices(field(r,'tee')),[c.tees[0].id]);
    await expect(field(r,'confirmed')).toBeEnabled(); await expect(field(r,'confirmed')).not.toBeChecked();
    await expect(r).not.toContainText('suggestion');
  }
  await expect(time).toHaveValue('08:15'); await expect(slot).toHaveValue(players[0].id);
  await action(page,'review').click(); await expect(page.locator('[data-friday-issues]')).toContainText('confirm the shared course and tee');
  await expect(action(page,'publish')).toHaveCount(0); assert.deepEqual(await writes(page),[]);
});

test('returning to a retained Friday editor shows its completed tee read without clearing unfinished work',async t=>{
  let release;
  const c=catalog[0], page=await open(t,{courses:[...compact([c]),catalog[1]],readTees:()=>new Promise(r=>{release=r;})});
  const texas=round(page,'texas'), time=field(texas,'time').first(); await time.fill('09:20');
  await expect.poll(()=>Boolean(release)).toBe(true);
  await page.evaluate(()=>{window.workspaceVisible=false; document.querySelector('main').hidden=true;});
  release(c.tees);
  // The host retains its DOM while a different organizer tool is visible.
  await expect(field(texas,'tee')).toHaveValue(c.tees[0].id);
  await page.evaluate(()=>{window.workspaceVisible=true; document.querySelector('main').hidden=false;});
  await expect(time).toHaveValue('09:20'); await expect(field(texas,'confirmed')).not.toBeChecked();
  assert.deepEqual(await writes(page),[]);
});

async function fillLineups(page,kind) {
  const rows=round(page,kind).locator('[data-friday-group]');
  const slots=kind==='texas' ? [[0,1],[2,3]] : [[0,1,2,3]];
  for(const [i,indexes] of slots.entries()) {
    const row=rows.nth(i); await field(row,'time').fill(kind==='texas' ? ['08:00','08:10'][i] : '13:00');
    for(const [j,index] of indexes.entries()) await row.locator('[data-friday-slot]').nth(j).selectOption(players[index].id);
  }
}
test('Cup Friday reviews a four-drive minimum (not a cap) and split nines; review is never publication',async t=>{
  const page=await open(t), texas=round(page,'texas'), pairs=round(page,'pairs');
  const drives=field(texas,'required_tee_shots'), tie=field(pairs,'tie_rule');
  await expect(drives).toHaveValue('4'); await expect(drives).not.toBeEditable();
  await expect(texas).toContainText(/minimum|at least/i);
  await expect(tie).toHaveValue('split'); assert.deepEqual(await choices(tie),['split']);
  for(const kind of ['texas','pairs']) {
    await action(page,`show-${kind}`).click(); await fillLineups(page,kind);
    if(kind==='texas') await field(texas,'confirmed').check();
  }
  await action(page,'review').click(); await expect(page.locator('[data-friday-preview]')).toHaveCount(0);
  await field(pairs,'confirmed').check(); await action(page,'review').click();
  const preview=page.locator('[data-friday-preview]'); await expect(preview).toContainText(/at least 4 selected drives per player/i);
  await expect(preview).toContainText('½ point per side'); await expect(preview).toContainText('Blue: Blue One & Blue Two');
  await expect(preview).toContainText('White: White One & White Two');
  await expect(action(page,'publish')).toBeDisabled(); await field(page,'reviewed').check();
  await expect(action(page,'publish')).toBeEnabled(); await action(page,'edit').click();
  await expect(field(pairs,'time')).toHaveValue('13:00'); assert.deepEqual(await writes(page),[]);
});

test('a same-year non-Cup Friday still chooses tees, drive minimum and no-award nines', async t=>{
  const page=await open(t,{tournament:other});
  for(const [i,kind] of ['texas','pairs'].entries()) {
    await action(page,`show-${kind}`).click(); const r=round(page,kind), c=catalog[i];
    await expect(field(r,'course')).toHaveValue(''); await field(r,'course').selectOption(c.id);
    await expect(field(r,'tee')).toHaveValue(''); await field(r,'tee').selectOption(c.tees[2].id);
    await field(r,'confirmed').check();
    const rule=field(r,kind==='texas'?'required_tee_shots':'tie_rule'); await expect(rule).toHaveValue('');
    if(kind==='texas') await rule.fill('3'); else await rule.selectOption('no_award');
    await fillLineups(page,kind);
  }
  await action(page,'review').click(); const preview=page.locator('[data-friday-preview]');
  for(const text of ['Blue tees','3 selected drives per player','no award']) await expect(preview).toContainText(text);
  assert.deepEqual(await writes(page),[]);
});

test('Friday review rejects stale or ambiguous Cup tee IDs and non-Cup settings even on otherwise complete layouts',async()=>{
  const {reviewSheet}=await import('../src/friday-tee-sheet-model.js');
  const field={issues:[],people:players.map((p,i)=>({...p,side:i<2?'blue':'white'}))};
  const [a,b,c,d]=players.map(p=>p.id);
  const layout={date:'2027-03-19',texas:{course_id:catalog[0].id,tee_id:catalog[0].tees[0].id,confirmed:true,required_tee_shots:'4'},
    pairs:{course_id:catalog[1].id,tee_id:catalog[1].tees[0].id,confirmed:true,tie_rule:'split'},groups:[
      {kind:'texas',time:'08:00',blue:[a,b],white:[]},{kind:'texas',time:'08:10',blue:[],white:[c,d]},
      {kind:'pairs',time:'13:00',blue:[a,b],white:[c,d]}]};
  assert.deepEqual(reviewSheet(layout,field,cup,catalog).issues,[]);
  for(const [change,why] of [
    [(e,cs)=>{e.texas.tee_id=cs[0].tees[1].id;},/White tee/i],[(e,cs)=>{e.pairs.tee_id=cs[1].tees[2].id;},/White tee/i],
    [(e,cs)=>{cs[0].tees[0].name='White / Gold';},/White tee/i],[(e,cs)=>{cs[1].tees.push({...cs[1].tees[0],id:uuid(999),rating_category:'U'});},/White tee/i],
    [e=>{e.texas.required_tee_shots='3';},/four|4/i],[e=>{e.texas.required_tee_shots='5';},/four|4/i],
    [e=>{e.pairs.tie_rule='no_award';},/split/i],
  ]) {
    const edit=structuredClone(layout), courses=structuredClone(catalog); change(edit,courses);
    const result=reviewSheet(edit,field,cup,courses); assert.equal(result.payload,null); assert.match(result.issues.join('\n'),why);
  }
});

const partnerFields=['blue1','blue2','white1','white2'];
async function fillPair(form) {
  await field(form,'matchName').fill('Afternoon four');
  for(const [i,name] of partnerFields.entries()) await field(form,name).selectOption(players[i].id);
}
test('new native Cup pair: No. 4 requires White, another course allows non-Blue, and tie points always split',async t=>{
  let release;
  const [no3,no4,otherLinks]=catalog;
  const page=await open(t,{tool:'pair',courses:[no3,...compact([no4]),otherLinks],readTees:id=>{
    assert.equal(id,no4.id); return new Promise(r=>{release=r;});
  }});
  const form=page.locator('[data-pair-plan]'), tie=field(form,'tieRule'), tee=field(form,'tee'), confirm=field(form,'teeConfirmed');
  await expect(field(form,'course')).toHaveValue(no4.id); await fillPair(form);
  await expect.poll(()=>Boolean(release)).toBe(true); release(no4.tees);
  await expect(tee).toHaveValue(no4.tees[0].id); assert.deepEqual(await choices(tee),[no4.tees[0].id]);
  await expect(tie).toHaveValue('split'); assert.deepEqual(await choices(tie),['split']);
  await expect(confirm).not.toBeChecked(); await confirm.check();
  await field(form,'course').selectOption(otherLinks.id); await expect(confirm).not.toBeChecked();
  assert.deepEqual((await choices(tee)).sort(),[otherLinks.tees[0].id,otherLinks.tees[1].id,otherLinks.tees[4].id]);
  await tee.selectOption(otherLinks.tees[1].id); await form.getByRole('button',{name:'Save match'}).click();
  assert.deepEqual(await writes(page),[]); await confirm.check(); await form.getByRole('button',{name:'Save match'}).click();
  const args=await writes(page); assert.equal(args.length,1);
  assert.deepEqual(args[0],{p_tournament_id:cup.id,p_match_id:args[0].p_match_id,p_expected_version:0,p_name:'Afternoon four',
    p_blue:players.slice(0,2).map(p=>p.id),p_white:players.slice(2).map(p=>p.id),p_course_id:otherLinks.id,
    p_tee_id:otherLinks.tees[1].id,p_tie_rule:'split',p_tee_confirmed:true});
});

test('a same-year non-Cup pair keeps selectable Blue tees and no-award nines',async t=>{
  const page=await open(t,{tool:'pair',tournament:other}), form=page.locator('[data-pair-plan]');
  await expect(field(form,'tieRule')).toHaveValue('');
  await expect(field(form,'tee')).toHaveValue(catalog[1].tees[0].id); await field(form,'tee').selectOption(catalog[1].tees[2].id);
  await fillPair(form); await field(form,'tieRule').selectOption('no_award'); await field(form,'teeConfirmed').check();
  await form.getByRole('button',{name:'Save match'}).click();
  const args=await writes(page); assert.equal(args.length,1); assert.equal(args[0].p_tournament_id,other.id);
  assert.equal(args[0].p_tee_id,catalog[1].tees[2].id); assert.equal(args[0].p_tie_rule,'no_award');
});

test('missing or ambiguous eligible White leaves Friday rounds and No. 4 pair setup unconfirmable',async t=>{
  const courses=structuredClone(catalog);
  courses[0].tees[0].rating=null; courses[1].tees.push({...courses[1].tees[0],id:uuid(999),name:'White Tees',rating_category:'U'});
  const page=await open(t,{courses});
  for(const [i,kind] of ['texas','pairs'].entries()) {
    await action(page,`show-${kind}`).click(); const r=round(page,kind);
    await expect(field(r,'course')).toHaveValue(courses[i].id); await expect(field(r,'tee')).toHaveValue('');
    assert.deepEqual(await choices(field(r,'tee')),[]); await expect(field(r,'confirmed')).toBeDisabled();
    await expect(r).toContainText(kind==='texas' ? /rated White tee/i : /more than one eligible White/i);
  }
  for(const available of [courses[1],{...courses[1],tees:courses[1].tees.filter(t=>t.name!=='White'&&t.name!=='White Tees')}]) {
    const p=await open(t,{tool:'pair',courses:[available]}), form=p.locator('[data-pair-plan]');
    await fillPair(form); await expect(field(form,'tee')).toHaveValue(''); assert.deepEqual(await choices(field(form,'tee')),[]);
    await expect(field(form,'teeConfirmed')).toBeDisabled(); await expect(form).toContainText(/White tee/i);
    await form.getByRole('button',{name:'Save match'}).click(); assert.deepEqual(await writes(p),[]);
  }
  assert.deepEqual(await writes(page),[]);
});

for(const tool of ['friday','pair']) test(`${tool}: a White row without usable holes is not a second eligible White`,async t=>{
  const courses=structuredClone(catalog);
  for(const [i,c] of courses.entries()) {
    c.tees.at(-1).holes=null;
    c.tees.push({...c.tees[0],id:uuid(880+i),holes:[null,...holes.slice(1)]});
  }
  const page=await open(t,{tool,courses:compact(courses),readTees:id=>courses.find(c=>c.id===id).tees});
  const control=field(tool==='friday'?round(page,'texas'):page.locator('[data-pair-plan]'),'tee');
  await expect(control).toHaveValue(courses[tool==='friday'?0:1].tees[0].id);
  assert.deepEqual(await choices(control),[await control.inputValue()]); assert.deepEqual(await writes(page),[]);
});

test('opening saved Cup pair setup keeps even a retired tee ID and a legacy tie decision until explicitly changed',async t=>{
  const c=catalog[1], links=catalog[2], saved={id:uuid(700),name:'Saved pair',course_id:c.id,course_name:c.name,
    tee_id:uuid(701),tee_name:'White',tie_rule:'no_award',plan_version:7,roster:players.map(p=>({user_id:p.id,side:p.team}))};
  const page=await open(t,{tool:'pair',existing:saved}), form=page.locator('[data-pair-plan]');
  const tee=field(form,'tee'), tie=field(form,'tieRule'), course=field(form,'course');
  await expect(tee).toHaveValue(saved.tee_id); await expect(tie).toHaveValue('no_award');
  assert.deepEqual(await choices(tee),[c.tees[0].id]); assert.deepEqual(await choices(tie),['split']);
  await expect(field(form,'teeConfirmed')).toBeDisabled(); await field(form,'matchName').fill('Edited name');
  await course.selectOption(links.id); await course.selectOption(c.id);
  await expect(tee).toHaveValue(saved.tee_id); await expect(field(form,'matchName')).toHaveValue('Edited name');
  await tee.selectOption(c.tees[0].id); await field(form,'teeConfirmed').check();
  await form.getByRole('button',{name:'Save match'}).click(); assert.deepEqual(await writes(page),[]);
  await tie.selectOption('split'); await form.getByRole('button',{name:'Save match'}).click();
  const [args]=await writes(page); assert.equal(args.p_match_id,saved.id); assert.equal(args.p_expected_version,7);
  assert.equal(args.p_name,'Edited name'); assert.equal(args.p_tee_id,c.tees[0].id); assert.equal(args.p_tie_rule,'split');
});

test('already published Cup Friday displays the actual native card IDs, tees, drive minimum and tie decision',async t=>{
  const [a,b,c,d]=players.map(p=>p.id);
  const group=(i,kind,venueIndex,time,blue,white)=>({kind,card_id:uuid(800+i),starts_at:`2027-03-19T${time}:00Z`,
    course_id:catalog[venueIndex].id,course_name:catalog[venueIndex].name,tee_id:catalog[venueIndex].tees[2].id,tee_name:'Blue',blue,white});
  const groups=[group(0,'texas',0,'12:00',[a,b],[]),group(1,'texas',0,'12:10',[],[c,d]),group(2,'pairs',1,'17:00',[a,b],[c,d])];
  const sheet={id:uuid(900),draft_version:5,date:'2027-03-19',groups,
    texas:{course_id:groups[0].course_id,tee_id:groups[0].tee_id,required_tee_shots:2},pairs:{course_id:groups[2].course_id,tee_id:groups[2].tee_id,tie_rule:'no_award'}};
  const page=await open(t,{sheet,courses:[]}), readback=page.locator(`[data-friday-published="${sheet.id}"]`);
  await expect(readback).toContainText('2 selected drives per player'); await expect(readback).toContainText('no award');
  for(const g of groups) await expect(readback.locator(`[data-friday-card="${g.card_id}"]`)).toContainText('Blue tees');
  await expect(page.locator('[data-friday-editor], [data-friday-action=publish]')).toHaveCount(0); assert.deepEqual(await writes(page),[]);
});

test('a settled native pair and its correction history still show the recorded tee and no-award outcome',async t=>{
  const c=catalog[1], card={id:uuid(710),tournament_id:cup.id,name:'Recorded pair',course_id:c.id,course_name:c.name,
    tee_id:c.tees[2].id,tee_name:'Blue',tie_rule:'no_award',plan_version:3,read_only:true,started_at:'2027-03-19T17:00:00Z',
    blue_handicap:0,white_handicap:0,rating:71,rating_par:72,slope:123,roster:players.map(p=>({user_id:p.id,side:p.team,name:p.name,handicap_index:p.handicap,course_handicap:0})),
    nines:[1,2].map(nine=>({id:uuid(710+nine),nine,played:9,settled:true,result_label:'Nine halved - no points awarded'})),
    holes:holes.map(h=>({hole:h.hole_number,stroke_index:h.stroke_index,par:h.par,blue_strokes:0,white_strokes:0,blue_score:{gross:4},white_score:{gross:4},winner:'halved'}))};
  const audit=[{event_sequence:1,hole:9,side:'cardinal',old_gross:5,new_gross:4,reason:'Original card checked',changed_by_name:'Organizer',
    changed_at:'2027-03-19T22:00:00Z',before_nine:{result_label:'White wins 1 Up'},after_nine:{result_label:card.nines[0].result_label}}];
  const page=await open(t,{tool:'pair-card',courses:[],tournament:{...cup,status:'complete'},existing:card,audit});
  const readback=page.locator(`[data-pair-card="${card.id}"]`); await expect(readback).toContainText('Pinehurst No. 4 · Blue tees');
  await expect(readback).toContainText('Tied nine: no points awarded'); await expect(readback).toContainText('Front 9: Nine halved - no points awarded');
  const history=readback.locator(`[data-pair-history="${card.id}"]`); await history.locator('summary').click();
  await expect(history).toContainText('Blue hole 9: 5 → 4'); await expect(history).toContainText('White wins 1 Up → Nine halved - no points awarded');
  await expect(page.locator('[data-pair-plan], [data-pair-action=edit-plan]')).toHaveCount(0); assert.deepEqual(await writes(page),[]);
});
