import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { withCompetitionFixture } from '../scripts/e2e/competition-fixture.mjs';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('synthetic singles cards distinguish the cap and the new back-nine opponent without pre-entering any score', async () => {
  const { singlesCard, singlesPlan } = await import('../e2e/helpers/rules2027-ledger.mjs');
  const players = ['scratch', 'twenty', 'sixteen', 'four'].map(id => ({ id }));
  const plan = singlesPlan('edition', 'course', players);
  assert.deepEqual(plan.segment_payload.map(s => [s.start_hole,s.end_hole,s.players.map(p => p.user_id)]),
    [[1,9,['scratch','twenty']],[10,18,['sixteen','twenty']]]);
  assert.ok(plan.segment_payload.every(s => s.entry_mode === 'individual_scores' && s.format === 'singles' && s.scoring_mode === 'net'
    && s.point_value === 1 && s.handicap_allowance === 100 && !Object.hasOwn(s, 'match_stroke_cap')));
  const cards = [0,1,2].map(singlesCard);
  assert.deepEqual(cards.map(c => [c.length,c[0].hole_number,c.at(-1).hole_number]), [[9,1,9],[18,1,18],[9,10,18]]);
  // Independent oracle, not the site's scorer. This tee has stroke index = hole number.
  const gross = (who,h) => cards[who].find(row => row.hole_number === h).gross_score;
  function score(blue, base, capped, start) {
    let diff = 0, played = 0;
    for (let h=start; h<start+9; h++) {
      const net = i => { const delta=[0,20,16][i]-base; const strokes=Math.floor(delta/18)+Number(h<=delta%18);
        return gross(i,h) - (capped ? Math.min(1,strokes) : strokes); };
      ++played; diff += Math.sign(net(1)-net(blue)); if (Math.abs(diff)>9-played) break;
    }
    return [diff,played];
  }
  assert.deepEqual(score(0,0,true,1),[0,9]);
  assert.deepEqual(score(0,0,false,1),[-2,8]);
  assert.deepEqual(score(2,16,true,10),[0,9]);
  assert.notDeepEqual(score(2,0,true,10),[0,9], 'a stale baseline must cost the back nine');
  cards[1][0].gross_score = 4;
  assert.deepEqual(score(0,0,true,1),[-1,9]);
});

// These are inputs to the acceptance checker, not a stand-in result from the hosted app.
// A correct aggregate must not excuse a different golfer, side, event, or invented placing.
test('outcome readback binds the entered winner and amount to both native ledgers', async () => {
  const { verifyOutcomeLedger } = await import('../e2e/helpers/rules2027-ledger.mjs');
  assert.equal(typeof verifyOutcomeLedger,'function','the canonical journey needs an independent native outcome checker');
  const trip='fixture-trip', id='drive', winner={id:'w',name:'Fixture White',side:'silver',points:2.5};
  const expected=[{kind:'long_drive',id,revision:2,state:'confirmed',places:[winner]}];
  const place={source_id:'place-one',event_id:id,tournament_id:trip,place:1,player_id:'w',display_name:'Fixture White',side:'silver'};
  const nativeEvent={id,tournament_id:trip,kind:'long_drive',state:'confirmed',revision:2,counts_for_cup:true};
  const event={...nativeEvent,entries:[],podium:[{...place,points:2.5}]};
  const totals={blue:0,white:2.5,event_count:1,pending_count:0};

  const snapshot={sheet:{tournament_id:trip,editable:false,outcome_entry:true,contests:[event]}, contests:[nativeEvent], entries:[],
    places:[{...place,half_points:5}], awards:[{tournament_id:trip,source_id:'place-one',event_name:'Long Drive',
      result_label:'1st · Fixture White · White',blue_points:0,white_points:2.5}], totals};
  const check=state=>verifyOutcomeLedger(state,trip,expected,totals);
  assert.deepEqual(check(snapshot),[{type:'skills',id:'place-one',blue:0,white:2.5,group:'Long Drive',label:'1st · Fixture White · White'}]);
  for(const [what,damage] of [
    ['wrong native finisher',s=>{s.places[0].player_id='other';}],
    ['wrong native side',s=>{s.places[0].side='cardinal';}],
    ['fixed instead of entered points',s=>{s.places[0].half_points=2;}],
    ['stale sheet revision',s=>{s.sheet.contests[0].revision--;}],
    ['wrong official name',s=>{s.sheet.contests[0].podium[0].display_name='Another golfer';}],
    ['extra zero place',s=>{s.places.push({...s.places[0],source_id:'invented',place:2,half_points:0});}],
    ['unasked contest',s=>{s.sheet.contests.push({...event,id:'extra',kind:'cradle',podium:[]});}],
    ['unasked native contest hidden by the sheet',s=>{s.contests.push({...nativeEvent,id:'unexpected',kind:'cradle'});}],
    ['fabricated qualifying entry',s=>{s.entries.push({event_id:id,stage:'qualifying'});}],
    ['wrong row source',s=>{s.awards[0].source_id='elsewhere';}],
    ['wrong award side',s=>{s.awards[0].blue_points=2.5;s.awards[0].white_points=0;}],
    ['wrong contest label',s=>{s.awards[0].event_name='The Cradle';}],
    ['stale member standings',s=>{s.totals.white=1;}],
  ]) {
    const changed=structuredClone(snapshot);damage(changed);
    assert.throws(()=>check(changed),/2027 acceptance:/,what);
  }
});

