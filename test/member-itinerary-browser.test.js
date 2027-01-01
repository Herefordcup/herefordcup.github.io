import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import { selectActiveTournament } from '../src/member.js';

const root = new URL('../', import.meta.url);
const origin = 'http://127.0.0.1';
const tournament = { id: 'trip', name: 'Hereford Cup', edition_year: 2027, status: 'open', starts_on: '2027-03-18', ends_on: '2027-03-21' };
const events = [
  { title: 'Airport shuttle pickup', starts_at: '2027-03-21T17:30:00Z', event_type: 'travel', time_precision: 'approximate' },
  { title: 'Dinner at The Deuce', starts_at: '2027-03-19T00:00:00Z', event_type: 'meal' },
  { title: 'Pinehurst No. 3', starts_at: '2027-03-19T12:00:00Z', ends_at: '2027-03-19T12:32:00Z', event_type: 'golf', is_competitive: true, public_details: 'Team competition begins.', notes: 'Team competition begins.' },
  { title: 'Tobacco Road', starts_at: '2027-03-18T17:00:00Z', event_type: 'golf', time_precision: 'tbd', courses: { name: 'Tobacco Road Golf Club' }, public_details: 'Optional, non-competition round.', notes: 'Meet the group at the clubhouse.' },
  { title: 'The Cradle', starts_at: '2027-03-20T21:20:00Z', event_type: 'golf' },
];

let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome' }); });
after(async () => { await browser?.close(); });

// Exercise the real portal HTML, scripts, CSS and membership gate. Only the
// transport is a fixture. No production session, data or external network.
async function openHome(t, { width = 390, rows = events, membership = 'active', competitionProbe = false, archiveOnlyAdmin = false, now = '2027-03-15T10:00:00Z', edition = tournament } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 844 }, timezoneId: 'Asia/Tokyo', serviceWorkers: 'block' });
  await page.clock.setFixedTime(new Date(now));
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const data = { tournament: edition, memberships: [{ tournaments: edition, status: membership, role: 'player', team: 'silver' }],
    profile: { id: 'player', role: 'player', display_name: 'Fixture Player' }, events: rows,
    assignments: [], matches: [], segments: [], rules: [], commentaries: [], statistics: [], courses: [], players: [], rounds: [], scrambleSquads: [], holeOutcomes: [] };
  if(archiveOnlyAdmin) {
    data.profile.role='admin';
    data.memberships=[{tournaments:{id:'shared-2099',name:'Disposable Hereford Cup E2E',edition_year:2099,status:'open'},status:'active',role:'admin',team:'cardinal'}];
    data.tournament=selectActiveTournament(data.memberships);
    assert.equal(data.tournament,null); data.events=[];
  }
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || route.request().method() !== 'GET' || !/^\/(portal\.html|[\w-]+\.css|src\/[\w-]+\.js|assets\/icon\.svg)$/.test(url.pathname)) return route.abort();
    const js = body => route.fulfill({ contentType: 'text/javascript', body });
    if (competitionProbe && ['/src/captain-draft.js', '/src/pair-scramble.js', '/src/skills-contests.js'].includes(url.pathname)) {
      return js(`export async function mount(container, ctx) { window.mounted = [...(window.mounted || []), [${JSON.stringify(url.pathname)},ctx.mode,ctx.userId,ctx.tournament.id,ctx.isVisible()]]; const input=document.createElement('input');input.ariaLabel='Feature draft';container.replaceChildren(input); }`);
    }
    if (url.pathname === '/src/config.js') return js("export const hasSupabaseConfig=()=>true, SUPABASE_URL=location.origin, SUPABASE_PUBLISHABLE_KEY='';");
    if (url.pathname === '/src/supabase.js' && url.search !== '?fixture-base') return js(`export * from './supabase.js?fixture-base';
      const data = ${JSON.stringify(data)};
      export const getCurrentSession = async () => ${membership === 'signed-out' ? 'null' : "({user:{id:'player'}})"}, requestTournamentMembership = async () => {},
        loadOwnTournamentMemberships = async () => data.memberships, loadPlayerData = async () => data;
      export const getSupabase = async () => ({rpc:async(name,args) => {
        if(args?.target_tournament_id!=='trip') throw Error('Unexpected tournament');
        if(name==='get_captain_draft' && window.offlineRoster) return {data:null,error:{message:'Offline'}};
        if(name==='get_competition_totals') return {data:{blue:1.5,white:0.5,event_count:2,pending_count:1},error:null};
        if(name==='get_captain_draft') return {data:{tournament_id:'trip',status:'open',version:1,writable:true,can_pick:false,can_start:false,can_close:false,roster_conflict:false,next_side:'cardinal',
          roster:[{id:'player',name:'Fixture Player',team:'silver'}],entries:${competitionProbe ? "[{id:'player',name:'Fixture Player',side:'silver',is_captain:true,pick_no:null}]" : '[]'}},error:null};
        throw Error('Unexpected competition RPC: '+name);
      },from:()=>{const q={select:()=>q,eq:()=>q,order:async()=>({data:[],error:null})};return q;}});`);
    const contentType = { html: 'text/html', css: 'text/css', js: 'text/javascript', svg: 'image/svg+xml' }[url.pathname.split('.').at(-1)];
    return route.fulfill({ contentType, body: await readFile(new URL(url.pathname.slice(1), root)) });
  });
  await page.goto(`${origin}/portal.html`);
  if (membership === 'active' && !archiveOnlyAdmin) await expect(page.locator('#homeScheduleTitle')).toHaveText('March 18–21, 2027 itinerary');
  t.after(() => assert.deepEqual(errors, []));
  return page;
}

