import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { withCompetitionFixture } from '../scripts/e2e/competition-fixture.mjs';

const read = file => readFile(new URL(`../${file}`, import.meta.url), 'utf8');

test('the posted gross vectors discriminate best net, lowest gross, and a mistaken 100% allowance', async () => {
  const { frontNineGross } = await import('../e2e/helpers/cup-matchups-journey.mjs');
  assert.ok(Array.isArray(frontNineGross), 'the hosted clicks must use an auditable nine-hole fixture');
  assert.equal(frontNineGross.length, 9);
  assert.ok(frontNineGross.every(h => h.length === 4 && h.every(g => Number.isInteger(g) && g >= 1 && g <= 15)));
  // Independent oracle, not the site's golf helpers. SI = hole number, rating = par, slope = 113.
  // Columns alternate Blue / White; only the first two golfers ever submit.
  function result(allowance) {
    const playing = [0, 0, 9, 4].map(index => Math.round(index * allowance));
    let diff = 0, played = 0;
    for (const gross of frontNineGross) {
      ++played;
      const n = gross.map((v, i) => v - Number(played <= playing[i]));
      diff += Math.sign(Math.min(n[1], n[3]) - Math.min(n[0], n[2]));
      if (Math.abs(diff) > 9 - played) break;
    }
    return [diff, played];
  }
  assert.deepEqual(result(0.90), [1, 9], 'Blue wins the full nine by one');
  assert.deepEqual(result(0), [-3, 8], 'lowest gross alone awards the wrong side');
  assert.deepEqual(result(1), [2, 9], '90%, not the raw course handicap, matters on the last hole');
  assert.ok(frontNineGross[0][0] < frontNineGross[0][2] - 1, 'Blue reporter counts on hole 1');
  const [blue, white, partner] = frontNineGross[3];
  assert.equal(blue, white); assert.equal(blue, partner, 'the Blue partner uniquely wins hole 4 on net from tied gross');
});

test('native readback rejects a silent partner as reporter, wrong owner, missing score or phantom round', async () => {
  const { verifyNativeLedger, frontNineGross } = await import('../e2e/helpers/cup-matchups-journey.mjs');
  assert.equal(typeof verifyNativeLedger, 'function');
  const players = [0,0,9,4].map((handicap,i) => ({ handicap, id: `golfer-${i}` }));
  const f = { players, course: { id: 'course' }, tee: { id: 'shared-tee' } };
  const rounds = players.map((p,i) => ({ id: `round-${i}`, match_id:'match', user_id:p.id, course_id:f.course.id, tee_id:f.tee.id, course_handicap:p.handicap }));
  const scores = rounds.flatMap((r,i) => frontNineGross.map((h,n) => ({id:`score-${i}-${n}`, round_id:r.id, user_id:r.user_id,
    hole_number:n+1, gross_score:h[i], submitted_by:players[i%2].id})));
  const saved = { rounds, scores };
  verifyNativeLedger(f, 'match', saved, [9,9]);
  for (const breakIt of [s=>{s.scores[18].submitted_by=players[2].id;}, s=>{s.scores[0].user_id=players[2].id;},
    s=>{s.scores[8].gross_score++;}, s=>{s.scores.pop();}, s=>{s.scores[1].hole_number=1;},
    s=>{s.rounds[1].course_handicap=18;}, s=>{s.rounds.push({...s.rounds[0],id:'personal',match_id:null});}]) {
    const corrupt = structuredClone(saved); breakIt(corrupt);
    assert.throws(() => verifyNativeLedger(f, 'match', corrupt, [9,9]), /^Error: Cup Play acceptance:/);
  }
  const blueOnly = { rounds:rounds.filter((_,i)=>!(i%2)), scores:scores.filter(s=>s.submitted_by===players[0].id && s.hole_number<=2) };
  verifyNativeLedger(f,'match',blueOnly,[2,0]);
});

