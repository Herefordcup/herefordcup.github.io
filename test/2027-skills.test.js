import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';

const slug = 'hereford-cup-2027';
const points = [1, 0.5, 0.5];
const migration = new URL('../supabase/migrations/052_2027_skills_and_rules.sql', import.meta.url);
const apply = async db => db.exec(await readFile(migration, 'utf8'));
const rules = (f, who = f.blue) => f.as(who, 'select * from public.tournament_rules where tournament_id=$1 order by sort_order, created_at, id', [f.tournament]);

// The current canonical stock is what 008 shipped, with the exact label and
// format changes in 010/011. Start the upgrade from those rows, not invented titles.
async function seedStockRules(f) {
  const old = file => readFile(new URL(`../supabase/migrations/${file}.sql`, import.meta.url), 'utf8');
  await f.db.exec(await old('008_hereford_cup_ryder_rules'));
  await f.db.query("update public.tournament_rules set body=replace(replace(body, 'Cardinal', 'Blue'), 'Silver', 'White') where tournament_id=$1 and title='Points and halved segments'", [f.tournament]);
  await f.db.exec(await old('011_standard_ryder_formats_rule'));
}

function checkPlayerRules(text) {
  for (const [description, expected] of [
    ['no Blue tee boxes', /no Blue tee boxes/i], ['both Friday scrambles from White', /White tees[^.]*Friday[^:]*:[^.]*Texas Scramble[\s\S]{1,60}2v2 Scramble/i],
    ['head-to-head points', /each nine[^.]*1 Cup point/i], ['halved nine', /halved nine[^.]*0\.5 each/i],
    ['Singles allowance', /Singles[^.]*100%/i], ['rebase at the turn', /new opponent at the turn/i],
    ['allowances relative to current opponents', /lowest playing handicap in that matchup/i], ['use the full card', /18-hole stroke indexes/i],
    ['cap in either format', /(?:both|either) format[s]?[^.]*no more than one stroke per hole/i],
    ['Best Ball allowance', /Best Ball[^.]*90%/i], ['Texas drives', /at least (?:4|four) (?:selected )?(?:drives|tee shots) from (?:each|every) player/i],
    ['net-under-par awards', /1 Cup point (?:for |per )?[^.]*stroke[^.]*net[^.]*under par/i], ['zero floor', /(?:even par|par or worse)[^.]*0[^.]*no points are deducted/i],
    ['confirmed skills', /The Cradle and Long Drive[^.]*organizer confirms the podium/i], ['awards', /1st: 1 point, 2nd: 0\.5, 3rd: 0\.5/i],
    ['optional Long Drive', /Long Drive is optional/i], ['skipped without points', /not played[^.]*no (?:Cup )?points/i],
  ]) assert.match(text, expected, description);
}

async function fixture(t, throughMigration = 52) {
  const f = await createMixedEntryFixture({ throughMigration });
  t.after(() => f.db.close());
  await f.db.query('update public.tournaments set slug=$2, edition_year=2027 where id=$1', [f.tournament, slug]);
  await f.as(f.admin, "select public.set_tournament_member_role($1,$2,'admin')", [f.tournament, f.bluePartner]);
  const podium = [f.white, f.blue, f.bluePartner];
  for (const [i, id] of podium.entries()) await f.db.query('update public.profiles set display_name=$2 where id=$1', [id, `Entrant ${i + 1}`]);
  async function rpc(who, expression, ...args) {
    return (await f.as(who, `select ${expression} as value`, [f.tournament, ...args]))[0].value;
  }
  const start = kind => rpc(f.bluePartner, 'public.start_skills_contest($1,$2)', kind);
  async function qualify(kind) {
    const id = await start(kind);
    let rev = 1;
    for (const [i, player] of podium.entries()) {
      rev = await rpc(f.bluePartner, "public.save_skills_entry($1,$2,$3,$4,'qualifying',$5,$6,null,null)",
        id, rev, player, kind === 'long_drive' ? [250 - i] : null, kind === 'cradle' ? 22 + i : null);
    }
    return { id, rev };
  }
  const confirm = ({id, rev}, counted, amounts, note = 'Final placings checked.', who = f.bluePartner) =>
    rpc(who, 'public.confirm_skills_podium($1,$2,$3,$4,$5,$6,$7)', id, rev, podium, counted, amounts, note);
  const sheet = (who = f.bluePartner) => rpc(who, 'public.get_skills_contests($1)');
  const ledger = () => f.as(f.blue, 'select * from public.skills_cup_rows where tournament_id=$1 order by display_order', [f.tournament]);
  return { ...f, podium, rpc, start, qualify, confirm, sheet, ledger };
}

