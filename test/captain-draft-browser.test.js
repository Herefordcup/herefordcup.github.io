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
  is_tournament_admin: ['target_tournament_id'],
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
    if (href === `${origin}/`) {
      const styles = control.styled ? ['styles','portal','competition-tools','draft-board'].map(s=>`<link rel="stylesheet" href="/${s}.css">`).join('') : '';
      const host=`<div id="host"${control.styled?' class="competition-tool"':''}></div>`;
      const panel=mode==='admin' ? `<section id="adminContent" data-admin-route="draft">${host}</section>`
        : `<section data-view="cup"><details class="member-card competition-disclosure" data-competition-member="draft" open><summary>Captain draft</summary>${host}</details></section>`;
      return route.fulfill({contentType:'text/html',body:`<!doctype html><meta name="viewport" content="width=device-width">${styles}<main class="portal-main">${panel}</main>`});
    }
    const url=new URL(href);
    if (control.styled && url.hostname==='fonts.googleapis.com') return route.fulfill({contentType:'text/css',body:''});
    if (control.styled && url.origin===origin && /^\/(?:styles|portal|competition-tools|draft-board)\.css$/.test(url.pathname)) {
      try { return await route.fulfill({contentType:'text/css',body:await readFile(new URL(`..${url.pathname}`,import.meta.url))}); }
      catch { return route.fulfill({status:404,body:'Missing stylesheet'}); }
    }
    if (href === `${origin}/src/captain-draft.js`) {
      try { return await route.fulfill({ contentType:'text/javascript', body:await readFile(new URL('../src/captain-draft.js',import.meta.url)) }); }
      catch { return route.fulfill({ status:404, body:'Missing draft module' }); }
    }
    return route.abort();
  });
  await page.exposeFunction('draftRpc', async (name,a) => {
    const keys = name==='start_captain_draft' && Object.hasOwn(a,'expected_teams')
      ? [...rpcArgs.start_captain_draft,'expected_teams'] : rpcArgs[name];
    assert.ok(keys, `Unexpected RPC: ${name}`);
    assert.deepEqual(Object.keys(a).sort(), [...keys].sort());
    assert.equal(a.target_tournament_id,f.tournament);
    calls.push({ name, a });
    await control.beforeRpc?.(name);
    if (name==='is_tournament_admin' && control.roleReply) return control.roleReply;
    if (control.failRead && name==='get_captain_draft') return { data:null,error:{ message:'Offline' } };
    try {
      const args = keys.map((key,i) => `${key} => $${i+1}`).join(',');
      const [{ state }] = await f.as(viewer,`select public.${name}(${args}) as state`,keys.map(key => key==='expected_teams'?JSON.stringify(a[key]):a[key]));
      if (control.loseAck===name) return { data:null,error:{ message:'Connection lost after request' } };
      return { data:state,error:null };
    } catch (e) { return { data:null,error:{ message:e.message, code:e.code } }; }
  });
  if (control.refreshPlayers) await page.exposeFunction('refreshDraftPlayers',control.refreshPlayers);
  await page.goto(origin);
  await page.evaluate(async ({viewer,mode,event,players}) => {
    window.visible = true;
    window.controller = new AbortController();
    const { mount } = await import('/src/captain-draft.js');
    const host=document.querySelector('#host');
    window.dispose = await mount(host, { client:{ rpc:window.draftRpc },
      tournament:{ id:event,name:'Synthetic Cup' },userId:viewer,mode,players,refreshPlayers:window.refreshDraftPlayers,courses:[],
      signal:window.controller.signal,isVisible:()=>window.visible && host.checkVisibility() && (mode!=='member' || host.closest('details').open) });
  }, { viewer,mode,event:f.tournament,players:control.players });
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
  await expect(page.getByRole('checkbox',{name:'Roster guest · Team White',exact:true})).not.toBeChecked();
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

// Reproduce a preseason 3 Blue / 1 White without using anyone's live account.
async function presetFour(t) {
  const f=await draftFixture(65); t.after(()=>f.db.close());
  const ids=f.golfers.slice(0,4);
  await f.db.query('delete from public.tournament_memberships where tournament_id=$1 and not (user_id=any($2::uuid[]))',[f.tournament,ids]);
  for (const [i,id] of ids.entries()) await f.member(id,{team:i===0?'silver':'cardinal'});
  return f;
}

