import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';
import { openMixedPage } from './fixtures/cup-mixed-page.mjs';
import { fridayField } from './fixtures/friday-pair-list.mjs';

let chrome;
before(async () => { chrome = await chromium.launch({channel:'chrome', args:['--disable-background-networking']}); });
after(async () => { await chrome?.close(); });
const nav = (page, name) => page.locator('#memberNav').getByRole('button', {name, exact:true}).click();
const times = ['1:40 PM','1:53 PM','2:06 PM','2:20 PM'];

async function publicPage(t, f) {
  const origin = 'http://127.0.0.1';
  const page = await chrome.newPage({serviceWorkers:'block', timezoneId:'Asia/Tokyo', viewport:{width:320,height:640}});
  t.after(() => page.close()); await page.context().setOffline(true);
  const errors = [], control = {page, fail:false};
  page.on('pageerror', e=>errors.push(e.message));
  page.on('console', m=>{ if (m.type()==='error') errors.push(m.text()); });
  t.after(() => assert.deepEqual(errors, []));
  await page.clock.install({time:new Date('2027-03-19T18:01Z')});
  await page.exposeFunction('previewRpc', async name => {
    assert.equal(name, 'get_public_tournament_preview');
    return control.fail ? {error:{message:'offline'}} : {data:await f.preview()};
  });
  await page.route('**/*', route => {
    const request = route.request(), u = new URL(request.url());
    if (request.method()==='GET' && u.origin===origin) {
      const js = body => route.fulfill({contentType:'text/javascript',body});
      if (u.pathname==='/src/config.js') return js("export const hasSupabaseConfig=()=>true,SUPABASE_URL=location.origin,SUPABASE_PUBLISHABLE_KEY='local';");
      if (u.pathname==='/src/supabase.js' && u.search!=='?original') return js(`
        import { loadPublicTournamentPreview as read } from './supabase.js?original';
        export const loadPublicTournamentPreview = () => read({rpc:window.previewRpc});
        export const loadLegacyArchive = async () => [];`);
      if (/^\/(index\.html|[\w-]+\.css|src\/[\w-]+\.js|assets\/(pinehurst\/)?[\w.-]+)$/.test(u.pathname)) {
        return route.fulfill({path:fileURLToPath(new URL('..'+u.pathname,import.meta.url))});
      }
    }
    errors.push(`Unexpected ${request.method()} ${u.pathname}`); return route.abort();
  });
  await page.goto(`${origin}/index.html?day=2027-03-19#itinerary`);
  await expect(page.locator('#previewStatus')).toHaveAttribute('data-state','ready');
  return control;
}

test('public Friday uses one card, one lineup per side and two readable nines for each assigned tee time', async t => {
  const f = await fridayField(t); await f.publish();
  const {page} = await publicPage(t,f);
  const cards = page.locator('#matchList .match-card');
  await expect(cards).toHaveCount(0);
  await expect(page.locator('#pairingNotice')).toBeVisible();
  await f.status('open'); await page.clock.fastForward(61_000);
  await expect(cards).toHaveCount(8);
  await expect(page.locator('#pairingNotice')).toBeHidden();
  const member = await memberPage(t,f);
  await nav(member.page,'Cup');
  await expect(member.page.locator('#cupMatchList article').filter({hasText:'2v2 Scramble'})).toHaveCount(4);
  const pairs = cards.filter({hasText:'2v2 Scramble'});
  await expect(pairs).toHaveCount(4);
  for (const [i,g] of f.groups.filter(g=>g.kind==='pairs').entries()) {
    const card = pairs.nth(i);
    await expect(card).toContainText(times[i]);
    await expect(card).toContainText('Pinehurst No. 4');
    await expect(card.locator('.pairing strong')).toHaveText([g.blue,g.white].map(ids=>ids.map(id=>f.names.get(id)).join(' & ')));
    await expect(card.locator('.segment-results span')).toHaveText([/Front 9.*Scheduled/,/Back 9.*Scheduled/]);
    assert.ok(await card.evaluate(c=>c.scrollWidth<=c.clientWidth && c.getBoundingClientRect().right<=innerWidth));
  }
});