test('only the fixed, counted podium can settle either 2027 skills contest', async t => {
  const f = await fixture(t);
  for (const kind of ['cradle', 'long_drive']) {
    const event = await f.qualify(kind), prior = await f.sheet(), oldLedger = await f.ledger();
    await assert.rejects(f.confirm(event, true, points, 'Final placings checked.', f.blue), /administrator/i);
    for (const [counted, amounts] of [[true, [1.5, 1, 0.5]], [true, [2, 0, 0]], [true, [1, 1, 0]], [false, [0, 0, 0]]]) {
      await assert.rejects(f.confirm(event, counted, amounts), /2027|fixed|1st/i);
      assert.deepEqual(await f.sheet(), prior, 'rejection cannot change places, revision or organizer history');
      assert.deepEqual(await f.ledger(), oldLedger);
    }
    const next = await f.confirm(event, true, points);
    const after = await f.sheet(), rows = await f.ledger();
    assert.deepEqual(after.contests.find(e => e.id === event.id).podium.map(p => [p.player_id, p.points]), f.podium.map((id, i) => [id, points[i]]));
    assert.equal(await f.confirm(event, true, points), next);
    await assert.rejects(f.confirm(event, true, points, 'Different decision.'), /revision|reopen/i);
    assert.deepEqual(await f.sheet(), after);
    assert.deepEqual(await f.ledger(), rows);
  }
  assert.deepEqual((await f.ledger()).map(r => [r.event_name, Number(r.blue_points), Number(r.white_points)]), [
    ['Long Drive', 0, 1], ['Long Drive', 0.5, 0], ['Long Drive', 0.5, 0],
    ['The Cradle', 0, 1], ['The Cradle', 0.5, 0], ['The Cradle', 0.5, 0],
  ]);
});

test('members get the five confirmed rules once; the stock handicap and points rows keep their identities and positions', async t => {
  const f = await fixture(t, 49);
  await seedStockRules(f);
  const before = await rules(f);
  await apply(f.db);
  const after = await rules(f), revised = new Set(['Handicap strokes', 'Points and halved segments']);
  checkPlayerRules(after.map(r => r.body).join('\n'));
  for (const old of before) {
    const current = after.find(r => r.id === old.id);
    if (revised.has(old.title)) {
      assert.deepEqual([current.title, current.sort_order, current.created_at], [old.title, old.sort_order, old.created_at]);
      assert.notEqual(current.body, old.body);
    } else assert.deepEqual(current, old);
  }
  assert.equal(after.length, before.length + 3, 'no second copy of the points or handicap rule');
  await apply(f.db);
  assert.deepEqual(await rules(f), after, 'no new IDs or timestamp churn on replay');
  assert.deepEqual((await f.sheet()).contests, [], 'publishing rules does not register either contest');
});