test('Home shows only the current edition’s team; an organizer with a 2099-only side still has Admin access',async t=>{
  const other=await openHome(t,{archiveOnlyAdmin:true});
  await expect(other.locator('#syncStatus')).toContainText('Synced');
  await expect(other.locator('#adminLink')).toBeVisible();
  await expect(other.locator('#homeSeason')).toHaveText('Hereford Cup');
  await expect(other.locator('#homeTeam')).toHaveText('Unassigned');
  const active=await openHome(t);
  await expect(active.locator('#homeTeam')).toHaveText('White');
  await expect(active.locator('#adminLink')).toBeHidden();
});

test('Pinehurst players see Optional Thursday and Day 1 Friday, including on Friday in Eastern time', async t => {
  const edition = { ...tournament, name: 'Hereford Cup 2027' };
  const page = await openHome(t, { edition, width: 320, now: '2027-03-20T01:00:00Z' });
  const tabs = page.getByRole('tablist', { name: 'Itinerary days' }).getByRole('tab');
  await expect(tabs).toHaveCount(4);
  assert.deepEqual(await tabs.locator('span').allTextContents(), ['OPTIONAL', 'DAY 1', 'DAY 2', 'DAY 3']);
  const panel = page.getByRole('tabpanel');
  await expect(panel).toHaveAccessibleName('DAY 1 Fri, Mar 19');
  await expect(panel).toContainText('Pinehurst No. 3');
  await tabs.nth(1).press('ArrowLeft');
  await expect(panel).toHaveAccessibleName('OPTIONAL Thu, Mar 18');
  await expect(panel).toContainText('Meet the group at the clubhouse.');
  await tabs.first().press('End');
  await expect(panel).toHaveAccessibleName('DAY 3 Sun, Mar 21');
});

test('member itinerary opens the Eastern tournament day, not the visitor’s local tomorrow', async t => {
  const p = await openHome(t, { now:'2027-03-21T01:30:00Z' });
  await expect(p.locator('#schedulePreview [aria-selected=true]')).toContainText('Sat, Mar 20');
  await expect(p.getByRole('tabpanel')).toContainText('The Cradle');
});

test('the two-day scramble itinerary opens on Friday and can switch to Thursday and back', async t => {
  const page = await openHome(t, { now: '2027-03-19T14:00:00Z', rows: [
    { title: 'Disposable opening round', event_type: 'golf', starts_at: '2027-03-18T17:00:00Z', time_precision: 'tbd' },
    { title: 'Disposable team breakfast', event_type: 'meal', starts_at: '2027-03-19T12:00:00Z', time_precision: 'exact', notes: 'Player meeting point: the clubhouse.' },
  ] });
  const tabs = page.getByRole('tablist', { name: 'Itinerary days' }).getByRole('tab');
  await expect(tabs).toHaveCount(2);
  const panel = page.getByRole('tabpanel');
  await expect(panel).toHaveAccessibleName(/Fri, Mar 19/);
  await tabs.first().click();
  await expect(panel).toHaveAccessibleName(/Thu, Mar 18/);
  await expect(panel).toContainText('Disposable opening round');
  await expect(panel).toContainText('Time TBD');
  await tabs.nth(1).click();
  await expect(panel).toHaveAccessibleName(/Fri, Mar 19/);
  await expect(panel).toContainText('Disposable team breakfast');
  await expect(panel).toContainText('Player meeting point: the clubhouse.');
  await expect(panel).not.toContainText('Disposable opening round');
});