test('four preassigned golfers are selectable and the organizer sees precisely what Start will replace without changing a team',async t=>{
  const f=await presetFour(t), [blue,white]=f.golfers;
  const before=await f.memberships();
  const {page,calls}=await openTool(t,f,f.admin,'admin');
  const start=page.getByRole('button',{name:'Start draft',exact:true});
  await expect(page.getByLabel('Blue captain',{exact:true})).toBeVisible({timeout:1500});
  await page.getByLabel('Blue captain',{exact:true}).selectOption(blue);
  await page.getByLabel('White captain',{exact:true}).selectOption(white);
  await page.getByLabel('First pick',{exact:true}).selectOption('cardinal');
  await page.getByText(/^Participating pool/).click();
  await expect(page.getByRole('checkbox',{name:'Golfer 1 · Team White',exact:true})).toBeDisabled();
  const third=page.getByRole('checkbox',{name:'Golfer 3 · Team Blue',exact:true});
  const fourth=page.getByRole('checkbox',{name:'Golfer 4 · Team Blue',exact:true});
  await third.check();
  const preview=page.getByRole('group',{name:'Preset teams that will change'});
  await expect(preview.getByRole('listitem')).toHaveText(['Golfer 1: Team White → Team Blue (captain)','Golfer 2: Team Blue → Team White (captain)','Golfer 3: Team Blue → available to pick']);
  await expect(fourth).not.toBeChecked(); await fourth.check(); await third.uncheck();
  await expect(preview.getByRole('listitem')).toHaveText(['Golfer 1: Team White → Team Blue (captain)','Golfer 2: Team Blue → Team White (captain)','Golfer 4: Team Blue → available to pick']);
  await expect(start).toBeEnabled(); await page.getByRole('button',{name:'Refresh',exact:true}).click();
  await expect(fourth).toBeChecked();
  assert.deepEqual(await f.memberships(),before);
  assert.equal((await f.read(white)).status,'not_started');
  assert.ok(calls.every(call=>call.name==='get_captain_draft'));
});

// The hub provides a scoped projection, not the draft RPC's roster and not a permission claim.
const activePlayers = (f,viewer) => f.as(viewer,`select m.user_id as id,p.display_name as name,m.team,p.handicap_index::float8 as handicap
  from public.tournament_memberships m join public.profiles p on p.id=m.user_id
  where m.tournament_id=$1 and m.status='active' order by m.user_id`,[f.tournament]);
const setIndex = (f,who,value) => f.as(f.organizer,'select * from public.set_tournament_member_handicap($1,$2,$3)',[f.tournament,who,value]);
const choosePlayer = page => page.getByRole('combobox',{name:'Choose player',exact:true});
const pickOption = (page,id) => choosePlayer(page).locator(`option[value="${id}"]`);