async function checkRows(page) {
  const rows = page.locator('#cupMatchList .match-list-item');
  for (const width of [320, 390, 1024]) {
    await page.setViewportSize({width, height:640});
    const problems = await rows.evaluateAll(async rows => {
      await document.fonts.ready;
      const issues = [];
      for (const row of rows) {
        const parts = [...row.querySelectorAll('div > strong, small')];
        if (parts.length < 3) issues.push('missing match details');
        let bottom = -Infinity;
        for (const part of parts) {
          const box = part.getBoundingClientRect();
          if (!box.height || box.top < bottom + 2) issues.push(`line runs into previous: ${part.textContent}`);
          bottom = box.bottom;
        }
        if (row.scrollWidth > row.clientWidth + 1 || row.getBoundingClientRect().right > innerWidth) issues.push('card overflows');
      }
      return issues;
    });
    assert.deepEqual(problems, [], `${width}px: separate, unclipped match details`);
  }
}

// The bootstrap and opened Play card can see this member's private Texas rows.
// The assignment picker gets only a count. Neither read supplies Cup results.
async function memberPage(t, f, actor = f.whitePartner) {
  const member = {writes:[], errors:[], reads:0};
  const squads = (match = null, count = false) => f.as(actor,`select q.*,to_jsonb(s) texas_scramble_sessions,
    (select jsonb_agg(to_jsonb(p)||jsonb_build_object('profiles',jsonb_build_object('display_name',u.display_name)) order by p.playing_order)
      from texas_scramble_squad_players p join profiles u on u.id=p.user_id where p.squad_id=q.id) texas_scramble_squad_players,
    (select ${count ? "jsonb_build_array(jsonb_build_object('count',count(*)))" : "coalesce(jsonb_agg(h order by h.hole_number),'[]')"}
      from texas_scramble_hole_scores h where h.squad_id=q.id) texas_scramble_hole_scores
    from texas_scramble_squads q join texas_scramble_sessions s on s.id=q.session_id
    where s.tournament_id=$1 and ($2::uuid is null or q.match_id=$2)`,[f.cup,match]);
  const adapter = {async newPage(options) {
    const page = await chrome.newPage({...options, timezoneId:'Asia/Tokyo'});
    const bind = page.exposeFunction.bind(page);
    page.exposeFunction = (binding,original) => {
      if (binding==='testRpc') return bind(binding,async (name,args)=>{
        if (name==='submit_texas_scramble_hole' && member.submitTexas) return member.submitTexas(args);
        if (!/^get_|^request_tournament_membership$/.test(name)) member.errors.push(`Unexpected ${name}`);
        if (member.gate && name==='get_competition_totals') return member.gate(()=>original(name,args));
        return await member.rpc?.(name,args) ?? original(name,args);
      });
      if (binding!=='testRows') return bind(binding,original);
      return bind(binding,async (q,one)=>{
        if (q.table==='matches' && q.select.includes('match_segments(') && member.nativeReply) {
          return member.nativeReply(await original(q,one));
        }
        if (q.table==='texas_scramble_squads') {
          assert.deepEqual(q.filters,{'texas_scramble_sessions.tournament_id':f.cup});
          assert.match(q.select,/texas_scramble_hole_scores\(\*\)/);
          return {data:await squads()};
        }
        if (q.table==='match_players' && q.select.includes('texas_scramble_squads!')) {
          assert.equal(q.filters['matches.tournament_id'],f.cup);
          assert.ok(q.select.includes(`texas_scramble_hole_scores(${one?'*':'count'})`));
          const reply = await original(q,one);
          for (const row of one ? [reply.data] : reply.data) if (row?.matches.format==='scramble') {
            [row.matches.texas_scramble_squads] = await squads(row.matches.id,!one);
          }
          return reply;
        }
        if (q.table!=='pair_scramble_matches') return original(q,one);
        if (!q.filters.id) {
          // The base fixture's contains() is a no-op. Restrict the Home/Play
          // control to this golfer's real native card in the adapter instead.
          assert.equal(q.filters.tournament_id,f.cup);
          return {data:await f.as(actor,`select m.id,m.tournament_id,m.name,m.course_id,m.tee_id,m.course_name,m.tee_name,m.started_at,m.plan_version,m.roster,
            (select jsonb_agg(jsonb_build_object('nine',n.nine,'settled',n.settled) order by n.nine) from pair_scramble_nines n
              where n.match_id=m.id) pair_scramble_nines from pair_scramble_matches m where m.tournament_id=$1 and m.roster @> $2::jsonb`,
            [q.filters.tournament_id,JSON.stringify([{user_id:actor}])])};
        }
        try {
          member.reads++;
          assert.equal(q.filters.tournament_id,f.cup);
          assert.deepEqual(q.filters['pair_scramble_scores.hole'],[1,10]);
          assert.equal(q.select.replace(/\s+/g,''),'id,tournament_id,course_id,tee_id,roster,pair_scramble_nines(match_id,nine,played,lead,settled),pair_scramble_scores(hole)');
          const query = () => f.as(actor,`select m.id,m.tournament_id,m.course_id,m.tee_id,m.roster,
            (select jsonb_agg(jsonb_build_object('match_id',n.match_id,'nine',n.nine,'played',n.played,'lead',n.lead,'settled',n.settled)
              order by n.nine desc) from pair_scramble_nines n where n.match_id=m.id) pair_scramble_nines,
            coalesce((select jsonb_agg(jsonb_build_object('hole',s.hole)) from pair_scramble_scores s
              where s.match_id=m.id and s.hole=any($3::int[])),'[]') pair_scramble_scores
            from pair_scramble_matches m where m.tournament_id=$1 and m.id=any($2::uuid[]) order by m.match_no desc`,
            [q.filters.tournament_id,q.filters.id,q.filters['pair_scramble_scores.hole']]);
          const data = await (member.gate ? member.gate(query) : query());
          return await member.reply?.(data) ?? {data};
        } catch (e) { member.errors.push(e.message); throw e; }
      });
    };
    return page;
  }};
  member.page = await openMixedPage(t,adapter,f,actor,'portal.html',member.writes);
  member.doc = await member.page.evaluateHandle(()=>document);
  t.after(() => {assert.deepEqual(member.errors,[]); assert.deepEqual(member.writes,[]);});
  return member;
}