// Exercise the hosted driver's form interactions without a backend: an existing
// third-place golfer must be freed from that slot before moving them to first.
// This native-control fixture tests the driver, not the product or its RPC.
test('outcome driver clears an omitted place before promoting its golfer and never submits a draft', async t => {
  const { fillOutcomePlaces }=await import('../e2e/helpers/rules2027-journey.mjs');
  assert.equal(typeof fillOutcomePlaces,'function','the hosted form must support revising optional places');
  const { chromium }=await import('@playwright/test');
  const browser=await chromium.launch({channel:'chrome'});t.after(()=>browser.close());
  const page=await browser.newPage();
  const row=i=>`<label>Place ${i}<select name="place_${i}"><option value="">Choose player</option>${['A','B','C'].map((name,j)=>`<option value="${name}" ${i===j+1?'selected':''}>Golfer ${name}</option>`).join('')}</select></label><input type="number" step="0.5" name="points_${i}" value="1">`;
  await page.setContent(`<form data-skills="outcome">${row(1)}<details><summary>Optional places</summary>${row(2)}${row(3)}</details><button>Save result</button></form>`);
  await page.evaluate(()=>{
    const form=document.querySelector('form'), picks=[...form.querySelectorAll('select')];
    const sync=()=>picks.forEach(p=>[...p.options].forEach(o=>{o.disabled=Boolean(o.value) && picks.some(other=>other!==p && other.value===o.value);}));
    form.onchange=sync;sync();form.onsubmit=e=>{e.preventDefault();form.dataset.submitted='yes';};
  });
  const form=page.locator('form[data-skills=outcome]');
  await fillOutcomePlaces(form,[{id:'C',name:'Golfer C',points:2.5},{id:'B',name:'Golfer B',points:1}],false);
  assert.deepEqual(await form.locator('select').evaluateAll(nodes=>nodes.map(n=>n.value)),['C','B','']);
  assert.deepEqual(await form.locator('input').evaluateAll(nodes=>nodes.slice(0,2).map(n=>n.value)),['2.5','1']);
  assert.equal(await form.getAttribute('data-submitted'),null);
});

