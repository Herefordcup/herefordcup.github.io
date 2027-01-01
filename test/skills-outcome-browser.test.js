import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { before, after, test } from 'node:test';
import { chromium, expect } from '@playwright/test';

// Real Chrome/DOM; only this loopback origin and the two shipped modules are served.
// Transport snapshots are supplied independently of the payload under test.
const origin = 'http://127.0.0.1';
const uuid = n => `55000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const trip = { id:uuid(1), slug:'hereford-cup-2027', edition_year:2027, status:'live' };
const golfers = [
  { id:uuid(2), name:'Ali Green', team:'cardinal', status:'active' },
  { id:uuid(3), name:'Bea Park', team:'silver', status:'active' },
  { id:uuid(4), name:'Cam Bay', team:'silver' }, // The real host prefilters active rows and omits status.
  { id:uuid(5), name:'Dev Lane', team:null, status:'active' },
  { id:uuid(6), name:'Pending Golfer', team:'cardinal', status:'pending' },
];
const [ali, bea, cam, dev, pending] = golfers;
const eventId = uuid(10), organizer = uuid(11);
const snapshot = (contests=[], extra={}) => ({ tournament_id:trip.id, editable:true, outcome_entry:true, contests, ...extra });
const event = (extra={}) => ({ id:eventId, tournament_id:trip.id, kind:'long_drive', state:'running', revision:1, entries:[], podium:[], counts_for_cup:null, decision_note:null, ...extra });
const place = (n, golfer, points) => ({ event_id:eventId, tournament_id:trip.id, place:n, player_id:golfer.id, display_name:golfer.name, side:golfer.team, points });
const result = (podium, extra={}) => event({ state:'confirmed', revision:2, counts_for_cup:true, podium, ...extra });
const read = 'get_skills_contests', record = 'record_skills_outcome';
const field = (page, name) => page.locator(`[name="${name}"]`);
const form = p => p.locator('form[data-skills="outcome"]');
const save = p => p.getByRole('button', { name:'Save result', exact:true });
const status = p => p.getByRole('status');
const refresh = p => p.getByRole('button', { name:'Refresh results', exact:true });
const ok = data => ({data, error:null});
let browser;
before(async () => { browser = await chromium.launch({ channel:'chrome' }); });
after(async () => { await browser?.close(); });
async function visit(t, { tournament=trip, mode='admin', players=golfers, sheet=snapshot(), transport, readPlayers, target }={}) {
  const page = await browser.newPage({ viewport:{width:320,height:480}, serviceWorkers:'block' });
  t.after(() => page.close());
  const calls = [], errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.exposeFunction('callRpc', async (name, args) => {
    calls.push({name, args});
    const reply = await transport?.(name, args);
    if (reply !== undefined) return reply;
    if (name === read) return ok(sheet);
    throw new Error(`Unexpected write: ${name}`);
  });
  await page.exposeFunction('readPlayers', readPlayers || (() => players));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || route.request().method() !== 'GET') return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType:'text/html', body:'<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><main></main>' });
    if (!/^\/src\/(skills-contests|cup-2027-rules)\.js$/.test(url.pathname)) return route.abort();
    return route.fulfill({contentType:'text/javascript', body:await readFile(new URL(`..${url.pathname}`, import.meta.url))});
  });
  await page.goto(origin);
  await page.evaluate(async ({tournament, players, mode, userId, target}) => {
    const { mount } = await import('/src/skills-contests.js');
    const host = document.querySelector('main');
    if (target) Object.assign(host.dataset, target);
    window.life = new AbortController(); window.showTool = true;
    window.ctx = {tournament, players, mode, userId, client:{rpc:window.callRpc}, refreshPlayers:window.readPlayers,
      signal:window.life.signal, isVisible:() => window.showTool};
    await mount(host, window.ctx);
  }, {tournament, players, mode, userId:organizer, target});
  t.after(() => assert.deepEqual(errors, []));
  return {page, calls};
}

test('a phone organizer can save just the selected winner and editable zero points in one operation', async t => {
  const sheet = snapshot(), {page:p, calls} = await visit(t, {sheet, transport(name) {
    if (name === record) { sheet.contests = [result([place(1,bea,0)], {kind:'cradle'})]; return ok({event_id:eventId, revision:2}); }
  }});
  const contest = field(p,'contest_kind');
  assert.deepEqual(await contest.locator('option').allTextContents(), ['Long Drive', 'The Cradle']);
  await contest.selectOption('cradle');
  await expect(form(p)).toBeVisible({timeout:1500});
  const winner = field(form(p),'place_1');
  await expect(winner).toHaveAccessibleName(/winner/i); await expect(winner).toHaveValue('');
  await expect(field(p,'points_1')).toBeHidden(); await expect(field(p,'place_2')).toBeHidden();
  assert.doesNotMatch(await p.locator('main').innerText(), /start |qualif|bracket|scheduling|tee time|drives|strokes|distance/i);
  assert.equal(await form(p).locator('textarea').count(), 0);
  await expect(winner.locator(`option[value="${bea.id}"]`)).toHaveText('Bea Park · White');
  await expect(winner.locator(`option[value="${pending.id}"]`)).toHaveCount(0);
  await expect(winner.locator(`option[value="${dev.id}"]`)).toBeDisabled();
  await winner.selectOption(bea.id);
  const points = field(p,'points_1'); await expect(points).toHaveAccessibleName(/points/i); await expect(points).toHaveValue('1');
  await points.fill('0');
  assert.deepEqual(calls, [{name:read,args:{target_tournament_id:trip.id}}]);
  assert.equal(await p.evaluate(() => document.documentElement.scrollWidth), 320);
  const box = await save(p).boundingBox(); assert.ok(box.height >= 44 && box.y + box.height <= 480, 'Save fits on the short phone');
  await save(p).click();
  await expect(status(p)).toHaveText(/result saved/i, {timeout:1500});
  assert.deepEqual(calls, [
    {name:read,args:{target_tournament_id:trip.id}},
    {name:record,args:{target_tournament_id:trip.id,contest_kind:'cradle',target_event_id:null,expected_revision:null,podium_players:[bea.id],place_points:[0]}},
    {name:read,args:{target_tournament_id:trip.id}},
  ]);
  await expect(p.locator('[data-skills=official]')).toContainText('1st · Bea Park · White · 0 Cup points');
  await expect(p.locator('[data-skills=official] li')).toHaveCount(1);
  await expect(form(p)).toHaveCount(0);
});

test('hosted result check requires a completed render of the exact confirmed contest, never the pending editor', async t => {
  const { organizerOutcomeLocked } = await import('../e2e/helpers/rules2027-journey.mjs');
  const gate = Promise.withResolvers(), sheet = snapshot();
  const { page, calls } = await visit(t, { sheet, async transport(name) {
    if (name === record) {
      sheet.contests = [result([place(1, bea, 1)])];
      return ok({ event_id: eventId, revision: 2 });
    }
    if (name === read && sheet.contests.length) await gate.promise;
  } });
  const expected = { edition: trip.id, kind: 'long_drive', id: eventId, revision: 2 };
  const check = changes => organizerOutcomeLocked(page.locator('main'), { ...expected, ...changes });
  await field(page, 'place_1').selectOption(bea.id);
  await save(page).click();
  try {
    await expect.poll(() => calls.map(c => c.name)).toEqual([read, record, read]);
    assert.equal(await check(), false, 'a receipt alone is not a locked result');
  } finally { gate.resolve(); }
  await expect(status(page)).toHaveText('Result saved.');
  assert.equal(await check(), true, 'the real form was replaced by a confirmed result and Reopen');
  for (const mismatch of [{revision: 1}, {id: uuid(40)}, {kind: 'cradle'}, {edition: uuid(41)}]) {
    assert.equal(await check(mismatch), false, 'another revision, event, contest or edition is not this receipt');
  }
  const correction = page.locator('form[data-skills=reopen]');
  await correction.evaluate(form => form.after(form.cloneNode(true)));
  assert.equal(await check(), false, 'two correction forms are ambiguous');
  await correction.last().evaluate(form => { form.dataset.skills = 'outcome'; });
  assert.equal(await check(), false, 'the editor cannot coexist with Reopen');
  await form(page).evaluate(editor => editor.remove());
  assert.equal(await check(), true);
  await correction.evaluate(form => form.remove());
  assert.equal(await check(), false, 'a missing Save button alone is not confirmation');
  assert.equal(calls.filter(c => c.name === record).length, 1);
});

const extras = p => form(p).locator('details').filter({ has:p.locator('[name=place_2]') });
const dispatchSave = p => form(p).evaluate(f => f.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));

test('optional places are distinct, contiguous, individually priced, and save against the displayed running sheet', async t => {
  const sheet=snapshot([event({revision:7})]);
  const {page:p,calls}=await visit(t,{sheet,transport(name) {
    if (name===record) { sheet.contests=[result([place(1,cam,1000),place(2,ali,0),place(3,bea,1.5)],{revision:8})]; return ok({event_id:eventId,revision:8}); }
  }});
  const other=extras(p);
  await expect(other.locator('summary')).toBeVisible({timeout:1500});
  await expect(field(p,'points_2')).toBeHidden(); await expect(field(p,'points_3')).toBeHidden();
  await field(p,'place_1').selectOption(cam.id); await other.locator('summary').click();
  await expect(field(p,'place_2')).toHaveValue('');
  await expect(field(p,'place_2').locator(`option[value="${cam.id}"]`)).toBeDisabled();
  await field(p,'place_2').selectOption(ali.id); await expect(field(p,'points_2')).toHaveValue('0.5');
  await field(p,'place_3').selectOption(bea.id); await expect(field(p,'points_3')).toHaveValue('0.5');
  for (const value of ['','-0.5','0.25','1000.5']) {
    await field(p,'points_1').fill(value); assert.equal(await form(p).evaluate(f=>f.checkValidity()),false);
    await dispatchSave(p); // Native validity isn't the only guard.
  }
  await field(p,'points_1').fill('1000'); await field(p,'points_2').fill('0'); await field(p,'points_3').fill('1.5');
  await field(p,'place_3').evaluate(n=>{n.value=n.form.elements.place_1.value;}); await dispatchSave(p);
  await field(p,'place_3').selectOption(bea.id);
  assert.deepEqual(calls.map(c=>c.name),[read]);
  assert.ok(await save(p).isEnabled()); await save(p).click();
  await expect(status(p)).toHaveText(/result saved/i);
  assert.deepEqual(calls.filter(c=>c.name!==read),[{name:record,args:{target_tournament_id:trip.id,contest_kind:'long_drive',target_event_id:eventId,expected_revision:7,podium_players:[cam.id,ali.id,bea.id],place_points:[1000,0,1.5]}}]);
  await expect(p.locator('[data-skills=official] li')).toHaveCount(3);
});

test('an optional place can be removed or folded away without sending its golfer or default points', async t => {
  for (const collapse of [true,false]) {
    const sheet=snapshot(), claimed=collapse ? [place(1,ali,1)] : [place(1,ali,1),place(2,bea,0.5)];
    const {page:p,calls}=await visit(t,{sheet,transport(name) {
      if (name===record) {sheet.contests=[result(claimed)]; return ok({event_id:eventId,revision:2});}
    }});
    await field(p,'place_1').selectOption(ali.id); await extras(p).locator('summary').click();
    await field(p,'place_2').selectOption(bea.id); await field(p,'place_3').selectOption(cam.id);
    if (collapse) await extras(p).locator('summary').click(); else await field(p,'place_3').selectOption('');
    await expect(field(p,'points_3')).toBeHidden(); await save(p).click();
    await expect(status(p)).toHaveText(/result saved/i);
    const [write]=calls.filter(c=>c.name!==read);
    assert.deepEqual(write.args.podium_players,claimed.map(p=>p.player_id)); assert.deepEqual(write.args.place_points,claimed.map(p=>p.points));
  }
});

test('only the canonical edition with the exact capability marks new choices; existing-record links remain exact', async t => {
  const sheet=snapshot([event({kind:'cradle',revision:6})]);
  const {page:p,calls}=await visit(t,{sheet,target:{flowContest:'cradle',flowEdition:trip.id}});
  const choose=field(p,'contest_kind');
  await expect(choose).toHaveValue('cradle');
  await expect(choose.locator('[value=long_drive]')).toHaveAttribute('data-skills-unrecorded','true',{timeout:1500});
  await expect(choose.locator('[value=cradle]')).not.toHaveAttribute('data-skills-unrecorded','true');
  await expect(p.locator('[data-skills-event]')).toHaveAttribute('data-skills-event',eventId);
  await expect(p.locator('[data-skills-event]')).toHaveAttribute('data-skills-revision','6'); await expect(form(p)).toBeVisible();
  await choose.selectOption('long_drive'); await expect(p.locator('[data-skills-event]')).toHaveAttribute('data-skills-event','');
  await expect(form(p)).toBeVisible(); assert.deepEqual(calls.map(c=>c.name),[read]);
  for (const [tournament,capability] of [[trip,undefined],[trip,'true'],[{...trip,slug:'other-cup'},true],[{...trip,edition_year:2028},true]]) {
    const {page:l,calls:legacy}=await visit(t,{tournament,sheet:snapshot([],{outcome_entry:capability})});
    await expect(form(l)).toHaveCount(0); await expect(l.getByRole('button',{name:'Start Long Drive',exact:true})).toBeVisible();
    await expect(l.locator('[data-skills-unrecorded]')).toHaveCount(0); assert.deepEqual(legacy.map(c=>c.name),[read]);
  }
});

test('members read only saved names, frozen sides and actual awards, not empty boards or setup directions', async t => {
  const sheet=snapshot([], {editable:false}), {page:p,calls}=await visit(t,{sheet,mode:'member'});
  await expect(p.locator('main')).toContainText(/no skills results.*recorded/i,{timeout:1500});
  await expect(field(p,'contest_kind')).toBeHidden();
  const oldName={...ali,name:'Ali <Green>',team:'silver'};
  const earlier={event_id:eventId,tournament_id:trip.id,player_id:cam.id,display_name:'Cam at entry',stage:'qualifying',qualifying_strokes:21};
  sheet.contests=[result([place(1,oldName,2.5)]),event({id:uuid(12),kind:'cradle',revision:4,entries:[{...earlier,event_id:uuid(12)}]})];
  await refresh(p).click(); const official=p.locator('[data-skills=official]');
  await expect(official).toContainText('1st · Ali <Green> · White · 2.5 Cup points');
  await expect(official).not.toContainText(/decision: (null|undefined)/i); await expect(official.locator('li')).toHaveCount(1);
  await expect(p.locator('[data-skills=board], form, textarea, input, [data-skills-unrecorded]')).toHaveCount(0);
  assert.doesNotMatch(await p.locator('main').innerText(),/qualif|schedule|bracket|distance|tee time/i);
  await field(p,'contest_kind').selectOption('cradle');
  await expect(p.locator('main')).toContainText(/no result recorded/i);
  const earlierEntries=p.locator('details').filter({has:p.locator('[data-skills=board]')});
  await earlierEntries.locator('summary').first().click(); await expect(earlierEntries).toContainText('Cam at entry');
  await expect(p.locator('form')).toHaveCount(0); assert.deepEqual(calls.map(c=>c.name),[read,read]);
});

const openAction = async (p,key) => {
  const action=p.locator(`form[data-skills="${key}"]`), disclosure=action.locator('..');
  await disclosure.locator('summary').click(); return action;
};

test('audited Reopen restores the actual previous winner and points without awarding again until Save', async t => {
  const podium=[place(1,{...bea,name:'Bea Before Rename'},0)], old=result(podium,{revision:5,decision_note:'Original call.'}), sheet=snapshot([old]);
  const {page:p,calls}=await visit(t,{sheet,transport(name) {
    if (name==='reopen_skills_contest') {sheet.contests=[event({revision:6,previous_decision:old})]; return ok(6);}
    if (name===record) {sheet.contests=[result([place(1,bea,2.5)],{revision:7})]; return ok({event_id:eventId,revision:7});}
  }});
  await expect(form(p)).toHaveCount(0); const reopen=await openAction(p,'reopen');
  await field(reopen,'change_reason').fill('   '); await reopen.getByRole('button',{name:'Reopen for correction'}).click();
  assert.deepEqual(calls.map(c=>c.name),[read],'whitespace is not an audit reason');
  await field(reopen,'change_reason').fill('Paper award rechecked'); await reopen.getByRole('button',{name:'Reopen for correction'}).click();
  await expect(form(p)).toBeVisible(); await expect(form(p)).toContainText('Bea Before Rename');
  await expect(field(p,'place_1')).toHaveValue(bea.id); await expect(field(p,'points_1')).toHaveValue('0');
  await expect(field(p,'place_2')).toBeHidden(); await expect(form(p).locator('textarea')).toHaveCount(0);
  assert.deepEqual(calls.filter(c=>c.name!==read),[{name:'reopen_skills_contest',args:{target_tournament_id:trip.id,target_event_id:eventId,expected_revision:5,change_reason:'Paper award rechecked'}}]);
  await field(p,'points_1').fill('2.5'); await save(p).click(); await expect(status(p)).toHaveText(/result saved/i);
  await expect(p.locator('[data-skills=official]')).toContainText('Bea Park · White · 2.5 Cup points');
  assert.deepEqual(calls.filter(c=>c.name===record).map(c=>c.args),[{target_tournament_id:trip.id,contest_kind:'long_drive',target_event_id:eventId,expected_revision:6,podium_players:[bea.id],place_points:[2.5]}]);
});

test('withdrawn places retain their frozen names and amounts for review even when the roster has changed', async t => {
  const previous=result([place(1,ali,2),place(2,bea,0),place(3,cam,4)]);
  const {page:p,calls}=await visit(t,{players:[ali,{...bea,team:'cardinal'},cam],sheet:snapshot([event({revision:4,previous_decision:previous})])});
  for (const who of [ali,bea,cam]) await expect(form(p)).toContainText(who.name);
  await expect(field(p,'points_1')).toHaveValue('2'); await expect(extras(p)).toHaveAttribute('open','');
  await expect(field(p,'place_2')).toHaveValue(''); // Do not quietly re-award an old White placing to Blue.
  await expect(form(p)).toContainText(/Bea Park.*White.*0/); await expect(form(p)).toContainText(/Cam Bay.*White.*4/);
  assert.deepEqual(calls.map(c=>c.name),[read]);
});

test('closing an already running contest without an award needs no invented finishers or typed note', async t => {
  const sheet=snapshot([event({revision:3})]), {page:p,calls}=await visit(t,{sheet,transport(name,args) {
    if (name==='end_skills_without_points') {sheet.contests=[event({state:'closed_no_points',counts_for_cup:false,decision_note:args.decision_note,revision:4})]; return ok(4);}
  }});
  const close=await openAction(p,'end'); await expect(close.locator('input,textarea,select')).toHaveCount(0,{timeout:1500});
  await close.getByRole('button',{name:/close without an award/i}).click(); await expect(p.locator('[data-skills=official]')).toContainText('Closed without an award');
  await expect(form(p)).toHaveCount(0); assert.deepEqual(calls.filter(c=>c.name!==read),[{name:'end_skills_without_points',args:{target_tournament_id:trip.id,target_event_id:eventId,expected_revision:3,place_points:[0,0,0],decision_note:'Closed without an award.'}}]);
});

test('a receipt never substitutes for the exact independent result; a double-tap or failed verification cannot repeat a write', async t => {
  const intended=()=>result([place(1,bea,1),place(2,ali,0)]);
  const ack=()=>({event_id:eventId,revision:2});
  // An advanced revision is not proof of our revision, even if its awards happen to match.
  const cases=[
    ['newer',e=>{e.revision++;}],['wrong kind',e=>{e.kind='cradle';}],['wrong place',e=>{e.podium.reverse();}],
    ['wrong points',e=>{e.podium[1].points=0.5;}],['wrong golfer',e=>{e.podium[0].player_id=cam.id;}],
    ['wrong side',e=>{e.podium[0].side='cardinal';}],['extra place',e=>{e.podium.push(place(3,cam,0.5));}],
    ['other event',e=>{e.podium[0].event_id=uuid(33);}],['uncounted',e=>{e.counts_for_cup=false;}],
    ['wrong receipt ID',(_e,r)=>{r.event_id=uuid(30);}],['wrong receipt revision',(_e,r)=>{r.revision=1;}],
    ['ambiguous kind',(_e,_r,s)=>{s.contests.push(result([place(1,cam,3)]));}],
    ['capability withdrawn',(_e,_r,s)=>{s.outcome_entry=false;}],['unavailable sheet'],
  ];
  let afterWrite=false, reply, sheet, gate;
  const {page:p,calls}=await visit(t,{transport:async name=>{
    if (name===record) {afterWrite=true; if (gate) await gate.promise; return ok(reply);}
    if (afterWrite && name===read) {afterWrite=false; return sheet ? ok(sheet) : {data:null,error:{message:'Offline'}};}
  }});
  for (const [i,[what,alter]] of cases.entries()) {
    const e=intended(); reply=ack(); sheet=alter ? snapshot([e]) : null; alter?.(e,reply,sheet);
    await field(p,'place_1').selectOption(bea.id); await extras(p).locator('summary').click();
    await field(p,'place_2').selectOption(ali.id); await field(p,'points_2').fill('0');
    if (i===0) gate=Promise.withResolvers();
    await save(p).click();
    if (gate) {
      await expect(refresh(p)).toBeDisabled(); await dispatchSave(p); await expect(field(p,'contest_kind')).toBeDisabled();
      gate.resolve(); gate=null;
    }
    await expect(status(p),what).toHaveText(/not verified|could not verify/i,{timeout:1500});
    await expect(status(p)).not.toHaveText(/result saved/i); await expect(form(p)).toHaveCount(0); await expect(field(p,'contest_kind')).toBeDisabled();
    assert.equal(calls.filter(c=>c.name===record).length,i+1,what);
    await refresh(p).click(); await expect(form(p)).toBeVisible();
    // Re-enter the next independent attempt; refresh may have preserved our local draft.
    if (await extras(p).getAttribute('open')!==null) await extras(p).locator('summary').click();
  }
});

test('a form cannot write for a different tournament, actor, mode, or silently changed contest picker', async t => {
  const {page:p,calls}=await visit(t);
  await field(p,'place_1').selectOption(ali.id);
  await p.evaluate(()=>{
    const f=document.querySelector('[data-skills=outcome]'), submit=()=>f.dispatchEvent(new Event('submit',{cancelable:true}));
    const {id,slug}=ctx.tournament, {userId,mode}=ctx;
    ctx.tournament.id='other'; submit(); ctx.tournament.id=id;
    ctx.tournament.slug='lookalike'; submit(); ctx.tournament.slug=slug;
    ctx.userId='other'; submit(); ctx.userId=userId; ctx.mode='member'; submit(); ctx.mode=mode;
    document.querySelector('[name=contest_kind]').value='cradle'; submit();
    life.abort(); submit();
  });
  await expect(form(p)).toHaveCount(0); assert.deepEqual(calls.map(c=>c.name),[read]);
});

test('switching contests and refreshing retain each draft only for its original event and revision', async t => {
  const sheet=snapshot([event({revision:9})]), {page:p,calls}=await visit(t,{sheet});
  const choose=field(p,'contest_kind');
  await field(p,'place_1').selectOption(ali.id); await field(p,'points_1').fill('7.5');
  await extras(p).locator('summary').click(); await field(p,'place_2').selectOption(cam.id); await field(p,'points_2').fill('');
  await choose.selectOption('cradle'); await expect(field(p,'place_1')).toHaveValue('');
  await field(p,'place_1').selectOption(bea.id); await field(p,'points_1').fill('0');
  await choose.selectOption('long_drive'); await expect(field(p,'place_1')).toHaveValue(ali.id,{timeout:1500});
  await refresh(p).click(); await expect(field(p,'points_1')).toHaveValue('7.5');
  await expect(field(p,'place_2')).toHaveValue(cam.id); await expect(field(p,'points_2')).toHaveValue('');
  await expect(form(p)).toHaveAttribute('data-route-edited','true');
  await form(p).evaluate(n=>window.oldForm=n); sheet.contests[0].revision=10;
  await refresh(p).click(); await expect(field(p,'place_1')).toHaveValue(''); await expect(p.locator('main')).toContainText(/changed.*draft|draft.*changed/i);
  await p.evaluate(()=>window.oldForm.dispatchEvent(new Event('submit',{cancelable:true})));
  await choose.selectOption('cradle'); await expect(field(p,'place_1')).toHaveValue(bea.id); await expect(field(p,'points_1')).toHaveValue('0');
  assert.deepEqual(calls.map(c=>c.name),[read,read,read]);
});

test('a stale fresh-result tab cannot retry under a newly registered event without reading and reviewing it', async t => {
  const sheet=snapshot(), {page:p,calls}=await visit(t,{sheet,transport(name) {
    if (name===record) {sheet.contests=[event({revision:3})]; return {data:null,error:{message:'That contest already exists.',code:'P0001'}};}
  }});
  await field(p,'place_1').selectOption(ali.id); await form(p).evaluate(f=>window.orphan=f);
  await save(p).click(); await expect(status(p)).toContainText(/refresh results/i); await expect(form(p)).toHaveCount(0);
  await p.evaluate(()=>orphan.dispatchEvent(new Event('submit',{cancelable:true})));
  await refresh(p).click(); await expect(field(p,'place_1')).toHaveValue(''); await expect(p.locator('[data-skills-revision]')).toHaveAttribute('data-skills-revision','3');
  assert.deepEqual(calls.map(c=>c.name),[read,record,read]); assert.equal(calls[1].args.expected_revision,null);
});

test('a roster change never silently moves an award to another team or to a departed golfer', async t => {
  let roster=golfers;
  const {page:p,calls}=await visit(t,{readPlayers:()=>roster});
  await field(p,'place_1').selectOption(bea.id); await extras(p).locator('summary').click();
  await field(p,'place_2').selectOption(ali.id); await field(p,'points_2').fill('8');
  roster=golfers.map(g=>g.id===bea.id ? {...g,team:'cardinal'} : g);
  await save(p).click(); await expect(status(p)).toContainText(/team|roster/i,{timeout:1500});
  await expect(field(p,'place_1')).toHaveValue(''); await expect(field(p,'place_1').locator(`option[value="${bea.id}"]`)).toHaveText('Bea Park · Blue');
  await expect(field(p,'place_2')).toHaveValue(ali.id); await expect(field(p,'points_2')).toHaveValue('8');
  await field(p,'place_1').selectOption(bea.id); roster=roster.filter(g=>g.id!==bea.id);
  await save(p).click(); await expect(field(p,'place_1').locator(`option[value="${bea.id}"]`)).toHaveCount(0);
  assert.deepEqual(calls.map(c=>c.name),[read]);
});

test('a pending roster check cannot submit after the organizer leaves that tournament', async t => {
  const gate=Promise.withResolvers(); let checking=false;
  const {page:p,calls}=await visit(t,{readPlayers:async()=>{checking=true; await gate.promise; return golfers;}});
  await field(p,'place_1').selectOption(ali.id); await save(p).click();
  await expect.poll(()=>checking,{timeout:1500}).toBe(true);
  await p.evaluate(()=>{ctx.tournament={...ctx.tournament,id:'different-edition'};}); gate.resolve();
  await expect(refresh(p)).toBeEnabled(); await expect(form(p)).toHaveCount(0); assert.deepEqual(calls.map(c=>c.name),[read]);
});

test('unauthorized and frozen sheets stay read-only; malformed or cross-event award snapshots cannot supply names', async t => {
  const sheet=snapshot([result([place(1,bea,1)])]);
  for (const [mode,editable,tournament] of [['member',true,trip],['admin',false,trip],['admin',true,{...trip,status:'archived'}]]) {
    const {page:p,calls}=await visit(t,{sheet:{...sheet,editable},mode,tournament});
    await expect(p.locator('[data-skills=official]')).toContainText(bea.name);
    await expect(p.locator('form')).toHaveCount(0); assert.deepEqual(calls.map(c=>c.name),[read]);
  }
  for (const broken of [result([place(1,{...bea,name:''},1)]),event({previous_decision:result([{...place(1,ali,1),event_id:uuid(800)}])})]) {
    const {page:p,calls}=await visit(t,{sheet:snapshot([broken])});
    await expect(status(p)).toContainText(/unavailable|not verified/i,{timeout:1500});
    await expect(p.locator('form,[data-skills=official]')).toHaveCount(0); assert.deepEqual(calls.map(c=>c.name),[read]);
  }
});

test('the same screen works with one eligible golfer and explains an empty eligible roster', async t => {
  const sheet=snapshot(), {page:p,calls}=await visit(t,{players:[ali],sheet,transport(name) {
    if (name===record) {sheet.contests=[result([place(1,ali,3)])]; return ok({event_id:eventId,revision:2});}
  }});
  await expect(field(p,'place_1')).toHaveValue(''); await field(p,'place_1').selectOption(ali.id); await field(p,'points_1').fill('3'); await save(p).click();
  await expect(status(p)).toHaveText(/result saved/i); assert.deepEqual(calls[1].args.place_points,[3]);
  const {page:empty,calls:reads}=await visit(t,{players:[pending,dev]});
  await expect(save(empty)).toBeDisabled({timeout:1500}); await expect(empty.locator('main')).toContainText(/no active golfers.*team/i);
  assert.deepEqual(reads.map(c=>c.name),[read]);
});

test('folding extra places and changing the winner cannot restore a duplicate placing when expanded again', async t => {
  const {page:p,calls}=await visit(t);
  await extras(p).locator('summary').click(); await expect(form(p)).not.toHaveAttribute('data-route-edited','true');
  await field(p,'place_1').selectOption(ali.id); await field(p,'place_2').selectOption(bea.id); await field(p,'place_3').selectOption(cam.id);
  await extras(p).locator('summary').click(); await field(p,'place_1').selectOption(bea.id); await extras(p).locator('summary').click();
  await expect(field(p,'place_2')).toHaveValue('',{timeout:1500}); await expect(field(p,'points_2')).toBeHidden(); await expect(field(p,'points_3')).toBeHidden();
  assert.deepEqual(calls.map(c=>c.name),[read]);
});

test('Reopen cannot announce success or offer a correction draft from another withdrawn winner', async t => {
  const sheet=snapshot([result([place(1,bea,1)])]);
  const {page:p,calls}=await visit(t,{sheet,transport(name) {
    if (name==='reopen_skills_contest') {sheet.contests=[event({revision:3,previous_decision:result([place(1,ali,1)])})]; return ok(3);}
  }});
  const reopen=await openAction(p,'reopen'); await field(reopen,'change_reason').fill('Review the award');
  await reopen.getByRole('button',{name:'Reopen for correction'}).click();
  await expect(status(p)).toContainText(/not verified/i,{timeout:1500}); await expect(form(p)).toHaveCount(0);
  assert.deepEqual(calls.map(c=>c.name),[read,'reopen_skills_contest',read]);
});

test('a lost write reply requires a read, not a second result submission', async t => {
  const sheet=snapshot(), {page:p,calls}=await visit(t,{sheet,transport(name) {
    if (name===record) {sheet.contests=[result([place(1,ali,1)])]; return {data:null,error:{message:'Connection lost'}};}
  }});
  await field(p,'place_1').selectOption(ali.id); await save(p).click();
  await expect(status(p)).toContainText(/may have been saved|could not verify|not verified/i,{timeout:1500});
  await expect(form(p)).toHaveCount(0); assert.deepEqual(calls.map(c=>c.name),[read,record]);
  await refresh(p).click(); await expect(p.locator('[data-skills=official]')).toContainText('Ali Green · Blue · 1 Cup point');
  assert.deepEqual(calls.map(c=>c.name),[read,record,read]);
});