test('Cup discovers the published pairs after sign-in during setup, between morning Texas and Saturday', async t => {
  const f = await fridayField(t);
  await f.as(f.admin, 'select public.save_cup_side_match_plan($1,$2,$3)', [JSON.stringify({ tournament_id:f.cup, course_id:f.tee.course_id,
    name:'Saturday Best Ball', session:'Saturday', starts_at:'2027-03-20T14:12Z' }),
    JSON.stringify([{segment_number:1, start_hole:1, end_hole:9, format:'fourball', scoring_mode:'net', handicap_allowance:90,
      point_value:1, entry_mode:'individual_scores', players:f.players}]), f.tee.id]);
  const member = await memberPage(t,f), {page} = member;
  const cards = page.locator('#cupMatchList .match-list-item');
  const pairs = cards.filter({hasText:'2v2 Scramble'});
  await nav(page, 'Cup'); await expect(cards).toHaveCount(1);
  await expect(page.locator('#cupStandingsScore:visible strong')).toHaveText(['0','0']);
  assert.equal(member.reads,0);
  const saved = await f.publish();
  await nav(page,'Play');
  const assigned = page.locator(`[data-cup-match-id="${saved[4].card_id}"]`);
  await expect(assigned).toBeVisible(); await expect(assigned).toContainText('1:40 PM ET');
  await expect(assigned).toContainText('Birch 10 & Birch 9');
  await nav(page,'Cup');
  await expect(cards).toHaveCount(9);
  await expect(pairs).toHaveCount(4);
  await expect(cards.first()).toContainText('Texas Scramble');
  await expect(cards.nth(3)).toContainText('Texas Scramble');
  await expect(cards.last()).toContainText('Saturday Best Ball');
  await expect(cards.locator(':scope > strong')).toHaveText(Array(9).fill('SCHEDULED'));
  await expect(cards.first()).toContainText('Pinehurst No. 3');
  await expect(cards.first()).toContainText('Casey MontgomeryWorthingtonExample');
  for (const [i,g] of f.groups.filter(g=>g.kind==='pairs').entries()) {
    const card = cards.nth(4+i);
    await expect(card).toContainText('2v2 Scramble');
    await expect(card).toContainText('Pinehurst No. 4');
    await expect(card).toContainText(times[i]+' ET');
    await expect(card).toContainText('White tees');
    await expect(card.locator('small')).toContainText([`Blue: ${g.blue.map(id=>f.names.get(id)).join(' & ')}`,
      `White: ${g.white.map(id=>f.names.get(id)).join(' & ')}`, /Front 9.*Scheduled/, /Back 9.*Scheduled/]);
    await expect(card.locator(':scope > strong')).toHaveText('SCHEDULED');
  }
  await checkRows(page);
  await nav(page,'Home'); await nav(page,'Cup');
  await expect(page.locator('#cupStandingsScore:visible strong')).toHaveText(['0','0']);
  await expect(cards).toHaveCount(9);
  assert.ok(await page.evaluate(d=>document===d,member.doc));
});