// Exercise the hosted runner's native RPC argument/receipt contracts without pretending
// PGlite is GoTrue/PostgREST. The actual JWT and browser controls run only on the hosted lane.
test('standalone runner preserves Friday, qualifying podium and no-points cancellation for a different 2027 edition', { timeout:90000 }, async t => {
  const { createMixedEntryFixture } = await import('../scripts/e2e/mixed-entry-fixture.mjs');
  const runner = await import('../e2e/helpers/rules2027-ledger.mjs');
  assert.equal(typeof runner.finishFriday, 'function', 'the canonical journey must finish the published native cards');
  const f = await createMixedEntryFixture();
  t.after(() => f.db.close());
  const id = f.tournament, ids = [f.blue,f.white,f.bluePartner,f.whitePartner];
  const actors = ids.map((id,i)=>({id,name:`Rules golfer ${i+1}`}));
  await f.db.query("update tournaments set edition_year=2027,starts_on='2027-03-18',ends_on='2027-03-21' where id=$1",[id]);
  await f.db.query('update tournament_memberships set team=null where tournament_id=$1',[id]);
  for (const [i,a] of actors.entries()) await f.db.query('update profiles set display_name=$2,handicap_index=$3 where id=$1',[a.id,a.name,[0,20,16,4][i]]);
  const client = actor => ({
    async rpc(name,args) {
      assert.match(name,/^[a-z_]+$/);
      const entries=Object.entries(args);
      for (const [k] of entries) assert.match(k,/^[a-z_]+$/);
      const named=entries.map(([k],i)=>`"${k}" => $${i+1}`).join(',');
      const values=entries.map(([k,v])=>k.endsWith('_payload') ? JSON.stringify(v) : v);
      return (await f.as(actor,`select to_jsonb(public."${name}"(${named})) as v`,values))[0].v;
    },
    async rows(table, fields, filters, order) {
      const names=[table,...(fields==='*' ? [] : fields.split(',')),...Object.keys(filters),...(order?[order]:[])];
      for(const n of names) assert.match(n,/^[a-z_]+$/);
      const where=Object.keys(filters).map((n,i)=>`"${n}"=$${i+1}`).join(' and ');
      assert.ok(where,'local readback must name its exact parent');
      return (await f.as(actor,`select to_jsonb(z) as v from (select ${fields} from public."${table}" where ${where}${order ? ` order by ${order}` : ''}) z`,Object.values(filters))).map(r=>r.v);
    },
  });
  const organizer=client(f.admin), golfers=ids.map(client), ctx={organizer,golfers,players:actors};
  await runner.draftFour(ctx,id);
  const {rows:tees}=await f.db.query("select c.id course_id,t.id tee_id from courses c join tees t on t.course_id=c.id where c.name in ('Pinehurst No. 3','Pinehurst No. 4') and t.name='White' and t.rating_category='M' order by c.name");
  assert.equal(tees.length,2);
  const blue=[ids[0],ids[2]], white=[ids[1],ids[3]];
  const groups=[['texas','12:00',blue,[]],['texas','12:12',[],white],['pairs','17:40',blue,white]].map(([kind,time,blue,white])=>({kind,starts_at:`2027-03-19T${time}:00Z`,blue,white}));
  const payload={date:'2027-03-19',texas:{...tees[0],required_tee_shots:4},pairs:{...tees[1],tie_rule:'split'},groups};
  const sheet=(await organizer.rpc('publish_friday_tee_sheet',{target_tournament_id:id,request_id:crypto.randomUUID(),draft_version:3,sheet_payload:payload})).sheet;
  const keys=await runner.finishFriday(ctx,id,sheet.groups);
  assert.deepEqual(keys.map(r=>[r.type,r.blue,r.white]),[['segment',1,0],['segment',0,2],['pair_scramble',0.5,0.5],['pair_scramble',0.5,0.5]]);
  await runner.noAwardLongDrive(ctx,id);
  const places=await runner.legacyCradleAwards(ctx,id,[1,0.5,0.5]);
  assert.deepEqual(places.map(r=>[r.type,r.blue,r.white]),[['skills',1,0],['skills',0,0.5],['skills',0.5,0]]);
  const native=await runner.readOutcomeLedger(golfers[3],id);
  assert.notEqual(native.sheet.outcome_entry,true,'a different 2027 slug keeps qualifying entry');
  assert.deepEqual(native.entries.map(e=>e.stage),['qualifying','qualifying','qualifying']);
  assert.deepEqual(native.places.sort((a,b)=>a.place-b.place).map(p=>[p.source_id,p.player_id,p.half_points]),
    places.map((p,i)=>[p.id,actors[i].id,[2,1,1][i]]));
  assert.deepEqual(native.awards.map(r=>[r.source_id,r.event_name,r.result_label,r.blue_points,r.white_points]),
    places.map(p=>[p.id,p.group,p.label,p.blue,p.white]));
  assert.equal(new Set([...keys,...places].map(r=>r.id)).size,7);
  const singles=await runner.playSingles(ctx,id,f.tee.course_id,f.tee.id,{
    target:false,
    async score(i,match,scores) {
      const round=await f.openRound(ids[i],match,f.tee.id,[0,20,16][i]);
      await f.saveScores(ids[i],round,scores);
      await f.complete(ids[i],match);
    },
  });
  assert.deepEqual(singles.map(r=>[r.type,r.blue,r.white]),[['segment',0,1],['segment',0.5,0.5]]);
  const scope={target_tournament_id:id};
  const archive=async()=>{
    const [edition]=await organizer.rows('legacy_editions','*',{source_tournament_id:id});
    return {edition,results:await organizer.rows('legacy_results','*',{edition_id:edition.id},'sort_order')};
  };
  assert.deepEqual(await organizer.rows('legacy_editions','id',{source_tournament_id:id}),[]);
  await organizer.rpc('complete_tournament_archive',scope);
  const snap=await archive(), expected=[...keys,...places,...singles];
  assert.equal(snap.edition.final_score,'Blue 4 - White 5');
  runner.verifyArchiveSources(snap,expected,[]);
  // An equal grand total must not hide a different recipient, swapped provenance or extra zero row.
  const switched=structuredClone(snap);[switched.results[0].source_segment_id,switched.results[1].source_segment_id]=[switched.results[1].source_segment_id,switched.results[0].source_segment_id];
  assert.throws(()=>runner.verifyArchiveSources(switched,expected,[]),/archive source/);
  const renamed=structuredClone(snap);renamed.results.find(r=>r.source_id===places[0].id).label='1st · Different golfer · Blue';
  assert.throws(()=>runner.verifyArchiveSources(renamed,expected,[]),/archive source/);
  const missingNine=singles[0].id;
  assert.throws(()=>runner.verifyArchiveSources({...snap,results:snap.results.filter(r=>r.source_segment_id!==missingNine)},expected.filter(e=>e.id!==missingNine),[]),/archive source/);
  assert.throws(()=>runner.verifyArchiveSources(snap,expected,[places[0]]),/archive source/);
  await organizer.rpc('complete_tournament_archive',scope);
  assert.deepEqual(await archive(),snap);
});