test('the player sees one tournament day at a time, with Eastern times and all member event details', async t => {
  const page = await openHome(t);
  const tabs = page.getByRole('tablist', { name: 'Itinerary days' }).getByRole('tab');
  await expect(tabs).toHaveCount(4, { timeout: 1500 });
  const active = page.getByRole('tabpanel');
  await expect(active).toHaveAccessibleName(/Day 1.*Thu, Mar 18/i);
  await expect(active.getByRole('article').locator('strong')).toHaveText(['Tobacco Road', 'Dinner at The Deuce']);
  for (const text of ['Time TBD', 'Golf · Tobacco Road Golf Club', 'Optional, non-competition round.', 'Meet the group at the clubhouse.', '8:00 PM']) await expect(active.getByText(text, { exact: true })).toBeVisible();
  await tabs.nth(1).click();
  await expect(active).toHaveAccessibleName(/Day 2.*Fri, Mar 19/i);
  await expect(active.getByRole('article')).toHaveCount(1);
  for (const text of ['Pinehurst No. 3', '8:00–8:32 AM', 'Cup event', 'Team competition begins.']) await expect(active.getByText(text, { exact: true })).toHaveCount(1);
  await tabs.nth(2).click();
  await expect(active.getByText('The Cradle', { exact: true })).toBeVisible();
  await tabs.nth(3).click();
  await expect(active.getByText('Around 1:30 PM', { exact: true })).toBeVisible();
  await expect(page.getByText('Dinner at The Deuce', { exact: true })).not.toBeVisible();
});

test('the member itinerary orders grouped tee times by first start without showing booking annotations', async t => {
  const golf = {event_type:'golf', is_competitive:false, public_details:'Optional, non-competition round.'};
  const rows = [events[2],events[1],
    { ...events[3], ...golf, tee_times:['2027-03-18T18:12:00Z','2027-03-18T18:24:00Z','2027-03-18T18:36:00Z'] },
    { ...golf, title:'The Matchbox', starts_at:'2027-03-18T20:32:00Z', time_precision:'exact', tee_course_label:'Tobacco Road’s 12-hole par-3 course.', notes:'Private booking annotation', tee_times:['2027-03-18T15:52:00Z','2027-03-18T20:32:00Z'] },
  ];
  const page = await openHome(t,{width:320,rows});
  const guide = page.locator('#schedulePreview'), panel = guide.getByRole('tabpanel');
  const cards = panel.getByRole('article');
  assert.deepEqual(await cards.locator('.itinerary-details strong').allTextContents(), ['The Matchbox','Tobacco Road','Dinner at The Deuce']);
  for (const [i, times] of [['11:52 AM','4:32 PM'],['2:12 PM','2:24 PM','2:36 PM']].entries()) {
    const col = cards.nth(i).locator('.itinerary-time');
    assert.deepEqual(await col.locator('li').allTextContents(),times);
    assert.deepEqual(await col.locator('time').allTextContents(),times);
  }
  await expect(cards.first()).toContainText('Golf · Tobacco Road’s 12-hole par-3 course.');
  await expect(panel).not.toContainText(/Time TBD|11:12|Confirmed|Gilbert|foursome|players|Private booking annotation/i);
  await expect(cards.last().locator('.itinerary-time')).toHaveText('8:00 PM');
  await guide.getByRole('tab',{name:/Fri/}).click();
  await expect(panel.getByRole('article').locator('.itinerary-time')).toHaveText('8:00–8:32 AM');
});