test('four-preset draft through Chrome notifies the first pick before the next turn and both captains only after the final pick',async t=>{
  const f=await presetFour(t), [blue,white,first,last]=f.golfers;
  const players=f.golfers.slice(0,4).map((id,i)=>({id,name:`Golfer ${i+1}`}));
  const {page,calls}=await openTool(t,f,f.admin,'admin');
  const {startFourPresetDraft}=await import('../e2e/helpers/competition-journey.mjs');
  assert.equal(typeof startFourPresetDraft,'function','the hosted and local journeys must drive the actual preset-aware setup');
  const fixture={tournament:{id:f.tournament},players,read:{memberships:f.memberships}};
  await startFourPresetDraft(page.locator('#host'),fixture);
  const starts=calls.filter(c=>c.name==='start_captain_draft');
  assert.equal(starts.length,1); assert.deepEqual(starts[0].a.expected_teams,{[blue]:'silver',[white]:'cardinal',[first]:'cardinal',[last]:'cardinal'});
  const notices=async()=>(await f.rows("select recipient_user_id,subject,body from public.notification_jobs where tournament_id=$1 and notification_type='draft_pick'",[f.tournament]));
  assert.deepEqual(await notices(),[]);
  const one=await openTool(t,f,blue,'member'),two=await openTool(t,f,white,'member');
  await choosePlayer(one.page).selectOption(first); await one.page.getByRole('button',{name:'Confirm pick',exact:true}).click();
  await expect(one.page.getByText(/Pick 2: White/)).toBeVisible();
  assert.deepEqual((await notices()).map(n=>[n.recipient_user_id,n.subject]),[[first,'You were drafted to Team Blue']]);
  await two.page.getByRole('button',{name:'Refresh',exact:true}).click();
  await choosePlayer(two.page).selectOption(last); await two.page.getByRole('button',{name:'Confirm pick',exact:true}).click();
  await expect(two.page.getByText('Draft complete.',{exact:true})).toBeVisible();
  const done=await f.read(last),jobs=await notices();
  assert.deepEqual(done.entries.filter(p=>p.pick_no).map(p=>[p.id,p.side]),[[first,'cardinal'],[last,'silver']]);
  assert.deepEqual(Object.fromEntries(done.roster.map(p=>[p.id,p.team])),{[blue]:'cardinal',[white]:'silver',[first]:'cardinal',[last]:'silver'});
  assert.deepEqual(jobs.map(n=>n.recipient_user_id).sort(),[blue,white,first,last].sort());
  assert.equal(jobs.find(n=>n.recipient_user_id===last).subject,'You were drafted to Team White');
  for (const [captain,team,names,opponents] of [[blue,'Blue',['Golfer 1','Golfer 3'],['Golfer 2','Golfer 4']],[white,'White',['Golfer 2','Golfer 4'],['Golfer 1','Golfer 3']]]) {
    const email=jobs.find(n=>n.recipient_user_id===captain);
    assert.equal(email.subject,`Captain, here’s your Team ${team} roster`);
    assert.ok(names.every(s=>email.body.includes(s)) && opponents.every(s=>!email.body.includes(s)));
  }
});

test('both captains see actual handicap indexes in their pick options, not zero for an unknown or legacy value', async t => {
  const f = await fixture(t);
  const [blue,white,plus,scratch,regular,unknown,legacy] = f.golfers;
  await setIndex(f,plus,-2.4); await setIndex(f,scratch,0); await setIndex(f,regular,13.7);
  await seedOpen(f,[plus,scratch,regular,unknown,legacy]);
  const playersFor = async viewer => (await activePlayers(f,viewer)).map(p => {
    // The hub maps a not-entered index to null; older projections can omit handicap entirely.
    if (p.id===unknown) return {...p,handicap:null};
    if (p.id===legacy) return {id:p.id,name:p.name,team:p.team};
    return p;
  });
  const captain = await openTool(t,f,blue,'member',{players:await playersFor(blue)});
  const waiting = await openTool(t,f,white,'member',{players:await playersFor(white)});
  const verify = async page => {
    await expect(pickOption(page,scratch)).toHaveText('Golfer 4 · Index 0.0');
    await expect(pickOption(page,regular)).toHaveText('Golfer 5 · Index 13.7');
    await expect(pickOption(page,unknown)).toHaveText('Golfer 6 · Index unavailable');
    await expect(pickOption(page,legacy)).toHaveText('Golfer 7 · Index unavailable');
    await expect(pickOption(page,f.pending)).toHaveCount(0);
  };
  await expect(choosePlayer(waiting.page)).toHaveCount(0);
  await expect(pickOption(captain.page,plus)).toHaveText('Golfer 3 · Index +2.4');
  await verify(captain.page);
  await choosePlayer(captain.page).selectOption(plus);
  await captain.page.getByRole('button',{name:'Confirm pick',exact:true}).click();
  await expect(captain.page.getByText(/Pick 2: White/)).toBeVisible();
  await waiting.page.getByRole('button',{name:'Refresh',exact:true}).click();
  await verify(waiting.page);
  await choosePlayer(waiting.page).selectOption(scratch);
  await waiting.page.getByRole('button',{name:'Confirm pick',exact:true}).click();
  await expect(waiting.page.getByText(/Pick 3: Blue/)).toBeVisible();
  assert.deepEqual((await f.read(white)).entries.filter(p=>p.pick_no).map(p=>[p.id,p.side]),[[plus,'cardinal'],[scratch,'silver']]);
});