test('a Texas submission changes only that match from SCHEDULED to LIVE to FINAL on both golfers’ retained Cup pages', async t => {
  const f = await fridayField(t), [slot] = await f.publish();
  await f.status('live');
  const [tee] = await f.rows('select * from tees where id=$1',[slot.tee_id]);
  const [squad] = await f.rows('select q.id,m.status from texas_scramble_squads q join matches m on m.id=q.match_id where m.id=$1',[slot.card_id]);
  assert.equal(squad.status,'live','the tee was locked at publication');
  const scorer = await memberPage(t,{...f,tee},f.bluePartner);
  const observer = await memberPage(t,{...f,tee},f.whitePartner);
  const check = async status => {
    for (const {page,doc} of [observer,scorer]) {
      await nav(page,'Cup');
      const cards = page.locator('#cupMatchList article').filter({hasText:'Texas Scramble'});
      await expect(cards.first()).toContainText('08:00 AM');
      await expect(cards.locator(':scope > strong')).toHaveText([status,'SCHEDULED','SCHEDULED','SCHEDULED'],{timeout:2000});
      await expect(page.locator('#cupMatchList')).not.toContainText(/Saved by|Team gross|Tee shot used/i);
      assert.ok(await page.evaluate(d => document===d,doc));
    }
    assert.equal((await f.preview()).matches[0].status,status.toLowerCase());
  };
  await check('SCHEDULED');
  const posts = [];
  scorer.submitTexas = async args => {
    posts.push(args);
    return (await f.as(f.bluePartner,'select public.submit_texas_scramble_hole($1,$2,$3,$4) data',
      [args.target_squad_id,args.target_hole_number,args.target_gross_score,args.target_tee_shot_player_id]))[0];
  };
  await nav(scorer.page,'Play');
  await scorer.page.locator(`[data-cup-match-id="${slot.card_id}"]`).click();
  const first = scorer.page.locator('#teamScorecardRows .team-hole-row').first();
  await first.getByLabel('Team gross').fill('4');
  await first.getByLabel('Tee shot used').selectOption(f.blue);
  await first.getByRole('button',{name:'Save hole'}).click();
  await expect(first.getByRole('button',{name:'Locked'})).toBeDisabled();
  assert.deepEqual(posts,[{target_squad_id:squad.id,target_hole_number:1,target_gross_score:4,target_tee_shot_player_id:f.blue}]);
  const raw = user => f.as(user,'select hole_number,gross_score,submitted_by from texas_scramble_hole_scores where squad_id=$1',[squad.id]);
  assert.deepEqual(await raw(f.bluePartner),[{hole_number:1,gross_score:4,submitted_by:f.bluePartner}]);
  assert.deepEqual(await raw(f.whitePartner),[]);
  await check('LIVE');
  for (let h=2; h<=18; h++) await f.as(f.blue,'select public.submit_texas_scramble_hole($1,$2,4,$3)',[squad.id,h,slot.blue[(h-1)%4]]);
  await check('FINAL');
  assert.equal((await raw(f.blue)).length,18);
  assert.deepEqual(await raw(f.whitePartner),[]);
  assert.equal(posts.length,1);
});