// A skills-only Cup can be archived; no fake match, itinerary entry, or Friday sheet is necessary.
for (const started of [false, true]) test(`Long Drive ${started ? 'closed without a podium' : 'never started'} has no award and cannot block the archive`, async t => {
  const f = await fixture(t, 49);
  await seedStockRules(f);
  await apply(f.db);
  const cradle = await f.qualify('cradle');
  await f.confirm(cradle, true, points);
  const archive = () => f.rpc(f.bluePartner, 'to_jsonb(public.complete_tournament_archive($1))');
  if (started) {
    const id = await f.start('long_drive');
    await assert.rejects(archive(), /pending/i);
    const end = () => f.rpc(f.bluePartner, 'public.end_skills_without_points($1,$2,1,$3,$4)', id, [0,0,0], 'No time to play.');
    assert.equal(await end(), 2);
    assert.equal(await end(), 2, 'retrying closure adds no second decision');
    const event = (await f.sheet()).contests.find(c => c.id === id);
    assert.deepEqual([event.state, event.counts_for_cup, event.podium, event.entries], ['closed_no_points', false, [], []]);
  }
  const totals = await f.rpc(f.blue, 'public.get_competition_totals($1)');
  assert.deepEqual(totals, {blue:1, white:1, event_count:started ? 2 : 1, pending_count:0});
  const edition = await archive();
  const lines = () => f.as(f.blue, 'select * from public.legacy_results where edition_id=$1 order by sort_order,id', [edition.id]);
  const published = await lines();
  assert.deepEqual(published.map(r => [r.event_group, Number(r.cardinal_points), Number(r.silver_points)]), [['The Cradle',0,1],['The Cradle',0.5,0],['The Cradle',0.5,0]]);
  assert.deepEqual([edition.published, edition.cardinal_total, edition.silver_total], [true,1,1]);
  const savedRules = await rules(f), savedSheet = await f.sheet();
  assert.equal(savedSheet.contests.filter(c => c.kind === 'long_drive').length, started ? 1 : 0);
  await apply(f.db);
  assert.deepEqual(await archive(), edition);
  assert.deepEqual(await lines(), published);
  assert.deepEqual(await rules(f), savedRules);
  assert.deepEqual(await f.sheet(), savedSheet);
  // Source-bound publication remains read-only even if a status is mistakenly reopened.
  await f.db.query("update public.tournaments set status='open' where id=$1", [f.tournament]);
  await assert.rejects(f.start('long_drive'), /read-only|archived/i);
  await apply(f.db);
  assert.deepEqual(await lines(), published);
  assert.deepEqual(await rules(f), savedRules);
  assert.deepEqual(await f.sheet(), savedSheet);
});

test('a fresh installation publishes the rules when the actual 2027 tournament is first created, never a skills sheet', async t => {
  const f = await createMixedEntryFixture({ throughMigration:52 });
  t.after(() => f.db.close());
  const [trip] = await f.as(f.admin, `insert into public.tournaments(name,slug,edition_year,status,created_by)
    values ('Synthetic Cup',$1,2027,'setup',$2) returning id`, [slug, f.admin]);
  await f.db.query(`insert into public.tournament_memberships(tournament_id,user_id,role,status,team) values ($1,$2,'player','active','cardinal')
    on conflict (tournament_id,user_id) do update set status='active'`, [trip.id, f.blue]);
  const rows = await f.as(f.blue, 'select title,body from public.tournament_rules where tournament_id=$1 and active order by sort_order', [trip.id]);
  assert.equal(rows.length, 5);
  checkPlayerRules(rows.map(r => r.body).join('\n'));
  assert.deepEqual(await f.as(f.blue, 'select * from public.skills_cup_events where tournament_id=$1', [trip.id]), []);
  assert.deepEqual(await f.as(f.blue, 'select * from public.tournament_rules where tournament_id=$1', [f.tournament]), []);
});