// Exercise the hosted readback checker in Chrome, not a substitute for the signed-in journey.
// A historical pick can move sides; an active teammate need not have been in the draft pool.
test('ordinary Cup readback requires visible counts, current members and only their matching captain badges', async t => {
  const { observerRostersVisible } = await import('../e2e/helpers/cup-rosters.mjs');
  assert.equal(typeof observerRostersVisible, 'function', 'the hosted observer must verify the open roster, not a draft turn');
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch({channel:'chrome'}); t.after(() => browser.close());
  const page = await browser.newPage();
  const board = {roster:[{id:'a',name:'Blue lead',team:'cardinal'},{id:'b',name:'Not drafted',team:'cardinal'},
    {id:'c',name:'White lead',team:'silver'},{id:'d',name:'Current name',team:'silver'},{id:'e',name:'Unassigned',team:null}],
    entries:[{id:'a',is_captain:true,side:'cardinal'},{id:'c',is_captain:true,side:'silver'},
      {id:'d',name:'Old name',is_captain:false,side:'cardinal'}]};
  const row = (name,captain=false) => `<li><span class="cup-roster-name">${name}</span>${captain ? '<span class="cup-roster-captain">Captain</span>' : ''}</li>`;
  const col = (side,rows) => `<section data-roster-side="${side}"><h3>Team ${side==='cardinal'?'Blue':'White'}</h3><span data-roster-count>2 players</span><ul>${rows}</ul></section>`;
  const markup = `<section id="cupView"><section id="cupStandings"></section><section id="cupTeamRosters"><h2>Team Rosters</h2>${col('cardinal',row('Not drafted')+row('Blue lead',true))}${col('silver',row('Current name')+row('White lead',true))}</section><details hidden id="cupCaptainTools" data-competition-member="draft"><summary>Captain tools</summary></details></section>`;
  const check = () => observerRostersVisible(page,board);
  await page.setContent(markup); assert.equal(await check(),true);
  const withScore = '<section id="cupStandings"><div id="cupStandingsScore"><span>Blue</span><strong>0</strong><span>White</span><strong>0</strong></div></section>';
  const grid = '<style>#cupTeamRosters,#cupStandingsScore{display:grid;grid-template-columns:1fr 1fr}#cupTeamRosters h2{grid-column:span 2}#cupStandingsScore strong{grid-row:2}</style>';
  await page.setContent(grid + markup.replace('<section id="cupStandings"></section>',withScore));
  assert.equal(await observerRostersVisible(page,board,true),true,'canonical fixture has visible standings and aligned rosters');
  await page.locator('#cupStandings').evaluate(n=>n.hidden=true);
  assert.equal(await observerRostersVisible(page,board,true),false,'a hidden canonical score cannot establish the under-score layout');
  await page.locator('#cupStandings').evaluate(n=>n.hidden=false);
  await page.locator('#cupStandingsScore strong').last().evaluate(n=>n.textContent='—');
  assert.equal(await observerRostersVisible(page,board,true),false,'loading is not a displayed White score');
  await page.locator('#cupStandingsScore strong').last().evaluate(n=>n.textContent='0');
  await page.locator('[data-roster-side="silver"] h3').evaluate(n=>n.style.marginLeft='20px');
  assert.equal(await observerRostersVisible(page,board,true),false,'White must align with its own score');
  for (const [label,damage] of [
    ['stale count',s=>s.replace('2 players','1 player')], ['count not loaded',s=>s.replace('2 players','—')],
    ['hidden count',s=>s.replace('data-roster-count','data-roster-count hidden')],
    ['wrong team',s=>s.replace('data-roster-side="silver"','data-roster-side="cardinal"')],
    ['wrong team heading',s=>s.replace('Team Blue','Team White')],
    ['old pick name',s=>s.replace('Current name','Old name')], ['unassigned substitute',s=>s.replace('Not drafted','Unassigned')],
    ['missing captain',s=>s.replace(row('Blue lead',true),row('Blue lead'))],
    ['ordinary golfer labeled captain',s=>s.replace(row('Not drafted'),row('Not drafted',true))],
    ['captain controls offered',s=>s.replace('details hidden','details')],
    ['legacy draft disclosure still offered',s=>s.replace('<details hidden','<details data-competition-member="draft"><summary>Captain draft</summary></details><details hidden')],
    ['orphan pick selector',s=>s.replace('<details hidden','<label>Choose player<select><option>Golfer</option></select></label><details hidden')],
    ['rosters behind disclosure',s=>s.replace('<h2>','<details><summary>Open</summary><h2>').replace('</ul></section></section>','</ul></section></details></section>')],
  ]) {
    await page.setContent(damage(markup)); assert.equal(await check(),false,label);
  }
  const empty={entries:[],roster:[{id:'e',name:'Unassigned',team:null}]};
  await page.setContent(markup.replaceAll('2 players','0 players').replace(/<ul>.*?<\/ul>/g,'<ul><li class="cup-roster-empty">No players assigned yet.</li></ul>'));
  assert.equal(await observerRostersVisible(page,empty),true);
  await page.locator('[data-roster-count]').first().evaluate(n=>n.textContent='');
  assert.equal(await observerRostersVisible(page,empty),false,'loading is not zero verified players');
});

