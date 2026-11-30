import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';

const origin = 'http://127.0.0.1';
let chrome;
before(async () => { chrome = await chromium.launch({channel:'chrome'}); });
after(async () => chrome?.close());

// Only the local module/style and synthetic page can load. No Supabase project or external network.
async function visit(t, {edition, user, rpc, mode = 'admin', hidden = false, width = 320, clock = false}) {
  const page = await chrome.newPage({viewport:{width,height:520},serviceWorkers:'block'});
  const errors = [], calls = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors,[]); });
  if (clock) await page.clock.install();
  await page.exposeFunction('invokeReader', async (name, args) => {
    calls.push({name,args});
    assert.equal(name,'get_organizer_attention');
    assert.deepEqual(Object.keys(args).sort(),['page_number','target_tournament_id']);
    assert.equal(args.target_tournament_id,edition);
    return rpc(args);
  });
  await page.route('**/*',async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/admin.html') return route.fulfill({contentType:'text/html',body:`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="organizer-attention.css"><main id="adminContent" data-admin-route="attention" ${hidden?'hidden':''}><div data-competition-slot="attention"></div></main>`});
    if (!/^\/(?:src\/organizer-attention(?:-[a-z-]+)?\.js|organizer-attention\.css)$/.test(url.pathname)) return route.abort();
    try { return await route.fulfill({contentType:url.pathname.endsWith('.css')?'text/css':'text/javascript',body:await readFile(new URL(`..${url.pathname}`, import.meta.url))}); }
    catch (e) { if (e.code==='ENOENT') return route.fulfill({status:404,body:''}); throw e; }
  });
  await page.goto(`${origin}/admin.html?tool=attention&edition=${edition}`);
  const opened = await page.evaluate(async ({edition,user,mode}) => {
    const host = document.querySelector('[data-competition-slot=attention]');
    window.lifetime = new AbortController();
    let feature;
    try { feature = await import('/src/organizer-attention.js'); } catch { return false; }
    window.cleanup = await feature.mount(host,{mode,userId:user,tournament:{id:edition},signal:window.lifetime.signal,
      isVisible:()=>host.checkVisibility() && document.querySelector('main').dataset.adminRoute==='attention',
      client:{rpc:window.invokeReader}});
    return true;
  }, {edition,user,mode});
  assert.ok(opened,'the checklist must mount as a real Chrome module');
  return {page,calls};
}
const button = (page, name) => page.getByRole('button',{name,exact:true});
const hrefs = page => page.getByRole('link').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('href')));
const link = (edition, tool, tail) => `admin.html?tool=${tool}&edition=${edition}&${tail}`;
const ok = (edition, items, options = {}) => ({error:null,data:{tournament_id:edition,state:'open',page:1,page_size:25,total:items.length,items,...options}});

test('member host makes no reads; a hidden organizer host only checks on entry, discards old replies and stops on abort', async t => {
  const edition = randomUUID(), user = randomUUID(), pending = Promise.withResolvers();
  let slow = false, current = 'cradle';
  const rpc = () => { if (slow) { slow=false; return pending.promise; } return ok(edition,[{kind:'skills',contest:current}]); };
  const member = await visit(t,{edition,user,mode:'member',rpc});
  assert.equal(member.calls.length,0); assert.deepEqual(await hrefs(member.page),[]);
  const {page,calls} = await visit(t,{edition,user,hidden:true,clock:true,rpc});
  assert.equal(calls.length,0);
  await page.clock.fastForward(65_000); assert.equal(calls.length,0,'hidden tools do not poll');
  slow = true;
  await page.locator('main').evaluate(el=>{el.hidden=false;});
  await expect.poll(()=>calls.length).toBe(1);
  await button(page,'Refresh checklist').dispatchEvent('click');
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  assert.equal(calls.length,1,'coalesce duplicate visible reads');
  await page.locator('main').evaluate(el=>{el.dataset.adminRoute='pairs';});
  await page.locator('main').evaluate(el=>{el.dataset.adminRoute='attention';});
  const currentLink = page.getByRole('link',{name:/Cradle/});
  await expect(currentLink).toBeVisible(); assert.equal(calls.length,2);
  pending.resolve(ok(edition,[{kind:'skills',contest:'long_drive'}]));
  await page.evaluate(()=>new Promise(r=>setTimeout(r,0)));
  assert.deepEqual(await hrefs(page),[link(edition,'skills','contest=cradle')]);
  current='long_drive'; await page.clock.fastForward(60_000);
  await expect(page.getByRole('link',{name:/Long Drive/})).toBeVisible(); assert.equal(calls.length,3);
  await page.evaluate(()=>{ window.lifetime.abort(); window.dispatchEvent(new Event('focus')); });
  assert.equal(await page.locator('[data-competition-slot] a,[data-competition-slot] button').count(),0);
  await page.clock.fastForward(60_000); assert.equal(calls.length,3);
});