test('keyboard navigation selects and focuses days, and leaving Home keeps the chosen day', async t => {
  const page = await openHome(t, { width: 1280 });
  const tabs = page.getByRole('tablist', { name: 'Itinerary days' }).getByRole('tab');
  await tabs.first().focus();
  for (const [key, index] of [['ArrowRight', 1], ['End', 3], ['ArrowRight', 0], ['ArrowLeft', 3], ['Home', 0], ['ArrowRight', 1]]) {
    await page.keyboard.press(key);
    await expect(tabs.nth(index)).toBeFocused({ timeout: 1000 });
    await expect(tabs.nth(index)).toHaveAttribute('aria-selected', 'true');
    assert.deepEqual(await tabs.evaluateAll(nodes => nodes.map(n => n.tabIndex)), [0, 1, 2, 3].map(i => i === index ? 0 : -1));
    assert.equal(await tabs.nth(index).getAttribute('aria-controls'), await page.getByRole('tabpanel').getAttribute('id'));
  }
  await page.keyboard.press('Tab');
  await expect(page.getByRole('tabpanel')).toBeFocused();
  await page.locator('#memberNav').getByRole('button', { name: 'Cup', exact: true }).click();
  await expect(page.getByRole('tablist', { name: 'Itinerary days' })).toBeHidden();
  await page.locator('#memberNav').getByRole('button', { name: 'Home', exact: true }).click();
  await expect(page.getByRole('tabpanel')).toHaveAccessibleName(/Fri, Mar 19/);
});

for (const width of [320, 390, 1280]) {
  test(`day controls and full member notes fit inside the itinerary at ${width}px`, async t => {
    const rows = events.map(row => row.title !== 'Tobacco Road' ? row : { ...row, notes: 'ClubhouseMeetingInstructions'.repeat(8) });
    const page = await openHome(t, { width, rows });
    const schedule = page.locator('#schedulePreview');
    const tabs = schedule.getByRole('tab');
    await expect(tabs).toHaveCount(4);
    for (const tab of await tabs.all()) {
      const box = await tab.boundingBox();
      assert.ok(box.height >= 44 && box.x >= 0 && box.x + box.width <= width + 1, 'day button fits and is tappable');
    }
    assert.ok(await schedule.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'itinerary must not scroll sideways');
    const notes = schedule.getByText('ClubhouseMeetingInstructions'.repeat(8), { exact: true });
    assert.ok(await notes.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'long member notes wrap, not clip or overflow');
  });
}

test('members discover competition tools from Cup and Play without lengthening Home', async t => {
  const page = await openHome(t);
  await expect(page.locator('#homeView [data-competition-member]')).toHaveCount(0);
  await page.locator('#memberNav').getByRole('button', { name: 'Cup', exact: true }).click();
  for (const name of ['Team Rosters', 'Skills Contests']) await expect(page.locator('#cupView').getByText(name, { exact: true })).toBeVisible({ timeout: 1500 });
  await expect(page.locator('#cupTeamRosters .cup-roster-name')).toHaveText(['Fixture Player']);
  await expect(page.locator('[data-competition-member="draft"]')).toBeHidden();
  await page.locator('#memberNav').getByRole('button', { name: 'Play', exact: true }).click();
  await expect(page.getByText('2v2 Scramble', { exact: true })).toBeVisible();
  await expect(page.locator('[data-competition-member="pairs"]')).not.toHaveAttribute('open', '');
  await expect(page.locator('#matchSelect')).toBeVisible();
});

test('opening a tool supplies the authenticated member context once, keeps drafts, and includes earned contest points', async t => {
  const page = await openHome(t, { competitionProbe: true });
  assert.deepEqual(await page.evaluate(() => window.mounted ?? []), []);
  await expect(page.locator('#cupScorePreview strong')).toHaveText(['1.5', '0.5'], { timeout: 1200 });
  const view = page.locator('#memberNav');
  await view.getByRole('button', { name: 'Cup', exact: true }).click();
  const draft = page.locator('[data-competition-member="draft"]');
  await draft.locator('summary').click();
  await expect(draft.getByLabel('Feature draft')).toBeVisible({ timeout: 1200 });
  await draft.getByLabel('Feature draft').fill('keep my selection');
  await view.getByRole('button', { name: 'Home', exact: true }).click();
  await view.getByRole('button', { name: 'Cup', exact: true }).click();
  await expect(draft.getByLabel('Feature draft')).toHaveValue('keep my selection');
  assert.deepEqual(await page.evaluate(() => window.mounted), [['/src/captain-draft.js','member','player','trip',true]]);
});