// Real portal and SQL roles through the offline SDK adapter. The ordinary White player
// was assigned before the draft and is never in its pool; their name must not disappear.
test('hosted roster checks follow a preassigned observer and a newly named captain in their original Cup tabs', async t => {
  const { chromium } = await import('@playwright/test');
  const { createMixedEntryFixture } = await import('../scripts/e2e/mixed-entry-fixture.mjs');
  const { openMixedPage } = await import('./fixtures/cup-mixed-page.mjs');
  const { verifyObserverRosters, openCaptainTools, revisitCup } = await import('../e2e/helpers/cup-rosters.mjs');
  const db=await createMixedEntryFixture(); t.after(()=>db.db.close());
  const edition=db.tournament, actors=[db.blue,db.white,db.bluePartner,db.whitePartner].map((id,i)=>({id,name:`Local roster player ${i+1}`}));
  const [blue,white,pick,observer]=actors, fixture={tournament:{id:edition},captains:{blue,white},rulesLane:true};
  await db.db.query("update tournaments set slug='hereford-cup-2027',edition_year=2027 where id=$1",[edition]);
  await db.db.query("update tournament_memberships set status='active',role='admin' where tournament_id=$1 and user_id=$2",[edition,db.admin]);
  await db.db.query('update tournament_memberships set team=null where tournament_id=$1 and user_id=$2',[edition,pick.id]);
  for(const p of actors) await db.as(p.id,'update profiles set display_name=$2 where id=$1',[p.id,p.name]);
  const browser=await chromium.launch({channel:'chrome'}); t.after(()=>browser.close());
  const open=id=>openMixedPage(t,browser,{...db,cup:edition},id,'portal.html',[]);
  const reader=await open(observer.id), phone=await open(white.id);
  const before={status:'not_started',cardinal:[blue],silver:[white,observer]};
  for(const page of [reader,phone]) {await revisitCup(page); await verifyObserverRosters(page,fixture,before);}
  const original=await reader.evaluateHandle(()=>document); t.after(()=>original.dispose());
  await db.as(db.admin,"select public.start_captain_draft($1,$2,$3,$4,'silver','alternating')",[edition,blue.id,white.id,[pick.id]]);
  const tools=await openCaptainTools(phone);
  await tools.getByLabel('Choose player',{exact:true}).waitFor();
  await revisitCup(reader); await verifyObserverRosters(reader,fixture,{...before,status:'open'});
  await db.as(white.id,'select public.pick_captain_draft($1,$2,1)',[edition,pick.id]);
  await revisitCup(reader);
  const done=await verifyObserverRosters(reader,fixture,{status:'complete',cardinal:[blue],silver:[white,pick,observer]});
  assert.ok(!done.entries.some(e=>e.id===observer.id));
  assert.equal(await reader.evaluate(d=>d===document,original),true);
  const organizer=await open(db.admin), finished=await openCaptainTools(organizer);
  const handoff=finished.getByRole('link',{name:'Build Friday pairings',exact:true});
  await handoff.waitFor(); assert.equal(await handoff.getAttribute('href'),`admin.html?tool=friday&edition=${edition}`);
});