test('standalone matchups runs the real organizer and matchup controls without displacing another journey or collecting private artifacts', async () => {
  const job = (await read('.github/workflows/disposable-e2e.yml')).split('  competition-archive:')[1];
  assert.match(job,/journey: rules2027\s+- journey: matchups/);
  assert.match(job,/supabase db reset --workdir "\$E2E_WORKDIR" --no-seed/);
  assert.match(job,/test "\$API_URL" = 'http:\/\/127\.0\.0\.1:54321'/);
  assert.match(job,/if: always\(\)\s+run: supabase stop --workdir "\$E2E_WORKDIR" --no-backup/);
  assert.match(job,/if: always\(\)\s+run: bash scripts\/e2e\/verify-competition-cleanup\.sh/);
  assert.doesNotMatch(job,/upload-artifact|\$\{\{\s*secrets\.|environment:\s*production/);
  const spec = await read('e2e/competition-tools.spec.mjs');
  assert.match(spec,/if \(competition.matchupsLane\) return playCupMatchups\(competition, portals\);/);
  const code = await read('e2e/helpers/cup-matchups-journey.mjs');
  for (const token of ['#matchPlanForm', "name: 'Match tee'", 'Save match plan', 'save_cup_side_match_plan', '#cupMatchups', '[data-cup-match-id=', '[data-cup-back]',
    '[data-cup-side-card]', '[data-cup-hole]', 'input[data-cup-player=', 'Save hole', 'submit_cup_side_hole', 'get_cup_side_card', 'get_public_tournament_preview']) assert.ok(code.includes(token), `missing real control/receipt: ${token}`);
  const extra=await read('e2e/helpers/cup-multimatch-journey.mjs');
  assert.match(code,/await playHeldStandings\(f,p,group,other,\[\[p\.blue,blueDocument\],\[p\.white,whiteDocument\]\]/,'both original scorers must check the unrelated tee change');
  assert.doesNotMatch(extra,/\.(?:newPage|goto|reload)\s*\(/,'the split-nines check must not replace the original scorer documents');
  assert.match(extra,/await changeUnplayedTee\(p\.organizer,f,other,ui\)/);
  assert.match(extra,/actionReply\(white,'submit_match_hole_outcome',\(\)=>button\(row,'Save hole'\)\.click\(\)\)/);
  assert.match(extra,/verifyOutcomeAward\(back,f\.players\[1\]\.id,ids,ledger\)/);
  assert.doesNotMatch(code+'\n'+extra,/\.rpc\(['"]submit_|\.from\(|\.insert\(|\.upsert\(|\.storageState\(|\.attach\(|console\.(?:log|error)|\.to(?:HaveText|ContainText|HaveValue|BeVisible)\(/);
});

test('a concurrent final-hole receipt needs exactly one new award and a recognized refusal for the other identical Save',async()=>{
  const {verifyFinalPair}=await import('../e2e/helpers/cup-matchups-journey.mjs');
  assert.equal(typeof verifyFinalPair,'function','the hosted last-hole race must verify both real replies');
  const expected={actor:'white',match:'match',segment:'front',tee:'tee',edition:'cup',hole:9,
    scores:[{user_id:'w',gross_score:4},{user_id:'partner',gross_score:5}]};
  const success={status:200,data:{actor_id:'white',tournament_id:'cup',match_id:'match',segment_id:'front',tee_id:'tee',hole_number:9,side:'silver',
    scores:expected.scores.map((v,i)=>({...v,id:`row-${i}`,hole_number:9})),completion:{finalized:true,already_final:false}}};
  const refused={status:400,data:{code:'P0001',message:'This Cup scorecard is final or cancelled.'}};
  verifyFinalPair(expected,[success,refused]);verifyFinalPair(expected,[refused,success]);
  for(const other of [success,{status:403,data:{code:'42501'}},{status:400,data:{code:'P0001',message:'Unrelated validation failure.'}}])
    assert.throws(()=>verifyFinalPair(expected,[success,other]),/Cup Play acceptance/);
  for(const bad of [{side:'cardinal'},{hole_number:8},{scores:[success.data.scores[0],success.data.scores[0]]},{completion:{finalized:true,already_final:true}}])
    assert.throws(()=>verifyFinalPair(expected,[{...success,data:{...success.data,...bad}},refused]),/Cup Play acceptance/);
});

// Negative controls for the hosted checker, not a substitute for the real hosted portal.
// A passing scoreboard on a refreshed document must not conceal a stale finishing tab.
test('the hosted finisher check rejects a stale Home, stale Cup, or different document even when the point elsewhere is correct',async t=>{
  const {verifyScorerViews}=await import('../e2e/helpers/cup-matchups-journey.mjs');
  assert.equal(typeof verifyScorerViews,'function','check Home and Cup on the precise tab that saved the last hole');
  const {chromium}=await import('@playwright/test');const browser=await chromium.launch({channel:'chrome'});t.after(()=>browser.close());
  const page=await browser.newPage({serviceWorkers:'block'});await page.context().setOffline(true);page.setDefaultTimeout(4000);
  const screen=`<nav aria-label="Member portal"><button>Home</button><button>Cup</button></nav>
    <section id="homeView"><div id="cupScorePreview"><strong>1</strong><strong>0</strong></div>
      <div id="recentResults"><article class="home-result-item"><div class="result-meta"><strong>FINAL</strong></div>
        <div class="result-details"><strong>Morning group</strong><span>Holes 1–9: Blue wins 1 Up</span></div></article></div></section>
    <section id="cupView" hidden><div id="cupStandingsScore"><strong>1</strong><strong>0</strong></div>
      <div id="cupMatchList"><article class="match-list-item"><div><strong>Morning group</strong><small>Blue wins 1 Up</small></div><strong>FINAL</strong></article>
      <article class="match-list-item"><div><strong>Next group</strong></div><strong>SCHEDULED</strong></article></div></section>
    <script>document.querySelector('nav').onclick=e=>{homeView.hidden=e.target.textContent!=='Home';cupView.hidden=!homeView.hidden;};</script>`;
  await page.setContent(screen);const original=await page.evaluateHandle(()=>document), run=()=>verifyScorerViews(page,original,'Morning group','Next group',600);
  await run();const first=page.locator('#cupScorePreview strong').first(), home=page.locator('#recentResults .result-meta strong'), cup=page.locator('#cupMatchList article').first().locator(':scope > strong');
  const cupBlue=page.locator('#cupStandingsScore strong').first(), homeVerdict=page.locator('.result-details span'), cupVerdict=page.locator('#cupMatchList small');
  for(const [field,bad,good] of [[first,'0','1'],[home,'UP NEXT','FINAL'],[cup,'SCHEDULED','FINAL'],[cupBlue,'0','1'],
    [homeVerdict,'Holes 1–9: White wins 1 Up','Holes 1–9: Blue wins 1 Up'],[cupVerdict,'Blue wins 2 Up','Blue wins 1 Up']]){
    await field.evaluate((n,v)=>n.textContent=v,bad);await assert.rejects(run,/Cup Play acceptance:/);await field.evaluate((n,v)=>n.textContent=v,good);
  }
  // A correct front nine alone cannot certify standings after a separate back-nine result.
  const back='Afternoon group';
  await page.evaluate(name=>{
    const home=document.querySelector('#recentResults article').cloneNode(true), cup=document.querySelector('#cupMatchList article').cloneNode(true);
    home.querySelector('.result-details strong').textContent=cup.querySelector('div > strong').textContent=name;
    home.querySelector('.result-details span').remove();cup.querySelector('small').remove();
    home.querySelector('.result-meta strong').textContent='UP NEXT';cup.querySelector(':scope > strong').textContent='SCHEDULED';
    document.querySelector('#recentResults').append(home);document.querySelector('#cupMatchList').append(cup);
  },back);
  const split=final=>verifyScorerViews(page,original,'Morning group','Next group',600,{name:back,final});
  await split(false);await assert.rejects(()=>split(true),/Cup Play acceptance:/,'unchanged 1–0 after the second award must fail');
  for(const id of ['#cupScorePreview','#cupStandingsScore'])await page.locator(`${id} strong`).last().evaluate(n=>n.textContent='1');
  await assert.rejects(()=>split(true),/Cup Play acceptance:/,'correct aggregate alone must not hide a scheduled outcome card');
  await page.locator('#recentResults article').last().locator('.result-meta strong').evaluate(n=>n.textContent='FINAL');
  await assert.rejects(()=>split(true),/Cup Play acceptance:/,'a correct Home must not hide a stale Cup');
  await page.locator('#cupMatchList article').last().locator(':scope > strong').evaluate(n=>n.textContent='FINAL');
  await assert.rejects(()=>split(true),/Cup Play acceptance:/,'a correct tie and final badge do not identify the second winner');
  await page.locator('#recentResults article').last().locator('.result-details').evaluate(n=>{
    const label=document.createElement('span');label.textContent='Holes 10–18: White wins 5 & 4';n.append(label);
  });
  await assert.rejects(()=>split(true),/Cup Play acceptance:/,'both views must identify the hole-winner result');
  await page.locator('#cupMatchList article').last().locator('div').evaluate(n=>{
    const label=document.createElement('small');label.textContent='White wins 5 & 4';n.append(label);
  });await split(true);
  await page.goto('about:blank');await page.setContent(screen);await assert.rejects(run,/Cup Play acceptance:/);await original.dispose();
});

test('the split-nine checker requires exactly the White reporter’s stored outcomes, a native back-nine final and its one award',async t=>{
  const helper=await import('../e2e/helpers/cup-multimatch-journey.mjs');assert.equal(typeof helper.verifyOutcomeAward,'function','the hosted split-nine check needs independent native readback');
  const {legacyField}=await import('./fixtures/cup-legacy-setup.mjs');const f=await legacyField(t);await f.migrate(52,56);
  const match=await f.plan([{...f.nine,start_hole:10,end_hole:18,entry_mode:'hole_outcomes'}],{name:'Separate outcome nine'});
  const [s]=await f.rows('select id from match_segments where match_id=$1',[match]);const ids=[];
  for(let n=10;n<=14;n++){const receipt=await f.saveOutcome(f.white,s.id,n,'silver');ids.push(receipt.outcome.id);}
  const stored={outcomes:await f.rows('select id,segment_id,hole_number,winner,submitted_by from match_hole_outcomes where segment_id=$1 order by hole_number',[s.id]),
    segments:(await f.rows('select to_jsonb(s) as value from match_segments s where match_id=$1',[match])).map(r=>r.value),audits:await f.rows('select * from match_result_audit where match_id=$1',[match])};
  const verify=data=>helper.verifyOutcomeAward({match,segment:s.id},f.white,ids,data);verify(stored);
  for(const change of [r=>r.outcomes.pop(),r=>r.outcomes[0].submitted_by=f.blue,r=>r.outcomes[4].hole_number=15,r=>r.outcomes[0].winner='halved',r=>r.outcomes[0].id=r.outcomes[1].id,
    r=>r.segments[0].point_value=2,r=>r.segments[0].differential=5,r=>r.audits.push(r.audits[0]),r=>r.audits[0].segment_id=f.id]){
    const data=structuredClone(stored);change(data);assert.throws(()=>verify(data),/Cup Play acceptance:/);
  }
});

test('canonical swapped-opponent Singles binds the official tee; the other 2027 control still uses its legacy planner', async () => {
  const { playSingles } = await import('../e2e/helpers/rules2027-ledger.mjs');
  const players = [0,1,2,3].map(i=>({id:`synthetic-${i}`}));
  for (const target of [true,false]) {
    let sent;
    const stop = new Error('stop after choosing planner');
    const organizer = { async rpc(name, args) { sent = {name,args}; throw stop; } };
    await assert.rejects(playSingles({ organizer,players }, 'edition','course','tee',{target}), e=>e===stop);
    assert.equal(sent.name, target ? 'save_cup_side_match_plan' : 'save_match_plan_with_entry_modes');
    assert.equal(Object.hasOwn(sent.args,'p_tee_id'), target);
    if (target) assert.equal(sent.args.p_tee_id,'tee');
    assert.deepEqual(sent.args.segment_payload.map(s=>s.players.map(p=>p.user_id)), [['synthetic-0','synthetic-1'],['synthetic-2','synthetic-1']]);
  }
  const old = await read('e2e/helpers/rules2027-journey.mjs');
  assert.ok(old.includes('new CupMatchupCard(') && old.includes('card.enterPlay()') && old.includes('card.open()'));
  assert.doesNotMatch(old,/locator\('#(?:matchSelect|teeSelect)'\)\.selectOption/);
});

test('matchups cannot provision in the shared smoke lane or replace a populated dedicated stack', async () => {
  const env = { E2E_SUPABASE_URL: 'http://127.0.0.1:54321', E2E_COMPETITION_JOURNEY: 'matchups' };
  const unused = () => assert.fail('must refuse before creating identities');
  await assert.rejects(withCompetitionFixture(unused, env, unused), /requires a standalone stack/);
  for (const table of ['profiles', 'tournaments']) {
    const key = crypto.randomUUID();
    const own = { ...env, E2E_COMPETITION_ARCHIVE_LANE: '1', E2E_SUPABASE_PUBLISHABLE_KEY: key, E2E_SERVICE_ROLE_KEY: key, E2E_USER_PASSWORD: key };
    await assert.rejects(withCompetitionFixture(unused, own, async (url, opts) => {
      assert.equal(opts.method, 'GET');
      assert.equal(url.origin, env.E2E_SUPABASE_URL);
      return Response.json(url.pathname === `/rest/v1/${table}` && !url.searchParams.has('status') ? [{ id: 'occupied' }] : []);
    }), /fresh standalone stack/);
  }
});