test('cutover preserves prior confirmed and closed decisions; exact old retries are reads, not new awards', async t => {
  const f = await fixture(t, 49);
  const cradle = await f.qualify('cradle'), rev = await f.confirm(cradle, true, [1.5,1,0.5]);
  const drive = await f.start('long_drive');
  const end = () => f.rpc(f.bluePartner, 'public.end_skills_without_points($1,$2,1,$3,$4)', drive, [0,0,0], 'Not played.');
  await end();
  const before = await f.sheet(), rows = await f.ledger();
  const audit = () => f.as(f.bluePartner, 'select * from public.skills_contest_audit where tournament_id=$1 order by event_id,revision', [f.tournament]);
  const oldAudit = await audit();
  await apply(f.db);
  await apply(f.db);
  assert.equal(await f.confirm(cradle, true, [1.5,1,0.5]), rev);
  assert.equal(await end(), 2);
  await assert.rejects(f.confirm(cradle, true, points), /revision|reopen/i);
  assert.deepEqual(await f.sheet(), before);
  assert.deepEqual(await f.ledger(), rows);
  assert.deepEqual(await audit(), oldAudit);
  assert.deepEqual(await f.as(f.blue, 'select * from public.skills_contest_audit where tournament_id=$1', [f.tournament]), []);
  const [rights] = (await f.db.query(`select has_table_privilege('authenticated','public.skills_places','INSERT,UPDATE,DELETE') as direct,
    has_function_privilege('anon','public.confirm_skills_podium(uuid,uuid,integer,uuid[],boolean,numeric[],text)','EXECUTE') as anon,
    has_function_privilege('authenticated','public.check_2027_skills_podium()','EXECUTE') as helper,
    has_table_privilege('authenticated','public.cup_2027_rule_publication','SELECT,INSERT,UPDATE,DELETE') as receipt`)).rows;
  assert.deepEqual(rights, {direct:false, anon:false, helper:false, receipt:false});
});

test('a 048-era archive and a non-counting podium survive first application, without republishing rules', async t => {
  const f = await fixture(t, 48);
  await seedStockRules(f);
  const cradle = await f.qualify('cradle'), drive = await f.qualify('long_drive');
  await f.confirm(cradle, true, [1.5,1,0.5]);
  await f.confirm(drive, false, [0,0,0]);
  const archive = () => f.rpc(f.bluePartner, 'to_jsonb(public.complete_tournament_archive($1))');
  const edition = await archive();
  const snapshot = async () => ({ sheet:await f.sheet(), rules:await rules(f), rows:await f.as(f.blue,
    'select * from public.legacy_results where edition_id=$1 order by sort_order,id', [edition.id]) });
  const before = await snapshot();
  assert.deepEqual(before.rows.map(r => [r.event_group, Number(r.points_available)]), [['The Cradle',1.5],['The Cradle',1],['The Cradle',0.5]]);
  await f.db.exec(await readFile(new URL('../supabase/migrations/049_2027_cup_scope.sql', import.meta.url), 'utf8'));
  await apply(f.db);
  assert.deepEqual(await archive(), edition);
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual((await f.db.query('select * from public.cup_2027_rule_publication')).rows, []);
});

test('a same-year lookalike or matching slug in another year keeps its own rules and custom awards', async t => {
  const f = await fixture(t, 49);
  for (const [otherSlug, year, kind, amounts, counted] of [['local-cup',2027,'long_drive',[0,0,0],false], [slug,2026,'cradle',[1.5,1,0.5],true]]) {
    await f.db.query('update public.tournaments set slug=$2, edition_year=$3 where id=$1', [f.tournament,otherSlug,year]);
    const before = await rules(f);
    await apply(f.db);
    assert.deepEqual(await rules(f), before);
    const event = await f.qualify(kind), rev = await f.confirm(event, counted, amounts);
    assert.equal(await f.confirm(event, counted, amounts), rev);
    const c = (await f.sheet(f.blue)).contests.find(e => e.id === event.id);
    assert.deepEqual([c.counts_for_cup, c.podium.map(row => row.points)], [counted, amounts]);
  }
});