test('the hosted member readback rejects stale Cup points, a withdrawn winner and a replacement document',async t=>{
  const {memberOutcomeVisible}=await import('../e2e/helpers/rules2027-journey.mjs');
  assert.equal(typeof memberOutcomeVisible,'function','the member phone must verify its displayed result and Cup total together');
  const {chromium}=await import('@playwright/test');const browser=await chromium.launch({channel:'chrome'});t.after(()=>browser.close());
  const page=await browser.newPage(),result={kind:'cradle',id:'cradle-fixture',revision:2,state:'confirmed',places:[{name:'Practice White',side:'silver',points:2.5}]};
  // DOM inputs to the readback verifier, not a substitute for actually posting on the hosted or local database.
  await page.setContent('<section id="cupView"><div id="cupStandingsScore"><strong>0</strong><strong>2.5</strong></div><details data-competition-member="skills" open><summary>Skills Contests</summary><div data-competition-slot="skills"><select name="contest_kind"><option value="cradle">The Cradle</option></select><div data-skills-event="cradle-fixture" data-skills-revision="2"><section data-skills="official"><h3>Confirmed result</h3><ol><li>1st · Practice White · White · 2.5 Cup points</li></ol></section></div></div></details></section>');
  const doc=await page.evaluateHandle(()=>document);t.after(()=>doc.dispose());
  const check=(e,white)=>memberOutcomeVisible(page,doc,e,{blue:0,white});
  assert.equal(await check(result,2.5),true);
  await page.locator('#cupStandingsScore strong').last().evaluate(n=>n.textContent='0');assert.equal(await check(result,2.5),false,'winner updated but Cup still 0–0');
  const withdrawn={...result,revision:3,state:'running',places:[]};await page.locator('[data-skills-event]').evaluate(n=>n.dataset.skillsRevision='3');
  assert.equal(await check(withdrawn,0),false,'Cup points withdrawn but prior winner still confirmed');
  await page.locator('[data-skills=official]').evaluate(n=>n.remove());assert.equal(await check(withdrawn,0),true);
  await page.locator('[data-skills-event]').evaluate(n=>n.dataset.skillsEvent='different-record');assert.equal(await check(withdrawn,0),false,'an unrelated event is not a readback');
  // Rebuild an identical page after actual navigation; only the original document counts.
  await page.locator('[data-skills-event]').evaluate(n=>n.dataset.skillsEvent='cradle-fixture');const html=await page.content();
  await page.goto('data:text/html,'+encodeURIComponent(html));assert.equal(await check(withdrawn,0),false);
});