test('a captain can reopen the pick form after retrying a failed roster read', async t => {
  const page=await openHome(t,{competitionProbe:true});
  await page.locator('#memberNav').getByRole('button',{name:'Cup',exact:true}).click();
  const captain=page.locator('#cupCaptainTools'), form=captain.getByLabel('Feature draft');
  await captain.locator('summary').click(); await form.fill('old choice');
  await page.evaluate(()=>{window.offlineRoster=true; document.dispatchEvent(new Event('visibilitychange'));});
  const retry=page.locator('[data-roster-retry]'); await expect(retry).toBeVisible(); await expect(captain).toBeHidden();
  await page.evaluate(()=>{window.offlineRoster=false;}); await retry.click(); await expect(captain).toBeVisible();
  await captain.locator('summary').click();
  await expect(form).toBeVisible({timeout:1500}); await expect(form).toHaveValue('');
  assert.deepEqual(await page.evaluate(()=>window.mounted.map(m=>m[0])),['/src/captain-draft.js','/src/captain-draft.js']);
});

test('a pair card opens on a phone without stacking a second scorecard underneath it', async t => {
  const page = await openHome(t, { width: 320, competitionProbe: true });
  await page.locator('#memberNav').getByRole('button', { name: 'Play', exact: true }).click();
  const pairs = page.locator('[data-competition-member="pairs"]');
  await pairs.locator('summary').click();
  await expect(page.locator('#matchSelect')).toBeHidden({ timeout: 1000 });
  await expect(pairs.getByLabel('Feature draft')).toBeVisible();
  const box = await pairs.locator('summary').boundingBox();
  assert.ok(box.height >= 44 && box.x >= 0 && box.x + box.width <= 321);
  await pairs.locator('summary').click();
  await expect(page.locator('#matchSelect')).toBeVisible();
});

test('an unpublished itinerary keeps its empty message without empty day controls', async t => {
  const page = await openHome(t, { rows: [] });
  await expect(page.locator('#schedulePreview')).toHaveText('The itinerary has not been published yet.');
  await expect(page.getByRole('tablist', { name: 'Itinerary days' })).toHaveCount(0);
});

for (const membership of ['signed-out', 'pending']) {
  test(`${membership} visitors do not get itinerary markup or member notes`, async t => {
    const page = await openHome(t, { membership });
    await expect(page.locator(membership === 'pending' ? '#accessPendingView' : '#authView')).toBeVisible();
    await expect(page.locator('#dashboardView')).toBeHidden();
    await expect(page.locator('#schedulePreview')).toBeEmpty();
  });
}

test('a signed-in golfer shares only the chosen public day, never portal details or notes', async t => {
  const page = await openHome(t, { width: 320, edition: { ...tournament, name:'Hereford Cup 2027' } });
  await page.evaluate(() => {
    history.replaceState(null, '', 'portal.html?view=home#my-account');
    Object.defineProperty(navigator, 'share', { value:async payload => {window.shared=payload;} });
  });
  const panel = page.getByRole('tabpanel');
  await expect(panel).toContainText('Meet the group at the clubhouse.');
  await expect(panel.getByRole('button', { name:/Share Thursday/ })).toBeVisible({ timeout:1200 });
  await panel.getByRole('button', { name:/Share Thursday/ }).click();
  assert.deepEqual(await page.evaluate(()=>window.shared), {
    title:'Hereford Cup · Thursday, March 18', url:'https://herefordcup.github.io/?day=2027-03-18#itinerary',
  });
  await page.getByRole('tab', { name:/Fri/ }).click();
  await panel.getByRole('button',{ name:/Share Friday/ }).click();
  assert.equal(await page.evaluate(()=>window.shared.url), 'https://herefordcup.github.io/?day=2027-03-19#itinerary');
  assert.equal(page.url(), `${origin}/portal.html?view=home#my-account`);
});

test('member directions use the same public entrances and never send member notes or a guessed location', async t => {
  const page = await openHome(t, { width: 320, edition:{ ...tournament, name:'Hereford Cup 2027' } });
  const panel = page.getByRole('tabpanel');
  const directions = panel.getByRole('link',{ name:/Directions/ });
  await expect(directions).toHaveCount(2,{timeout:1200});
  const target = async i => new URL(await directions.nth(i).getAttribute('href'));
  assert.equal((await target(0)).searchParams.get('destination'),'442 Tobacco Road, Sanford, NC 27332');
  assert.equal((await target(1)).searchParams.get('destination'),'1 Carolina Vista Drive, Pinehurst, NC 28374');
  assert.doesNotMatch(decodeURIComponent((await target(0)).href), /player|group|meet|session|portal/i);
  await page.getByRole('tab',{name:/Sun/}).click();
  await expect(directions).toHaveCount(0);
});