test('Refresh updates an unchanged draft’s indexes without losing a selection, trusting stale roster rows or fabricating scratch', async t => {
  const f = await fixture(t);
  const [blue,,player,other] = f.golfers;
  await seedOpen(f,[player,other]); await setIndex(f,player,6.1);
  let reads=0, offline=false;
  const roster = async () => (await activePlayers(f,blue)).map(p=>p.id===other?{...p,handicap:'  '}:p)
    .concat({id:f.pending,name:'Never display this cached name',handicap:32.7,team:'silver'});
  const {page,calls} = await openTool(t,f,blue,'member',{players:await roster(), refreshPlayers:async()=>{
    reads++; if (offline) throw new Error('Roster temporarily unavailable'); return roster();
  }});
  assert.equal(reads,0,'the hub already supplied a fresh roster at mount');
  const choose=choosePlayer(page), refresh=page.getByRole('button',{name:'Refresh',exact:true});
  await choose.selectOption(player); await setIndex(f,player,-1.2);
  await refresh.click(); await expect(pickOption(page,player)).toHaveText('Golfer 3 · Index +1.2');
  await expect(choose).toHaveValue(player); await expect(pickOption(page,other)).toHaveText('Golfer 4 · Index unavailable');
  await expect(page.locator('main')).not.toContainText('Never display');
  offline=true; await refresh.click(); await expect(pickOption(page,player)).toHaveText('Golfer 3 · Index unavailable');
  await expect(choose).toHaveValue(player);
  offline=false; await refresh.click(); await expect(pickOption(page,player)).toHaveText('Golfer 3 · Index +1.2');
  assert.equal(reads,3); assert.ok(calls.every(call=>call.name==='get_captain_draft'));
});

test('team boards show current rosters, counts and indexes side by side or stacked, with a keyboard pick on a short phone', async t => {
  const f = await fixture(t);
  const [blue,white,player,other] = f.golfers;
  const longName='Zachariah'+'McAllister'.repeat(5);
  await f.db.query('update public.profiles set display_name=$2 where id=$1',[player,longName]);
  await setIndex(f,blue,-0.5); await setIndex(f,player,12.8);
  await seedOpen(f,[player,other]);
  const players=(await activePlayers(f,blue)).map(p=>p.id===f.spectator?{...p,handicap:null}:p);
  const {page} = await openTool(t,f,blue,'member',{players,styled:true});
  const blueTeam=page.getByRole('region',{name:'Blue team',exact:true});
  const whiteTeam=page.getByRole('region',{name:'White team',exact:true});
  await expect(blueTeam.getByRole('heading',{name:'Blue team (1)'})).toBeVisible();
  await expect(whiteTeam.getByRole('heading',{name:'White team (2)'})).toBeVisible();
  await expect(blueTeam.getByRole('listitem').filter({hasText:'Golfer 1'})).toContainText('Index +0.5');
  await expect(whiteTeam.getByRole('listitem').filter({hasText:'Roster guest'})).toContainText(/outside draft.*Index unavailable/i);
  await expect(page.getByText('Your team: Blue',{exact:true})).toBeVisible();
  await expect(page.getByText(/Pick 1: Blue/)).toBeVisible();
  const availability=page.getByText('Available players (2)',{exact:true});
  await availability.focus(); await page.keyboard.press('Enter');
  await expect(page.getByRole('listitem').filter({hasText:longName})).toContainText('Index 12.8');
  const choose=choosePlayer(page),confirm=page.getByRole('button',{name:'Confirm pick',exact:true});
  await choose.focus(); await page.keyboard.press('End'); await expect(choose).toHaveValue(player);
  const selected=page.getByText(`Selected: ${longName} · Index 12.8`,{exact:true});
  await expect(selected).toBeVisible();
  for (const width of [960,390,320]) {
    await page.setViewportSize({width,height:520});
    const [left,right]=await page.locator('#host section[aria-label]').evaluateAll(regions=>regions.map(s=>s.getBoundingClientRect().toJSON()));
    const geometry=`${width}px: ${JSON.stringify([left,right])}`;
    if (width===960) assert.ok(left.y===right.y && left.right<=right.left,`two visible columns at desktop width, ${geometry}`);
    else assert.ok(left.bottom<=right.top,`one column on a phone, ${geometry}`);
    assert.equal(await page.evaluate(()=>Math.max(document.documentElement.scrollWidth,document.body.scrollWidth)),width);
    for (const control of [choose,confirm,availability]) assert.ok((await control.boundingBox()).height>=44);
    assert.ok(await selected.evaluate(e=>e.scrollWidth<=e.clientWidth),'full selected name and index wrap without clipping');
  }
  await choose.focus(); await page.keyboard.press('Tab'); await expect(confirm).toBeFocused(); await page.keyboard.press('Enter');
  await expect(page.getByText(/Pick 2: White/)).toBeVisible();
  await expect(blueTeam.getByRole('heading',{name:'Blue team (2)'})).toBeVisible();
  await expect(blueTeam.getByRole('listitem').filter({hasText:longName})).toContainText('Index 12.8');
  await expect(page.getByRole('status')).toBeFocused();
  await f.db.query('update public.profiles set display_name=$2 where id=$1',[player,'Current roster name']);
  await page.getByRole('button',{name:'Refresh',exact:true}).click();
  await expect(blueTeam.getByText('Current roster name',{exact:true})).toBeVisible();
  const history=page.getByText('Pick history (1)',{exact:true}); await history.focus(); await page.keyboard.press('Space');
  await expect(page.getByText(`Blue: ${longName}`,{exact:true})).toBeVisible();
  assert.equal((await f.read(white)).entries.find(e=>e.pick_no===1).id,player);
});

