import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import { draftFixture } from './fixtures/captain-draft.mjs';

let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome' }); });
after(async () => { await browser?.close(); });
const origin = 'http://127.0.0.1';
const rpcArgs = {
  get_captain_draft: ['target_tournament_id'],
  start_captain_draft: ['target_tournament_id','blue_captain_id','white_captain_id','pool_ids','first_side','pick_order'],
  pick_captain_draft: ['target_tournament_id','player_id','expected_version'],
  close_captain_draft: ['target_tournament_id','expected_version'],
};

async function fixture(t) {
  const f = await draftFixture();
  t.after(() => f.db.close());
  return f;
}

// The only transport is a named-argument RPC bridge into real authenticated
// PGlite transactions. The identity belongs to the page, not its RPC payload.
async function openTool(t, f, viewer, mode, control = {}) {
  const page = await browser.newPage({ viewport: { width: 375, height: 720 }, serviceWorkers:'block' });
  page.setDefaultTimeout(5000);
  if (control.clock) await page.clock.install();
  t.after(() => page.close());
  const errors = [], calls = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', async route => {
    const href = route.request().url();
    if (href === `${origin}/`) return route.fulfill({ contentType:'text/html', body:'<!doctype html><meta name="viewport" content="width=device-width"><main id="host"></main>' });
    if (href === `${origin}/src/captain-draft.js`) {
      try { return await route.fulfill({ contentType:'text/javascript', body:await readFile(new URL('../src/captain-draft.js',import.meta.url)) }); }
      catch { return route.fulfill({ status:404, body:'Missing draft module' }); }
    }
    return route.abort();
  });
  await page.exposeFunction('draftRpc', async (name,a) => {
    const keys = rpcArgs[name];
    assert.ok(keys, `Unexpected RPC: ${name}`);
    assert.deepEqual(Object.keys(a).sort(), [...keys].sort());
    calls.push({ name, a });
    await control.beforeRpc?.(name);
    if (control.failRead && name==='get_captain_draft') return { data:null,error:{ message:'Offline' } };
    try {
      const args = keys.map((key,i) => `${key} => $${i+1}`).join(',');
      const [{ state }] = await f.as(viewer,`select public.${name}(${args}) as state`,keys.map(key => a[key]));
      if (control.loseAck===name) return { data:null,error:{ message:'Connection lost after request' } };
      return { data:state,error:null };
    } catch (e) { return { data:null,error:{ message:e.message, code:e.code } }; }
  });
  await page.goto(origin);
  await page.evaluate(async ({viewer,mode,event}) => {
    window.visible = true;
    window.controller = new AbortController();
    const { mount } = await import('/src/captain-draft.js');
    window.dispose = await mount(document.querySelector('#host'), { client:{ rpc:window.draftRpc },
      tournament:{ id:event,name:'Synthetic Cup' },userId:viewer,mode,players:[],courses:[],
      signal:window.controller.signal,isVisible:()=>window.visible });
  }, { viewer,mode,event:f.tournament });
  t.after(() => assert.deepEqual(errors,[]));
  return {page,calls};
}

test('member and pending pages never offer organizer setup; simply mounting writes nothing', async t => {
  const f = await fixture(t);
  const member = await openTool(t,f,f.golfers[0],'admin'); // Stale/mistaken route is not permission.
  const pending = await openTool(t,f,f.pending,'member');
  for (const {page,calls} of [member,pending]) {
    assert.deepEqual(calls.map(c => c.name), ['get_captain_draft']);
    await expect(page.getByRole('button',{name:'Refresh',exact:true})).toBeVisible();
    await expect(page.getByRole('button',{name:'Start draft'})).toHaveCount(0);
    await expect(page.getByLabel('Blue captain')).toHaveCount(0);
  }
  await expect(member.page.locator('.competition-tool')).toContainText(/not started/i);
  await expect(pending.page.getByRole('status')).toContainText(/access required/i);
  await expect(pending.page.locator('main')).not.toContainText('Roster guest');
  assert.equal((await f.read(f.organizer)).status,'not_started');
});