test('migration preserves a manual body or inactive row under a shipped title, and never rewrites a closed edition', async t => {
  const f = await fixture(t, 49);
  await seedStockRules(f);
  await f.db.query("update public.tournament_rules set body='Additional local instructions.' where tournament_id=$1 and title='Points and halved segments'", [f.tournament]);
  await f.db.query("update public.tournament_rules set active=false where tournament_id=$1 and title='Handicap strokes'", [f.tournament]);
  await f.db.query("insert into public.tournament_rules(tournament_id,title,body) values ($1,'2027 Cup: Handicap strokes','Local guidance from the organizer.')", [f.tournament]);
  const old = await rules(f, f.admin);
  for (const status of ['complete','archived']) {
    await f.db.query('update public.tournaments set status=$2 where id=$1', [f.tournament, status]);
    await apply(f.db);
    assert.deepEqual(await rules(f, f.admin), old);
  }
  await f.db.query("update public.tournaments set status='setup' where id=$1", [f.tournament]);
  await apply(f.db);
  const result = await rules(f, f.admin), member = await rules(f);
  for (const row of old) assert.deepEqual(result.find(r => r.id === row.id), row);
  checkPlayerRules(member.map(r => r.body).join('\n'));
  assert.equal(member.some(r => !r.active), false);
  await apply(f.db);
  assert.deepEqual(await rules(f, f.admin), result);
  // Titles, bodies, visibility and order are editable; a replay must not
  // resurrect or duplicate a rule after the organizer has edited its copy.
  const published = member.find(r => r.title === 'Texas Scramble scoring');
  await f.as(f.bluePartner, 'select * from public.save_tournament_rule_ordered($1,$2,$3,$4,1)',
    [published.id, f.tournament, 'Texas Scramble notes', `${published.body} Return the card to the organizer.`]);
  const edited = await rules(f, f.admin);
  await apply(f.db);
  assert.deepEqual(await rules(f, f.admin), edited);
});
const origin = 'http://127.0.0.1';
const root = new URL('../', import.meta.url);
async function chrome(t) {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 640 }, serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  return page;
}

async function openSkills(t, f) {
  const page = await chrome(t);
  const [tournament] = (await f.db.query('select id,name,status,slug,edition_year from public.tournaments where id=$1', [f.tournament])).rows;
  const players = () => f.as(f.bluePartner, `select m.user_id as id, p.display_name as name, m.team from public.tournament_memberships m
    join public.profiles p on p.id=m.user_id where m.tournament_id=$1 and m.status='active'`, [f.tournament]);
  const keys = {
    get_skills_contests: ['target_tournament_id'],
    start_skills_contest: ['target_tournament_id','contest_kind'],
    end_skills_without_points: ['target_tournament_id','target_event_id','expected_revision','place_points','decision_note'],
    reopen_skills_contest: ['target_tournament_id','target_event_id','expected_revision','change_reason'],
    confirm_skills_podium: ['target_tournament_id','target_event_id','expected_revision','podium_players','counts_for_cup','place_points','decision_note'],
  };
  const calls = [];
  await page.exposeFunction('readTeams', players);
  await page.exposeFunction('skillsRPC', async (name, args) => {
    calls.push(name);
    assert.deepEqual(Object.keys(args).sort(), [...keys[name]].sort());
    assert.equal(args.target_tournament_id, f.tournament);
    const params = keys[name].map((k, i) => `${k} => $${i + 1}`);
    const [row] = await f.as(f.bluePartner, `select public.${name}(${params.join(',')}) as value`, keys[name].map(k => args[k]));
    return { data: row.value, error: null };
  });
  await page.route('**/*', async route => {
    const u = new URL(route.request().url());
    if (u.origin !== origin || route.request().method() !== 'GET') return route.abort();
    if (u.pathname === '/') return route.fulfill({ contentType:'text/html', body:'<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><main></main>' });
    if (!/^\/src\/(?:skills-contests|cup-2027-rules)\.js$/.test(u.pathname)) return route.abort();
    return route.fulfill({ contentType:'text/javascript', body:await readFile(new URL(u.pathname.slice(1), root)) });
  });
  await page.goto(origin);
  await page.evaluate(async ({tournament, players, userId}) => {
    const { mount } = await import('/src/skills-contests.js');
    await mount(document.querySelector('main'), { tournament, players, userId, mode:'admin',
      client:{rpc:window.skillsRPC}, refreshPlayers:window.readTeams, isVisible:() => true });
  }, { tournament, players:await players(), userId:f.bluePartner });
  return { page, calls };
}