const fridayLink = page => page.getByRole('link',{name:'Build Friday pairings',exact:true});

test('last pick offers the exact Friday link to the edition organizer and a nonplaying global admin, not an ordinary admin-mode viewer', async t => {
  const f=await fixture(t), [blue,,last]=f.golfers;
  await f.as(f.organizer,"select public.set_tournament_member_role($1,$2,'admin')",[f.tournament,blue]);
  await f.db.query('delete from public.tournament_memberships where user_id=$1 and tournament_id=$2',[f.admin,f.tournament]);
  await seedOpen(f,[last]);
  const captain=await openTool(t,f,blue,'member'); // Verified organizers can finish from their playing surface.
  await expect(fridayLink(captain.page)).toHaveCount(0);
  await choosePlayer(captain.page).selectOption(last);
  await captain.page.getByRole('button',{name:'Confirm pick',exact:true}).click();
  await expect(captain.page.getByText('Draft complete.',{exact:true})).toBeVisible();
  const target=`admin.html?tool=friday&edition=${f.tournament}`;
  await expect(fridayLink(captain.page)).toHaveAttribute('href',target);
  const before=await f.memberships(), draft=await f.read(blue);
  assert.ok(!draft.roster.some(p=>p.id===f.admin));
  const global=await openTool(t,f,f.admin,'admin');
  await expect(fridayLink(global.page)).toHaveAttribute('href',target);
  const otherEvent=(await f.rows("insert into public.tournaments(name,slug,edition_year,status,created_by) values('Other Cup','other-for-handoff',2098,'open',$1) returning id",[f.admin]))[0].id;
  await f.member(f.spectator,{event:otherEvent,role:'admin'});
  const member=await openTool(t,f,f.spectator,'admin',{players:[{id:f.spectator,name:'Roster guest',team:'silver',role:'admin'}]});
  await expect(fridayLink(member.page)).toHaveCount(0);
  assert.deepEqual(member.calls.map(c=>c.name),['get_captain_draft','is_tournament_admin']);
  await expect(member.page.getByRole('button',{name:/start draft|confirm pick|close and keep picks/i})).toHaveCount(0);
  await global.page.route(`${origin}/${target}`,route=>route.fulfill({contentType:'text/html',body:'<main>Local route boundary</main>'}));
  await fridayLink(global.page).click(); await expect(global.page).toHaveURL(`${origin}/${target}`);
  assert.deepEqual(global.calls.map(c=>c.name),['get_captain_draft','is_tournament_admin']);
  assert.deepEqual((await f.memberships()).filter(m=>m.tournament_id===f.tournament),before.filter(m=>m.tournament_id===f.tournament));
  assert.deepEqual(await f.read(blue),draft);
});