test('a timed-out read hides stale rows and can be retried even when the original transport never settles', async t => {
  const edition = randomUUID(), pending = Promise.withResolvers(); let slow = false;
  const {page,calls} = await visit(t,{edition,user:randomUUID(),clock:true,rpc:()=>slow?pending.promise:ok(edition,[{kind:'skills',contest:'cradle'}])});
  slow=true; await button(page,'Refresh checklist').click(); await expect.poll(()=>calls.length).toBe(2);
  await page.clock.fastForward(20_000);
  await expect(page.getByRole('status')).toHaveText(/could not|unavailable/i); assert.deepEqual(await hrefs(page),[]);
  slow=false; await button(page,'Refresh checklist').click(); await expect(page.getByRole('link',{name:/Cradle/})).toBeVisible();
  pending.resolve(ok(edition,[])); await page.evaluate(()=>new Promise(r=>setTimeout(r,0)));
  assert.deepEqual(await hrefs(page),[link(edition,'skills','contest=cradle')]);
});

test('large checklists page through exact links and recover focus when the current page disappears', async t => {
  const edition = randomUUID(), first = Array.from({length:25},(_,i)=>({kind:'handicap',member:randomUUID(),name:`Player ${i+1}`}));
  let shrink = false;
  const {page,calls} = await visit(t,{edition,user:randomUUID(),rpc:({page_number:n})=>shrink ? ok(edition,first.slice(0,1))
    : n===1 ? ok(edition,first,{total:26}) : ok(edition,[{kind:'skills',contest:'cradle'}],{page:2,total:26})});
  await expect(page.getByRole('status')).toContainText(/1[–-]25 of 26/);
  const next=button(page,'Next page'), previous=button(page,'Previous page');
  await next.click(); await expect(page.getByRole('link',{name:/Cradle/})).toBeVisible();
  await previous.click(); await expect(page.getByRole('link')).toHaveCount(25);
  assert.deepEqual(calls.map(c=>c.args.page_number),[1,2,1]);
  shrink=true; await next.click(); await expect(page.getByRole('link')).toHaveCount(1);
  await expect(next).toBeHidden(); await expect(button(page,'Refresh checklist')).toBeFocused();
  assert.deepEqual(await hrefs(page),[link(edition,'roster',`member=${first[0].member}`)]);
});

test('the named missing-index projection opens that exact active member, even with duplicate display names', async t => {
  // Two real identifiers must remain distinguishable even if names are identical.
  const edition = randomUUID(), a = randomUUID(), b = randomUUID(), name = 'Casey Test';
  const {page,calls} = await visit(t,{edition,user:randomUUID(),rpc:()=>ok(edition,[{kind:'handicap',member:a,name},{kind:'handicap',member:b,name}])});
  for (const [i,id] of [a,b].entries()) {
    const target = page.getByRole('link',{name:/Casey Test/}).nth(i);
    await expect(target).toContainText(/handicap/i);
    assert.equal(await target.getAttribute('href'),link(edition,'roster',`member=${id}`));
  }
  await page.getByRole('link').nth(1).focus(); await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`${origin}/${link(edition,'roster',`member=${b}`)}`);
  assert.equal(calls.length,1);
});

test('failed, forbidden, incomplete and wrong-edition replies clear stale information, never announce an empty checklist', async t => {
  const edition = randomUUID(); let reply = ok(edition,[{kind:'skills',contest:'long_drive'}]);
  const {page} = await visit(t,{edition,user:randomUUID(),rpc:()=>{ if (reply instanceof Error) throw reply; return reply; }});
  assert.deepEqual(await hrefs(page),[link(edition,'skills','contest=long_drive')]);
  const status = page.getByRole('status');
  for (const [bad,notice] of [
    [{error:{code:'42501',message:'private database diagnostic'},data:null}, /organizer access/i],
    [ok(randomUUID(),[]), /could not|unavailable/i], [ok(edition,[],{total:2}), /could not|unavailable/i],
    [ok(edition,[{kind:'pair',pair:randomUUID(),nine:9,name:'wrong',played:0,started:true}]), /could not|unavailable/i],
    [new Error('lost network'), /could not|unavailable/i],
  ]) {
    reply = bad; await button(page,'Refresh checklist').click();
    await expect(status).toHaveText(notice);
    await expect(status).not.toContainText(/no unfinished|private database diagnostic/i);
    assert.deepEqual(await hrefs(page),[]);
  }
  reply=ok(edition,[]); await button(page,'Refresh checklist').click();
  await expect(status).toHaveText(/No unfinished checklist items/);
  reply=ok(edition,[],{state:'closed'}); await button(page,'Refresh checklist').click();
  await expect(status).toContainText(/tournament is closed/i);
  await expect(status).not.toContainText(/no unfinished/i);
});