test('canonical release drives the supported scorecard, exact-row organizer edit and completion controls with private readbacks', async () => {
  const code=await read('e2e/helpers/rules2027-journey.mjs');
  for(const token of ['#matchSelect','#teeSelect','#saveRound','button[data-edit-hole][data-entry-id=','#holeEditSave',
    'publishFromEditor(', 'playSingles(', 'noAwardLongDrive(ctx,control)', 'legacyCradleAwards(ctx,control', 'COMPLETE 2027 HEREFORD CUP','#legacy-tab-2027','verifyPublicSkillsAwards(']) {
    assert.ok(code.includes(token),`missing canonical traversal: ${token}`);
  }
  assert.doesNotMatch(code,/E2E_SERVICE_ROLE_KEY|\.storageState\(|\.attach\(|console\.log\(|\.to(?:HaveText|ContainText|HaveValue|BeVisible)\(/);
  const play=code.slice(code.indexOf('export async function play2027Rules'));
  assert.match(play,/await verifyObserverRosters\(p\.partner,f,\{status:'not_started'/,'the canonical member sees both empty teams below visible scores');
  assert.match(play,/await draftFour\(ctx,target\);[\s\S]*?await verifyObserverRosters\(p\.member,f,\{status:'complete'/,'verify the populated teams on a second canonical member screen');
  assert.ok(play.indexOf('await playSkillsOutcomes(')>0 && play.indexOf('await playSkillsOutcomes(')<play.indexOf('await publishFromEditor('),
    'the canonical skills saves must work before the first scheduled match or Friday sheet');
  assert.match(code,/submitAndRead\(page,'record_skills_outcome',\(\)=>button\(form,'Save result'\)\.click\(\)\)/);
  assert.match(code,/submitAndRead\(page,'reopen_skills_contest',/);
  assert.match(code,/adminTool\(page,'skills',edition,\{contest:'cradle'\}\)/,'correct the existing Cradle from its exact organizer bookmark');
  assert.match(code,/interruptedLinkedSave\(page,edition,kind,post\)/,'exercise a committed result followed by a failed independent read and a read-only recovery');
  assert.match(code,/memberOutcomeVisible\(member,original,event,totals\)/,'compare the results and standings in the original member document');
  assert.doesNotMatch(code,/\.rpc\('(?:start_skills_contest|save_skills_entry|record_skills_outcome|confirm_skills_podium)'/,
    'the canonical form, not a setup call, must create and award the result');
});

test('dedicated rules traversal uses the existing fresh matrix, reviewed browser, unconditional stop and exact volume check', async () => {
  const job = (await read('.github/workflows/disposable-e2e.yml')).split('\n  competition-archive:')[1];
  assert.match(job, /journey: \[competition, weekend\]\s+include:\s+- journey: rules2027/);
  assert.match(job, /max-parallel: 1/);
  assert.match(job, /db reset --workdir "\$E2E_WORKDIR" --no-seed/);
  assert.match(job, /E2E_COMPETITION_JOURNEY: \$\{\{ matrix.journey \}\}/);
  assert.match(job, /e2e\/competition-tools\.spec\.mjs --grep @competition --workers=1 --retries=0 --reporter=line/);
  assert.match(job, /if: always\(\)\s+run: supabase stop --workdir "\$E2E_WORKDIR" --no-backup/);
  assert.match(job, /if: always\(\)\s+run: bash scripts\/e2e\/verify-competition-cleanup\.sh/);
  assert.doesNotMatch(job, /secrets\.|environment:\s*production|upload-artifact|supabase\.co|scripts\/e2e\/seed\.mjs/);
  const spec = await read('e2e/competition-tools.spec.mjs');
  assert.match(spec, /if \(competition.rulesLane\) return play2027Rules\(competition, portals\);/);
});

test('canonical acceptance creates a distinct unrouted same-year control and retires only exact owned roots', async () => {
  const fixture = await read('scripts/e2e/competition-fixture.mjs');
  assert.ok(fixture.includes("slug: rulesLane ? 'hereford-cup-2027'"));
  assert.match(fixture,/control: rulesLane \? \{ id: randomUUID\(\), slug: `competition-control-\$\{tag\}` \} : null/);
  assert.match(fixture,/id: owned.control.id, slug: owned.control.slug, edition_year: 2027, status: 'setup'/);
  assert.match(fixture,/id: eq\(id\), slug: eq\(slug\), created_by: owner/);
  assert.match(fixture,/await retire\(control.id, control.slug, control.inserted\)/);
});

const secret = () => randomBytes(24).toString('hex');
const env = () => ({ E2E_SUPABASE_URL: 'http://127.0.0.1:54321', E2E_SERVICE_ROLE_KEY: secret(),
  E2E_SUPABASE_PUBLISHABLE_KEY: secret(), E2E_USER_PASSWORD: secret(), E2E_COMPETITION_JOURNEY: 'rules2027' });

test('canonical journey refuses the shared lane and an already seeded standalone database before any fixture write', async () => {
  const unused = () => assert.fail('must not provision anything');
  await assert.rejects(withCompetitionFixture(unused, env(), unused), /requires a standalone stack/);
  for (const occupied of ['tournaments', 'profiles']) {
    let writes = 0;
    await assert.rejects(withCompetitionFixture(unused, { ...env(), E2E_COMPETITION_ARCHIVE_LANE: '1' }, async (url, opts) => {
      if (opts.method !== 'GET') ++writes;
      const existing = url.pathname.endsWith(`/${occupied}`) && !url.searchParams.has('status');
      return Response.json(existing ? [{ id: 'existing row' }] : []);
    }), /fresh standalone stack/);
    assert.equal(writes, 0);
  }
});