test('Cup shows a scored Texas match as LIVE to both scorer and observer in another 2027 edition', async t => {
  const f = await fridayField(t);
  const {bluePartner:scorer, whitePartner:observer} = f;
  await f.db.query("update tournaments set slug='practice-cup-2027',status='live' where id=$1",[f.cup]);
  const [{id:session}] = await f.as(f.admin,'select public.save_texas_scramble_plan($1,$2) id',[
    JSON.stringify({tournament_id:f.cup,name:'Practice Texas',session_label:'Morning',starts_at:'2027-03-19T12:00Z',
      course_id:f.tee.course_id,tee_id:f.tee.id,start_hole:1,end_hole:18,required_tee_shots:4}),
    JSON.stringify([{label:'Practice Texas',side:'cardinal',squad_number:1,player_ids:[f.blue,scorer]}]),
  ]);
  const [squad] = await f.as(scorer,'select id,match_id from texas_scramble_squads where session_id=$1',[session]);
  await f.as(scorer,'select public.submit_texas_scramble_hole($1,1,4,$2)',[squad.id,f.blue]);
  const holes = actor => f.as(actor,'select hole_number,gross_score,submitted_by from texas_scramble_hole_scores where squad_id=$1',[squad.id]);
  assert.deepEqual(await holes(scorer),[{hole_number:1,gross_score:4,submitted_by:scorer}]);
  assert.deepEqual(await holes(observer),[]);
  assert.deepEqual(await f.as(observer,'select m.status,m.cup_texas_started from matches m where id=$1',[squad.match_id]),
    [{status:'live',cup_texas_started:null}]);
  for (const [role,actor] of Object.entries({scorer,observer})) {
    const {page} = await memberPage(t,f,actor);
    await nav(page,'Cup');
    const card = page.locator('#cupMatchList article').filter({hasText:'Practice Texas'});
    await expect(card).toBeVisible();
    await expect(card).not.toContainText(/Saved by|Team gross|Tee shot used/i);
    await expect(card.locator(':scope > strong'),role).toHaveText('LIVE',{timeout:2000});
  }
});

test('a missing Texas start is not a verdict; a fresh setup read recovers it without publishing anything', async t => {
  const f = await fridayField(t), [slot] = await f.publish();
  const [squad] = await f.rows('select id from texas_scramble_squads where match_id=$1',[slot.card_id]);
  await f.as(f.blue,'select public.submit_texas_scramble_hole($1,7,5,$2)',[squad.id,f.blue]);
  const member = await memberPage(t,f), {page} = member;
  const card = page.locator('#cupMatchList article').filter({hasText:'08:00 AM'}).locator(':scope > strong');
  for (const bad of [null,'false',undefined]) {
    member.nativeReply = reply => {
      reply.data.find(m=>m.id===slot.card_id).cup_texas_started = bad;
      return reply;
    };
    await nav(page,'Cup');
    await expect(card).toContainText('UNAVAILABLE',{timeout:1800});
    await expect(page.locator('#cupStandingsScore:visible strong')).toHaveText(['0','0']);
    member.nativeReply = null;
    await nav(page,'Cup');
    await expect(card).toHaveText('LIVE');
  }
  await nav(page,'Home');
  await expect(page.locator('#recentResults article').filter({hasText:'08:00 AM'}).locator('.result-meta strong')).toHaveText('LIVE');
  assert.deepEqual((await f.preview()).matches,[]);
});