test('player calendar omits TBD starts, private notes and cancelled events and labels approximate times', async t => {
  const rows = [...events, { ...events[1], title: 'Cancelled dinner', status: 'cancelled' },
    { ...events[3], title: 'The Matchbox', time_precision: 'exact', notes: 'Private booking',
      tee_times: ['2027-03-18T15:52:00Z', '2027-03-18T20:32:00Z'] }];
  const p = await openHome(t, {width: 320, rows, edition: {...tournament, name:'Hereford Cup 2027'}});
  const add = title => p.getByRole('button', { name: `Add to Calendar: ${title}` });
  await expect(add('Tobacco Road')).toHaveCount(0);
  await expect(add('Cancelled dinner')).toHaveCount(0);
  await expect(add('The Matchbox')).toBeVisible({ timeout: 1300 });
  await add('The Matchbox').click();
  const dialog = p.getByRole('dialog');
  await dialog.getByRole('combobox').selectOption({ label: '11:52 AM ET' });
  const hrefs = await dialog.getByRole('link').evaluateAll(links => links.map(a => decodeURIComponent(a.href)));
  assert.equal(hrefs.length, 2);
  for (const url of hrefs) {
    assert.match(url, /20270318T155200Z/);
    assert.doesNotMatch(url, /private|booking|fixture|user_id|portal|player|T203200Z/i);
  }
  await dialog.getByRole('button',{name:'Close'}).click();
  await p.getByRole('tab', { name: /Sun/ }).click();
  await add('Airport shuttle pickup').click();
  await expect(dialog).toContainText('Around 1:30 PM ET');
  const url = new URL(await dialog.getByRole('link',{ name:'Google Calendar' }).getAttribute('href'));
  assert.match(url.searchParams.get('text'), /approximate/i);
  assert.ok(!url.searchParams.has('location'));
});

test('a display-only tee list overrides the member reminder anchor, even when that anchor is TBD', async t => {
  const rows = [{ ...events[3], tee_times: ['2027-03-18T18:12:00Z', '2027-03-18T18:24:00Z', '2027-03-18T18:36:00Z'] }];
  const p = await openHome(t, { rows, edition: { ...tournament, name:'Hereford Cup 2027' } });
  const add = p.getByRole('button',{name:'Add to Calendar: Tobacco Road'});
  await expect(add).toBeVisible({timeout:1300});
  await add.click();
  const dialog = p.getByRole('dialog');
  await expect(dialog.locator('option')).toHaveText(['Select a time', '2:12 PM ET', '2:24 PM ET', '2:36 PM ET']);
  await dialog.getByRole('combobox').selectOption({ label: '2:24 PM ET' });
  const file = decodeURIComponent(await dialog.getByRole('link', { name: /\.ics/ }).getAttribute('href'));
  assert.match(file, /DTSTART:20270318T182400Z/);
  assert.doesNotMatch(file, /T170000Z|T181200Z|T183600Z|Meet the group/);
});

test('member tee windows stay readable above the calendar actions on short phones and desktop', async t => {
  const rows = [{...events[2], title:'Pinehurst No. 2', starts_at:'2027-03-20T14:12:00Z', ends_at:'2027-03-20T14:48:00Z'}];
  const p = await openHome(t, {rows, edition:{...tournament, name:'Hereford Cup 2027'}});
  for (const width of [320, 390, 1366]) {
    await p.setViewportSize({width, height:568});
    const card = p.locator('#schedulePreview article');
    assert.equal(await card.locator('.itinerary-time').evaluate(el => {
      const line = parseFloat(getComputedStyle(el).lineHeight);
      return el.clientHeight <= line + 1 && el.scrollWidth <= el.clientWidth + 1;
    }), true, `Keep 10:12–10:48 AM together at ${width}px`);
    assert.equal(await card.locator('.itinerary-details strong').evaluate(title => {
      const range = document.createRange();
      range.selectNodeContents(title);
      range.setStart(title.firstChild, title.textContent.indexOf('No.'));
      return range.getClientRects().length;
    }), 1, 'Keep the course number with No.');
    const controls = await card.locator('.trip-action').evaluateAll(els => els.map(el=>el.getBoundingClientRect().toJSON()));
    assert.equal(controls.length, 2);
    assert.ok(controls.every(box => box.height >= 44 && box.right <= width));
    assert.equal(controls[0].y, controls[1].y);
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth <= innerWidth));
  }
});
