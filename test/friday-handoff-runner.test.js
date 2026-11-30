import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual as same } from 'node:util';
import { chromium } from '@playwright/test';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';
import * as runner from '../e2e/helpers/friday-handoff.mjs';
import { checkFridayReminders } from '../e2e/helpers/friday-readback.mjs';

// Component evidence, not GoTrue/PostgREST: Chrome operates the actual controls,
// and each allowlisted RPC runs as the page's fixed actor in the migrated DB.
// This test never assigns a draft pick, creates a card, or submits a score in SQL setup.
test('Friday runner drives both captain turns and publishes its reviewed editor rows exactly once', async t => {
  const f = await createMixedEntryFixture();
  let server, browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      try { if (server?.listening) await new Promise(ok => server.close(ok)); }
      finally { await f.db.close(); }
    }
  });
  const { db, as, tournament: id, admin } = f;
  const players = [f.blue, f.white, f.bluePartner, f.whitePartner].map((id, i) => ({ id, name: `Local golfer ${i + 1}` }));
  await db.query('update public.tournament_memberships set team=null where tournament_id=$1', [id]);
  await db.query("update public.tournaments set starts_on='2027-03-18',ends_on='2027-03-21' where id=$1", [id]);
  for (const [i, p] of players.entries()) await db.query('update public.profiles set display_name=$2,handicap_index=$3 where id=$1', [p.id, p.name, [8,12,4,0][i]]);
  const courses = (await as(admin, `select c.id,c.name,c.active,c.available_from::text,c.unavailable_until::text,jsonb_agg(to_jsonb(t)||jsonb_build_object('holes',
    (select jsonb_agg(to_jsonb(h) order by hole_number) from public.holes h where h.tee_id=t.id))) as tees
    from public.courses c join public.tees t on t.course_id=c.id where c.name in ('Pinehurst No. 3','Pinehurst No. 4') group by c.id`));
  const roster = actor => as(actor, `select m.user_id as id,p.display_name as name,m.team,m.status,p.handicap_index::float as handicap
    from public.tournament_memberships m join public.profiles p on p.id=m.user_id where m.tournament_id=$1 and m.status='active'`, [id]);
  const rpc = {
    is_tournament_admin: ['select public.is_tournament_admin($1) as value', []],
    get_captain_draft: ['select public.get_captain_draft($1) as value', []],
    start_captain_draft: ['select public.start_captain_draft($1,$2,$3,$4,$5,$6) as value', ['blue_captain_id','white_captain_id','pool_ids','first_side','pick_order']],
    pick_captain_draft: ['select public.pick_captain_draft($1,$2,$3) as value', ['player_id','expected_version']],
    get_friday_tee_sheet: ['select public.get_friday_tee_sheet($1) as value', []],
    publish_friday_tee_sheet: ['select public.publish_friday_tee_sheet($1,$2,$3,$4) as value', ['request_id','draft_version','sheet_payload']],
  };
  server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (path === '/') { res.setHeader('content-type','text/html'); return res.end('<!doctype html><meta charset="utf-8"><main></main>'); }
    if (!/^\/src\/(captain-draft|admin-helpers|cup-2027-rules|friday-tee-sheet(?:-[a-z]+)?)\.js$/.test(path)) { res.writeHead(404); return res.end(); }
    try { const js = await readFile(new URL('..'+path,import.meta.url)); res.setHeader('content-type','text/javascript'); res.end(js); }
    catch { res.writeHead(404); res.end(); }
  });
  await new Promise((ok, no) => server.once('error', no).listen(0, '127.0.0.1', ok));
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({channel:'chrome'});
  const writes = [];
  async function mount(actor, tool, mode) {
    const page = await browser.newPage({ timezoneId:'America/Los_Angeles', serviceWorkers:'block' });
    page.setDefaultTimeout(5000);
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.exposeFunction('rpc', async (name, args) => {
      assert.ok(Object.hasOwn(rpc,name) && args.target_tournament_id === id);
      const [sql, keys] = rpc[name];
      assert.deepEqual(Object.keys(args).sort(), ['target_tournament_id',...keys].sort());
      if (keys.length) writes.push(name);
      const [{value}] = await as(actor,sql,[id,...keys.map(k => k==='sheet_payload' ? JSON.stringify(args[k]) : args[k])]);
      return {data:value, error:null};
    });
    await page.exposeFunction('roster', () => roster(actor));
    await page.goto(origin);
    await page.evaluate(async ({actor, tool, mode, id, courses}) => {
      const {mount} = await import(`/src/${tool}.js`);
      await mount(document.querySelector('main'), {mode, userId:actor, tournament:{id,status:'open',starts_on:'2027-03-18',ends_on:'2027-03-21'},
        players:await window.roster(), refreshPlayers:window.roster, courses, client:{rpc:window.rpc}, isVisible:() => true});
    }, {actor, tool, mode, id, courses});
    return page.locator('main');
  }
  await runner.startFridayDraft(await mount(admin,'captain-draft','admin'), players);
  await runner.pickFridayPlayer(await mount(f.blue,'captain-draft','member'), players[2], "Pick 2: White's turn.");
  await runner.pickFridayPlayer(await mount(f.white,'captain-draft','member'), players[3], 'Draft complete.');
  const box = await mount(admin,'friday-tee-sheet','admin');
  const expected = await runner.reviewFridaySheet(box, players);
  const sheet = async () => (await as(f.whitePartner, 'select public.get_friday_tee_sheet($1) as value', [id]))[0].value.sheet;
  assert.equal(await sheet(),null);
  assert.deepEqual(writes,['start_captain_draft','pick_captain_draft','pick_captain_draft']);
  const counts = async () => (await db.query(`select (select count(*)::int from public.matches where tournament_id=$1) as texas,
    (select count(*)::int from public.pair_scramble_matches where tournament_id=$1) as pairs,
    (select count(*)::int from public.rounds where user_id=any($2)) as rounds,
    (select count(*)::int from public.legacy_editions where source_tournament_id=$1) as archives`,[id,players.map(p=>p.id)])).rows[0];
  assert.deepEqual(await counts(), {texas:0,pairs:0,rounds:0,archives:0});
  const matchJobs = async () => (await db.query("select source_id,notification_type,status,scheduled_for from public.notification_jobs where tournament_id=$1 and source_type='match'",[id])).rows;
  assert.deepEqual(await matchJobs(),[],'reviewing does not queue a match notification');
  await runner.publishReviewedFriday(box);
  const posted = await sheet();
  assert.ok(posted?.id && posted.date==='2027-03-19' && posted.groups.length===3);
  assert.deepEqual(writes,['start_captain_draft','pick_captain_draft','pick_captain_draft','publish_friday_tee_sheet']);
  assert.deepEqual(await counts(), {texas:2,pairs:1,rounds:0,archives:0});
  const [blue,white,partner,other] = players.map(p=>p.id);
  assert.ok(same(posted.groups.map(g=>[g.kind,new Date(g.starts_at).toISOString(),g.blue,g.white]), [
    ['texas','2027-03-19T12:00:00.000Z',[blue,partner],[]],['texas','2027-03-19T12:12:00.000Z',[],[white,other]],
    ['pairs','2027-03-19T17:40:00.000Z',[blue,partner],[white,other]],
  ]), 'the three persisted times and both sides match the organizer’s choices');
  for (const group of posted.groups) {
    const course = courses.find(c=>c.name===`Pinehurst No. ${group.kind==='texas'?'3':'4'}`);
    assert.ok(group.course_id===course.id && course.tees.some(t=>t.id===group.tee_id && t.name==='White' && t.rating_category==='M' && t.rating && t.slope));
  }
  assert.equal(posted.texas.required_tee_shots,4); assert.equal(posted.pairs.tie_rule,'split');
  await runner.verifyFridayDocument(box.locator(`[data-friday-published="${posted.id}"]`), expected, players, posted.groups);
  const matches = (await db.query('select id,starts_at,created_at from public.matches where tournament_id=$1',[id])).rows;
  checkFridayReminders(matches,await matchJobs());
});