test('organizer starts only the selected golfers; refresh preserves untouched setup and names are plain text', async t => {
  const f = await fixture(t);
  const name = '<img src=x onerror=alert(1)> Golfer';
  await f.db.query('update public.profiles set display_name=$2 where id=$1',[f.golfers[2],name]);
  const { page,calls } = await openTool(t,f,f.organizer,'admin');
  const start = page.getByRole('button',{name:'Start draft',exact:true});
  await expect(start).toBeDisabled();
  await page.getByLabel('Blue captain',{exact:true}).selectOption(f.golfers[0]);
  await page.getByLabel('White captain',{exact:true}).selectOption(f.golfers[1]);
  await page.getByLabel('First pick',{exact:true}).selectOption('silver');
  await page.getByLabel('Pick order',{exact:true}).selectOption('snake');
  await page.getByText(/^Participating pool/).click();
  await expect(page.getByRole('checkbox',{name:'Roster guest',exact:true})).toHaveCount(0);
  await page.getByRole('checkbox',{name,exact:true}).check();
  await page.getByRole('checkbox',{name:'Golfer 4',exact:true}).check();
  await expect(page.getByRole('checkbox',{name:'Organizer',exact:true})).not.toBeChecked();
  await page.getByRole('button',{name:'Refresh',exact:true}).click();
  await expect(page.getByLabel('White captain',{exact:true})).toHaveValue(f.golfers[1]);
  await expect(page.getByRole('checkbox',{name,exact:true})).toBeChecked();
  assert.equal((await f.read(f.organizer)).status,'not_started');
  await start.click();
  await expect(page.getByText(/Pick 1: White/)).toBeVisible();
  await expect(page.getByRole('button',{name:'Confirm pick'})).toHaveCount(0);
  await expect(page.locator('img')).toHaveCount(0);
  const request = calls.find(c => c.name==='start_captain_draft');
  assert.deepEqual(new Set(request.a.pool_ids), new Set(f.golfers.slice(2,4)));
  assert.equal(request.a.first_side,'silver'); assert.equal(request.a.pick_order,'snake');
  assert.equal((await f.read(f.organizer)).entries.length,4);
});

const seedOpen = (f, pool) => f.as(f.organizer,"select public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating')",
  [f.tournament,...f.golfers.slice(0,2),pool]);