test('account identifiers pasted into display names never enter the anonymous feed or Cup lists', async t => {
  const f = await fridayField(t);
  await f.db.query("update profiles set display_name=case when id=$1 then 'test@local.test' else 'Player '||id::text end where id=any($2)",
    [f.blue,[f.blue,f.white]]);
  await f.publish(); await f.status('live');
  const unsafe = /@|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}/i;
  const visible = await f.preview();
  assert.equal(unsafe.test(JSON.stringify(visible)),false,'anonymous RPC must withhold addresses and IDs');
  assert.deepEqual(visible.matches[4].segments[0].pairings.map(p=>p.displayName),[f.names.get(f.bluePartner),'Player',f.names.get(f.whitePartner),'Player']);
  const {page} = await memberPage(t,f); await nav(page,'Cup');
  await expect(page.locator('#cupMatchList article')).toHaveCount(8);
  assert.equal(unsafe.test(await page.locator('#cupMatchList').innerText()),false,'Cup must not show an address or account ID');
});

test('a win and a split refresh on both original pages, without double counting or treating a failed read as zero', async t => {
  const f = await fridayField(t), slots = await f.publish(), pair = slots[4];
  await f.status('live'); await f.ordinary();
  const member = await memberPage(t,f), home = await publicPage(t,f);
  const cup = member.page, page = home.page;
  const memberScore = cup.locator('#cupStandingsScore:visible strong');
  const publicScore = page.locator('#cardinalTotal:visible, #silverTotal:visible');
  const match = cup.locator('#cupMatchList article').filter({hasText:'1:40 PM'});
  const publicMatch = page.locator('#matchList .match-card').filter({hasText:'1:40 PM'});
  await nav(cup,'Cup'); await expect(memberScore).toHaveText(['0','1']);
  await expect(publicScore).toHaveText(['0','1']);
  await expect(match.locator(':scope > strong')).toHaveText('SCHEDULED');
  await f.post(pair,1,5,3,7);
  await nav(cup,'Cup'); await page.clock.fastForward(61_000);
  for (const card of [match,publicMatch]) {
    await expect(card).toContainText('Front 9 · Blue wins 5 & 4');
    await expect(card).toContainText('Back 9 · Scheduled');
  }
  await expect(match.locator(':scope > strong')).toHaveText('LIVE');
  await expect(memberScore).toHaveText(['1','1']); await expect(publicScore).toHaveText(['1','1']);
  await f.post(pair,10,18,4,4);
  const awards = () => f.rows('select source_id,blue_points::float8 blue,white_points::float8 white from pair_scramble_cup_rows where tournament_id=$1 order by display_order',[f.cup]);
  const ledger = await awards();
  assert.deepEqual(ledger.map(a=>[a.blue,a.white]),[[1,0],[0.5,0.5]]);
  home.fail = true; await page.clock.fastForward(61_000);
  await expect(page.locator('#scoreRetry')).toBeVisible();
  await expect(publicScore).toHaveText(['1','1']); await expect(publicMatch).toContainText('Back 9 · Scheduled');
  home.fail = false; await page.locator('#scoreRetry').click();
  await expect(publicScore).toHaveText(['1½','1½']); await expect(publicMatch).toContainText('Back 9 · Match Halved');
  const offline = {error:{message:'offline'}};
  member.rpc = name => name==='get_competition_totals' ? offline : undefined;
  await nav(cup,'Cup'); await expect(cup.locator('#cupStandingsStatus')).toContainText('unavailable');
  await expect(memberScore).toHaveText(['—','—']);
  await expect(match.locator(':scope > strong')).toHaveText('FINAL');
  await expect(match).toContainText('Back 9 · Match Halved');
  member.rpc = null;
  for (const broken of [() => offline, data=>({data:data.slice(1)}), data=>{ data[0].roster.reverse(); return {data}; }]) {
    member.reply = broken;
    await nav(cup,'Cup'); await expect(cup.locator('#cupMatchList')).toContainText(/Friday.*unavailable.*retry/i);
    await expect(memberScore).toHaveText(['1.5','1.5']);
    await expect(cup.locator('#cupMatchList')).toContainText('White wins 5 & 4');
    await expect(match).toHaveCount(0);
    member.reply = null; await nav(cup,'Cup');
    await expect(match).toContainText('Front 9 · Blue wins 5 & 4');
    await expect(match).toContainText('Back 9 · Match Halved');
    await expect(memberScore).toHaveText(['1.5','1.5']);
    await expect(cup.locator('#cupMatchList article')).toHaveCount(9);
  }
  const readCount = member.reads;
  const foreign = await f.rpc(f.whitePartner,'get_friday_tee_sheet($1)');
  foreign.tournament_id = slots[0].card_id;
  member.rpc = name => name==='get_friday_tee_sheet' ? {data:foreign} : undefined;
  await nav(cup,'Cup'); await expect(cup.locator('#cupMatchList')).toContainText(/Friday.*unavailable.*retry/i);
  assert.equal(member.reads,readCount,'never follow an unverified slot into the score tables');
  await expect(match).toHaveCount(0); await expect(memberScore).toHaveText(['1.5','1.5']);
  assert.deepEqual(await awards(),ledger);
  assert.ok(await cup.evaluate(d=>document===d,member.doc));
  await f.status('setup'); await page.clock.fastForward(61_000);
  await expect(page.locator('#matchList .match-card')).toHaveCount(0);
  await expect(page.locator('#pairingNotice')).toBeVisible(); await expect(publicScore).toHaveText(['0','0']);
});