async function openForm(page, key) {
  const form = page.locator(`form[data-skills="${key}"]`), disclosure = form.locator('..');
  if (await disclosure.getAttribute('open') === null) await disclosure.locator('summary').click();
  return form;
}

test('Chrome: reviewing a withdrawn 2027 Cradle podium restores finishers, never the old points or a confirmation', async t => {
  const f = await fixture(t, 49), cradle = await f.qualify('cradle');
  await f.confirm(cradle, true, [1.5, 1, 0.5], 'Original final.');
  const old = await f.ledger();
  await apply(f.db);
  const { page, calls } = await openSkills(t, f);
  const kind = page.locator('[name=contest_kind]');
  await expect(page.getByText(/Long Drive is optional/i)).toBeVisible({timeout:1500});
  await kind.selectOption('cradle');
  await expect(page.locator('[data-skills=official]')).toContainText('1.5 Cup points');
  assert.deepEqual(calls, ['get_skills_contests']);
  const reopen = await openForm(page, 'reopen');
  await reopen.locator('textarea').fill('Rechecked the placings.');
  await reopen.getByRole('button', {name:'Reopen for correction'}).click();
  await expect(page.getByRole('status')).toContainText('Previous awards withdrawn');
  const podium = await openForm(page, 'podium');
  await expect(podium.getByText(/1st: 1 point, 2nd: 0\.5, 3rd: 0\.5/)).toBeVisible();
  await expect(podium.locator('[name=cup_choice], [name=point_preset], input[type=number]')).toHaveCount(0);
  for (const n of [1,2,3]) await expect(podium.locator(`[name=place_${n}]`)).toHaveValue('');
  await podium.getByRole('button', {name:'Use previous finishers for review'}).click();
  for (const [i, id] of f.podium.entries()) await expect(podium.locator(`[name=place_${i + 1}]`)).toHaveValue(id);
  await expect(podium.locator('[name=decision_note]')).toHaveValue('');
  assert.deepEqual(await f.ledger(), []);
  assert.ok(!calls.includes('confirm_skills_podium'));
  await podium.locator('[name=decision_note]').fill('Placings checked against the final.');
  await podium.getByRole('button', {name:'Confirm podium'}).click();
  await expect(page.getByRole('status')).toHaveText('Podium confirmed.');
  assert.equal(calls.filter(n => n === 'confirm_skills_podium').length, 1);
  const after = await f.ledger();
  assert.deepEqual(after.map(r => [r.source_id, Number(r.blue_points), Number(r.white_points)]), [[old[0].source_id,0,1],[old[1].source_id,0.5,0],[old[2].source_id,0.5,0]]);
  assert.deepEqual((await f.sheet(f.blue)).contests.map(c => c.kind), ['cradle'], 'never started Long Drive has no sheet');
});