test('only the on-turn captain can choose; wrong-turn viewers see teams and remaining pool, then can resume and finish', async t => {
  const f = await fixture(t);
  const [blue,white,third,fourth] = f.golfers;
  await seedOpen(f,[third,fourth]);
  const spectator = await openTool(t,f,f.spectator,'member');
  const wrong = await openTool(t,f,white,'member');
  const captain = await openTool(t,f,blue,'member');
  for (const {page} of [spectator,wrong]) {
    await expect(page.getByText(/Pick 1: Blue/)).toBeVisible();
    await expect(page.getByRole('button',{name:'Confirm pick'})).toHaveCount(0);
    await expect(page.getByRole('button',{name:/close draft/i})).toHaveCount(0);
    await page.getByText('Available players (2)',{exact:true}).click();
    await expect(page.getByText('Golfer 4',{exact:true})).toBeVisible();
  }
  await captain.page.getByLabel('Choose player',{exact:true}).selectOption(third);
  await captain.page.getByRole('button',{name:'Confirm pick',exact:true}).click();
  await expect(captain.page.getByText(/Pick 2: White/)).toBeVisible();
  await expect(captain.page.getByLabel('Choose player',{exact:true})).toHaveCount(0);
  const { page: reopened } = await openTool(t,f,white,'member');
  await reopened.getByText(/^Blue team \(/).click();
  await expect(reopened.getByText('Golfer 3',{exact:true})).toBeVisible();
  await reopened.getByLabel('Choose player',{exact:true}).selectOption(fourth);
  await reopened.getByRole('button',{name:'Confirm pick',exact:true}).click();
  await expect(reopened.getByText('Draft complete.',{exact:true})).toBeVisible();
  await expect(reopened.getByRole('button',{name:'Confirm pick'})).toHaveCount(0);
  await reopened.getByText('Pick history (2)',{exact:true}).click();
  await expect(reopened.getByText('White: Golfer 4',{exact:true})).toBeVisible();
  await spectator.page.getByRole('button',{name:'Refresh',exact:true}).click();
  await expect(spectator.page.getByText('Draft complete.',{exact:true})).toBeVisible();
  assert.deepEqual((await f.read(f.spectator)).entries.filter(e => e.pick_no).map(e => e.id), [third,fourth]);
});

test('open-only polling respects section/tab visibility, focused choices and cleanup, including an in-flight read', async t => {
  const f = await fixture(t);
  const [blue,,third,fourth] = f.golfers;
  const control = { clock:true };
  const { page,calls } = await openTool(t,f,blue,'member',control);
  const tick = () => page.clock.fastForward(31_000);
  await tick(); assert.equal(calls.length,1,'no empty-draft polling');
  await seedOpen(f,[third,fourth]);
  await page.getByRole('button',{name:'Refresh',exact:true}).click();
  const choose = page.getByLabel('Choose player',{exact:true});
  await expect(choose).toBeVisible();
  await page.evaluate(() => { window.visible=false; }); await tick(); assert.equal(calls.length,2);
  await page.evaluate(() => { window.visible=true; Object.defineProperty(document,'hidden',{ configurable:true,value:true }); });
  await tick(); assert.equal(calls.length,2);
  await page.evaluate(() => { delete document.hidden; });
  let release;
  control.beforeRpc = () => new Promise(resolve => { release=resolve; });
  await tick(); await expect.poll(() => calls.length).toBe(3);
  // Change unrelated true state while the read is held, then start choosing.
  await f.as(f.organizer,"select public.set_tournament_member_team($1,$2,'cardinal')",[f.tournament,f.spectator]);
  await choose.focus(); await choose.selectOption(third);
  release(); control.beforeRpc=null;
  await page.waitForFunction(() => document.activeElement?.tagName==='SELECT');
  await tick(); await expect(choose).toBeFocused(); await expect(choose).toHaveValue(third);
  assert.equal(calls.length,3,'no refresh while choosing');
  await page.getByRole('button',{name:'Refresh',exact:true}).click();
  await expect(choose).toHaveValue(third); await expect(page.getByText('Blue team (2)',{exact:true})).toBeVisible();
  const count = calls.length;
  await page.evaluate(() => { window.controller.abort(); });
  await tick(); assert.equal(calls.length,count); await expect(page.locator('#host')).toBeEmpty();
});

test('ending early needs organizer confirmation, keeps assignments and stops polling', async t => {
  const f = await fixture(t);
  await seedOpen(f,f.golfers.slice(2,5));
  await f.as(f.golfers[0],'select public.pick_captain_draft($1,$2,1)',[f.tournament,f.golfers[2]]);
  const before = await f.memberships();
  const {page,calls} = await openTool(t,f,f.organizer,'admin',{clock:true});
  const reveal = page.getByText('Close draft early',{exact:true});
  await reveal.click(); await expect(page.getByText(/cannot be restarted/i)).toBeVisible();
  await page.getByRole('button',{name:'Cancel',exact:true}).click();
  assert.equal((await f.read(f.organizer)).status,'open');
  await reveal.click(); await page.getByRole('button',{name:'Close and keep picks',exact:true}).click();
  await expect(page.getByText('Draft closed. Recorded picks have been kept.')).toBeVisible();
  assert.deepEqual(await f.memberships(),before);
  const n=calls.length; await page.clock.fastForward(120_000); assert.equal(calls.length,n);
});

test('losing a committed pick response rereads without resubmitting and notifies the host about the new version', async t => {
  const f = await fixture(t);
  const [blue,,third,fourth] = f.golfers;
  await seedOpen(f,[third,fourth]);
  const {page,calls} = await openTool(t,f,blue,'member',{loseAck:'pick_captain_draft'});
  await page.evaluate(() => { window.changes=[]; document.addEventListener('captain-draft:changed',e => window.changes.push(e.detail)); });
  await page.getByLabel('Choose player',{exact:true}).selectOption(third);
  await page.getByRole('button',{name:'Confirm pick',exact:true}).click();
  await expect(page.getByText(/Pick 2: White/)).toBeVisible();
  await expect(page.getByRole('status')).toContainText(/latest draft/i);
  assert.deepEqual(calls.map(c => c.name), ['get_captain_draft','pick_captain_draft','get_captain_draft']);
  assert.deepEqual(await page.evaluate(() => window.changes), [{tournamentId:f.tournament,version:2}]);
  assert.equal((await f.read(blue)).entries.find(e => e.id===third).pick_no,1);
});

test('no eligible pool explains what is missing instead of offering a dead setup form', async t => {
  const f = await fixture(t);
  await f.db.query("update public.tournament_memberships set team='silver' where tournament_id=$1 and status='active'",[f.tournament]);
  const {page,calls} = await openTool(t,f,f.organizer,'admin');
  await expect(page.getByText(/at least one other unassigned golfer/i)).toBeVisible();
  await expect(page.getByLabel('Blue captain',{exact:true})).toHaveCount(0);
  assert.deepEqual(calls.map(c => c.name), ['get_captain_draft']);
});

test('pending pick suppresses duplicate submits; a later roster change does not erase the named draft captains', async t => {
  const f = await fixture(t);
  const [blue,white,third] = f.golfers;
  await seedOpen(f,[third]);
  let release;
  const {page,calls} = await openTool(t,f,blue,'member',{beforeRpc:name => name==='pick_captain_draft'
    ? new Promise(resolve => { release=resolve; }) : undefined});
  await page.getByLabel('Choose player',{exact:true}).selectOption(third);
  await page.getByRole('button',{name:'Confirm pick',exact:true}).click();
  await expect(page.getByRole('status')).toContainText('Saving');
  await expect(page.getByRole('button',{name:'Refresh',exact:true})).toBeDisabled();
  await page.locator('form').evaluate(form => form.requestSubmit());
  assert.equal(calls.filter(c => c.name==='pick_captain_draft').length,1);
  release(); await expect(page.getByText('Draft complete.',{exact:true})).toBeVisible();
  await f.as(f.organizer,"select public.delete_tournament_membership($1,$2,'Leaving roster')",[f.tournament,white]);
  await page.getByRole('button',{name:'Refresh',exact:true}).click();
  await expect(page.getByText('Captains: Blue — Golfer 1 · White — Golfer 2',{exact:true})).toBeVisible();
  assert.equal((await f.read(blue)).roster.some(p => p.id===white),false);
});