test('settlement between the pair read and aggregate cannot leave a mismatched Cup score', async t => {
  const f = await fridayField(t), slots = await f.publish(), first = slots[4];
  await f.post(first,1,4,3,7);
  const member = await memberPage(t,f), {page} = member;
  const score = page.locator('#cupStandingsScore:visible strong');
  const card = page.locator('#cupMatchList article').filter({hasText:'1:40 PM'});
  await nav(page,'Cup'); await expect(score).toHaveText(['0','0']);
  await expect(card).toContainText('Front 9 · In play');
  // Pause the first SQL response, whichever reader ran first. The other read
  // may not reach the database until the actual deciding hole is committed.
  const resume = Promise.withResolvers();
  let requested=false, captured=false;
  member.gate = async read => {
    if (requested) { await resume.promise; return read(); }
    requested = true;
    const snapshot = await read(); captured = true;
    await resume.promise; return snapshot;
  };
  try {
    await nav(page,'Cup'); await expect.poll(()=>captured).toBe(true);
    await f.post(first,5,5,3,7);
  } finally { resume.resolve(); }
  await expect(score).toHaveText(['1','0']);
  await expect(card).toContainText('Front 9 · Blue wins 5 & 4');
  await expect(page.locator('#cupMatchList article')).toHaveCount(8);
});

test('Cup separates ordinary match, nine and assignment lines on narrow phones and desktop', async t => {
  const f = await createMixedEntryFixture(); t.after(() => f.db.close());
  await f.db.query("update tournaments set slug='hereford-cup-2027',edition_year=2027,status='setup',starts_on='2027-03-18',ends_on='2027-03-21' where id=$1", [f.tournament]);
  await f.db.query('update profiles set display_name=$2, handicap_index=0 where id=$1', [f.blue, 'Avery MontgomeryWorthingtonExample']);
  await f.as(f.admin, 'select public.save_cup_side_match_plan($1,$2,$3)', [JSON.stringify({ tournament_id:f.tournament, course_id:f.tee.course_id,
    name:'Saturday Best Ball', session:'Saturday', starts_at:'2027-03-20T14:12Z' }),
    JSON.stringify([1,10].map((start_hole,i) => ({ segment_number:i+1, start_hole, end_hole:start_hole+8, format:'fourball',
      scoring_mode:'net', handicap_allowance:90, point_value:1, entry_mode:'individual_scores', players:f.players }))), f.tee.id]);
  const writes = [], page = await openMixedPage(t, chrome, {...f, cup:f.tournament}, f.blue, 'portal.html', writes);
  await nav(page, 'Cup');
  const row = page.locator('#cupMatchList .match-list-item');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Holes 10–18');
  await expect(row).toContainText('Avery MontgomeryWorthingtonExample');
  await expect(page.locator('#cupStandingsScore:visible strong')).toHaveText(['0','0']);
  await checkRows(page);
  assert.deepEqual(writes, []);
});