test('Chrome reads the exact SQL projection: real pair, skills and match URLs disappear once resolved; never writes', async t => {
  const f = await createMixedEntryFixture({throughMigration:48}); t.after(()=>f.db.close());
  await f.as(f.admin,"select public.set_tournament_member_role($1,$2,'admin')",[f.tournament,f.bluePartner]);
  for (const id of [f.admin,f.blue,f.white,f.bluePartner]) await f.as(id,'update public.profiles set handicap_index=0 where id=$1',[id]);
  await f.as(f.whitePartner,"update public.profiles set display_name='Missing Index Golfer' where id=$1",[f.whitePartner]);
  const pair = randomUUID(), awkwardName = '<img src=x> afternoon';
  await f.as(f.admin,"select public.save_pair_scramble_match($1,$2,0,$3,$4,$5,$6,$7,'split',true)",
    [f.tournament,pair,awkwardName,f.tee.course_id,f.tee.id,[f.blue,f.bluePartner],[f.white,f.whitePartner]]);
  await f.as(f.white,"select public.submit_pair_scramble_gross($1,$2,1,'silver',10,4)",[f.tournament,pair]);
  const [{id:contest}] = await f.as(f.admin,"select public.start_skills_contest($1,'cradle') as id",[f.tournament]);
  const match = await f.plan(), round = await f.openRound(f.blue,match.id);
  await f.saveScores(f.blue,round,[{hole_number:1,gross_score:4}]);
  const {page,calls} = await visit(t,{edition:f.tournament,user:f.bluePartner,rpc:async args=>{
    try {
      const [row] = await f.as(f.bluePartner,'select public.get_organizer_attention(target_tournament_id => $1,page_number => $2) as data',[args.target_tournament_id,args.page_number]);
      return {data:row.data,error:null};
    } catch (e) { return {data:null,error:{code:e.code,message:e.message}}; }
  }});
  const pairUrl = link(f.tournament,'pairs',`pair=${pair}&nine=2`), matchUrl = link(f.tournament,'scorecards',`match=${match.id}`);
  await expect(page.getByRole('status')).toContainText('4');
  assert.deepEqual(await hrefs(page), [link(f.tournament,'roster',`member=${f.whitePartner}`),pairUrl,matchUrl,link(f.tournament,'skills','contest=cradle')]);
  await expect(page.getByRole('link',{name:/Missing Index Golfer/})).toContainText('Handicap not entered');
  await expect(page.getByRole('link',{name:/afternoon.*Back 9/i})).toContainText(awkwardName);
  assert.equal(await page.locator('img,form').count(),0);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),320);
  for (const control of await page.locator('a:visible,button:visible').all()) assert.ok((await control.boundingBox()).height>=44,'phone touch target');
  assert.equal(calls.length,1,'one bounded reader on mount, never a roster or history read');
  await f.as(f.admin,"select public.end_skills_without_points($1,$2,1,array[0,0,0]::numeric[],'Stopped play')",[f.tournament,contest]);
  await f.as(f.bluePartner,'select public.set_tournament_member_handicap($1,$2,0)',[f.tournament,f.whitePartner]);
  await button(page,'Refresh checklist').click();
  await expect(page.getByRole('status')).toContainText('2');
  assert.deepEqual(await hrefs(page), [pairUrl,matchUrl]);
  assert.equal(calls.length,2);
  await page.locator('main').evaluate(el=>{el.dataset.adminRoute='pairs';});
  await expect(page.locator('[data-attention-list] li')).toHaveCount(0);
  await f.as(f.admin,"select public.set_tournament_member_role($1,$2,'player')",[f.tournament,f.bluePartner]);
  await page.locator('main').evaluate(el=>{el.dataset.adminRoute='attention';});
  await expect(page.getByRole('status')).toContainText('Organizer access is required');
  assert.deepEqual(await hrefs(page),[]);
  assert.equal(calls.length,3,'return verifies a revoked organizer again, rather than replaying private rows');
});