test('a returning organizer cannot reuse a stale handoff after demotion, an unknown role response, or closing the edition', async t => {
  const f=await fixture(t), [blue,,player]=f.golfers;
  await seedOpen(f,[player]); await f.as(blue,'select public.pick_captain_draft($1,$2,1)',[f.tournament,player]);
  const {page,calls}=await openTool(t,f,f.organizer,'member');
  const top=page.getByText('Captain draft',{exact:true});
  await expect(fridayLink(page)).toBeVisible(); await top.click();
  await f.as(f.admin,"select public.set_tournament_member_role($1,$2,'admin')",[f.tournament,blue]);
  await f.as(f.admin,"select public.set_tournament_member_role($1,$2,'player')",[f.tournament,f.organizer]);
  await top.click();
  await expect.poll(()=>calls.filter(c=>c.name==='is_tournament_admin').length).toBe(2);
  await expect(fridayLink(page)).toHaveCount(0); await expect(page.getByText('Draft complete.',{exact:true})).toBeVisible();
  for (const roleReply of [{data:'true',error:null},{data:true,error:{message:'Access unavailable'}}]) {
    const failed=await openTool(t,f,f.admin,'admin',{roleReply});
    await expect(fridayLink(failed.page)).toHaveCount(0);
    await expect(failed.page.getByText('Draft complete.',{exact:true})).toBeVisible();
  }
  await f.db.query("update public.tournaments set status='archived' where id=$1",[f.tournament]);
  const archived=await openTool(t,f,f.admin,'admin');
  assert.equal((await f.read(f.admin)).writable,false);
  await expect(fridayLink(archived.page)).toHaveCount(0);
});

test('early close distinguishes eligible Friday sides from undrafted, changed and inactive members without rewriting history', async t => {
  const f=await fixture(t), [blue,,picked,manual,departed]=f.golfers;
  await seedOpen(f,[picked,manual,departed]);
  await f.as(blue,'select public.pick_captain_draft($1,$2,1)',[f.tournament,picked]);
  const before=await f.read(f.organizer);
  const {page}=await openTool(t,f,f.organizer,'admin',{players:await activePlayers(f,f.organizer)});
  await expect(fridayLink(page)).toHaveCount(0);
  await page.getByText('Close draft early',{exact:true}).click();
  await page.getByRole('button',{name:'Close and keep picks',exact:true}).click();
  await expect(page.getByText(/Friday pairings: 3 eligible \(2 Blue, 1 White\).*Undrafted: 2 \(not included\)/)).toBeVisible();
  await expect(fridayLink(page)).toHaveAttribute('href',`admin.html?tool=friday&edition=${f.tournament}`);
  await f.as(f.organizer,"select public.set_tournament_member_team($1,$2,'silver')",[f.tournament,manual]);
  await f.as(f.organizer,"select public.set_tournament_member_team($1,$2,'silver')",[f.tournament,picked]);
  await f.as(f.organizer,"select public.delete_tournament_membership($1,$2,'Not attending')",[f.tournament,departed]);
  await page.getByRole('button',{name:'Refresh',exact:true}).click();
  await expect(page.getByText(/Friday pairings: 2 eligible \(1 Blue, 1 White\).*Undrafted: 2 \(not included\).*No longer active on their recorded side: 1/)).toBeVisible();
  const currentWhite=page.getByRole('region',{name:'White team',exact:true});
  await expect(currentWhite.getByRole('listitem').filter({hasText:'Golfer 4'})).toContainText('Not drafted');
  await expect(currentWhite.getByRole('listitem').filter({hasText:'Golfer 3'})).toContainText('Draft side: Blue');
  await page.getByText('Not drafted (1)',{exact:true}).click();
  await expect(page.locator('details[open]')).toContainText('Golfer 4');
  await expect(page.locator('main')).not.toContainText('Golfer 5');
  await page.getByText('Pick history (1)',{exact:true}).click();
  await expect(page.getByText('Blue: Golfer 3',{exact:true})).toBeVisible();
  assert.deepEqual((await f.read(f.organizer)).entries,before.entries);
});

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

test('fewer than three active golfers explains what is missing instead of offering a dead setup form', async t => {
  const f = await fixture(t);
  await f.db.query('delete from public.tournament_memberships where tournament_id=$1 and not (user_id=any($2::uuid[]))',[f.tournament,f.golfers.slice(0,2)]);
  const {page,calls} = await openTool(t,f,f.admin,'admin');
  await expect(page.getByText(/two captains and at least one other active golfer/i)).toBeVisible();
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