test('Chrome: Long Drive stays uncreated until started and a time-out closes it without placeholder finishers', async t => {
  const f = await fixture(t), {page, calls} = await openSkills(t, f);
  await expect(page.getByText(/leave it unstarted/i)).toBeVisible();
  assert.deepEqual(calls, ['get_skills_contests']);
  assert.deepEqual((await f.sheet()).contests, []);
  await page.getByRole('button', {name:'Start Long Drive'}).click();
  const podium = await openForm(page, 'podium');
  await expect(podium.getByText(/counts toward the 2027 Cup/)).toBeVisible();
  assert.equal(await podium.locator('[name=point_preset], [name=cup_choice], input[type=number]').count(), 0);
  const end = await openForm(page, 'end');
  await expect(end.getByText(/time runs out/i)).toBeVisible({timeout:1500});
  await end.locator('textarea').fill('No time for the final.');
  await end.getByRole('button', {name:/End contest/}).click();
  await expect(page.locator('[data-skills=official]')).toContainText('Ended without a podium');
  const [contest] = (await f.sheet(f.blue)).contests;
  assert.deepEqual([contest.kind, contest.state, contest.counts_for_cup, contest.podium], ['long_drive','closed_no_points',false,[]]);
  assert.deepEqual(await f.ledger(), []);
  assert.equal(calls.includes('confirm_skills_podium'), false);
});

test('Chrome: a player reads all confirmed rules in More without opening or starting a contest', async t => {
  const f = await fixture(t, 49);
  await seedStockRules(f);
  await apply(f.db);
  const published = await rules(f), page = await chrome(t);
  const [tournament] = await f.as(f.blue, 'select id, name, slug, edition_year, status, starts_on, ends_on from public.tournaments where id=$1', [f.tournament]);
  const [profile] = await f.as(f.blue, 'select id, role, display_name, handicap_index from public.profiles where id=$1', [f.blue]);
  const data = { tournament, profile, memberships:[{tournaments:tournament, status:'active', role:'player', team:'cardinal'}], rules:published,
    assignments:[], matches:[], segments:[], events:[], commentaries:[], statistics:[], courses:[], players:[], rounds:[], scrambleSquads:[], holeOutcomes:[] };
  const totals = await f.rpc(f.blue, 'public.get_competition_totals($1)');
  // Drive the shipped member page and navigation with the signed-in fixture's
  // RLS-filtered rule rows. All requests are intercepted on loopback.
  await page.route('**/*', async route => {
    const u = new URL(route.request().url());
    if (u.origin !== origin || route.request().method() !== 'GET' || !/^\/(portal\.html|[\w-]+\.css|src\/[\w-]+\.js|assets\/icon\.svg)$/.test(u.pathname)) return route.abort();
    const sendJS = body => route.fulfill({ contentType:'text/javascript', body });
    if (u.pathname === '/src/config.js') return sendJS("export const hasSupabaseConfig=()=>true, SUPABASE_URL=location.origin, SUPABASE_PUBLISHABLE_KEY='';");
    if (u.pathname === '/src/supabase.js' && u.search !== '?fixture-base') return sendJS(`export * from './supabase.js?fixture-base';
      const data=${JSON.stringify(data)};
      export const getCurrentSession=async()=>({user:{id:data.profile.id}}), requestTournamentMembership=async()=>{},
        loadOwnTournamentMemberships=async()=>data.memberships, loadPlayerData=async()=>data;
      export const getSupabase=async()=>({rpc:async()=>({data:${JSON.stringify(totals)}}),from:()=>{const q={select:()=>q,eq:()=>q,order:async()=>({data:[]})};return q;}});`);
    const contentType = {html:'text/html', css:'text/css', js:'text/javascript', svg:'image/svg+xml'}[u.pathname.split('.').at(-1)];
    return route.fulfill({contentType, body:await readFile(new URL(u.pathname.slice(1),root))});
  });
  await page.goto(`${origin}/portal.html`);
  await page.locator('#memberNav').getByRole('button', {name:'More',exact:true}).click();
  const guide = page.locator('#rulesList');
  await expect(guide).toBeVisible();
  assert.deepEqual(await guide.locator('article p').allTextContents(), published.map(r => r.body));
  checkPlayerRules(await guide.innerText());
  assert.deepEqual((await f.sheet()).contests, []);
});
