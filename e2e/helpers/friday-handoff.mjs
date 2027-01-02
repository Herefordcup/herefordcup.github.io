import { expect } from '@playwright/test';
import { isDeepStrictEqual as same } from 'node:util';
import { openCaptainTools, revisitCup, submitCaptainPick, verifyObserverRosters } from './cup-rosters.mjs';
import { playAssignedBackNine, playAssignedTexas, saveFridayTexasHole, verifyPublishingTabHoles } from './friday-card-journey.mjs';
import { checkFridayEvidence, checkFridayReminders, readFridayEvidence } from './friday-readback.mjs';

// Boolean failures only: never attach a signed-in DOM, identity, or service response.
const fact = (ok, message) => expect(Boolean(ok), message).toBe(true);
const wait = (message, fn, timeout = 15_000) => expect.poll(fn, {message, timeout}).toBe(true);
const visible = (message, loc, timeout) => wait(message, () => loc.isVisible(), timeout);
const button = (root, name) => root.getByRole('button', {name, exact:true});
const slot = (page, key) => page.locator(`[data-competition-slot="${key}"]`);
const exactText = (message, loc, text, timeout) => wait(message, async () => await loc.isVisible() && (await loc.textContent()) === text, timeout);
const date = '2027-03-19';
const venues = {texas:'Pinehurst No. 3', pairs:'Pinehurst No. 4'};
const nextPoll = 45_000; // Home and the open draft poll every 30s while visible.

export async function startFridayDraft(box, players) {
  const [blue,white,...pool] = players;
  for (const [label, value] of [['Blue captain',blue.id],['White captain',white.id],['First pick','cardinal'],['Pick order','alternating']]) {
    await box.getByLabel(label,{exact:true}).selectOption(value);
  }
  await box.locator('summary').filter({hasText:'Participating pool'}).click();
  for (const p of pool) await box.locator(`input[type=checkbox][value="${p.id}"]`).check();
  fact(await box.locator('input[type=checkbox]:checked').count() === 2, 'two explicit participants besides the captains');
  await button(box,'Start draft').click();
  await exactText('organizer started the first turn',box.locator('.draft-turn'),"Pick 1: Blue's turn.");
}

export async function pickFridayPlayer(box, player, nextTurn) {
  await submitCaptainPick(box,player);
  await exactText('captain sees the resulting turn',box.locator('.draft-turn'),nextTurn);
}

function fridayGroups([b,w,bp,wp]) {
  const blue = [b.id,bp.id], white = [w.id,wp.id];
  // Values independently expected from the reviewed Eastern inputs; do not use the site's converter as the oracle.
  return [
    {kind:'texas', time:'08:00', clock:'8:00 AM ET', starts_at:`${date}T12:00:00Z`, blue, white:[]},
    {kind:'texas', time:'08:12', clock:'8:12 AM ET', starts_at:`${date}T12:12:00Z`, blue:[], white},
    {kind:'pairs', time:'13:40', clock:'1:40 PM ET', starts_at:`${date}T17:40:00Z`, blue, white},
  ];
}

async function selectCatalogId(control, label, what) {
  const option = control.locator('option').filter({hasText:label});
  await wait(`one catalog option: ${what}`, async () => await option.count() === 1);
  const id = await option.getAttribute('value');
  fact(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id), 'catalog selection carries a database ID');
  if (await control.inputValue()!==id) await control.selectOption(id);
  return id;
}

export async function verifyFridayDocument(doc, expected, players, savedGroups) {
  await visible('entire Friday document',doc);
  const names = new Map(players.map(p => [p.id,p.name]));
  fact(await doc.locator('[data-friday-row]').count() === expected.groups.length, 'both rounds contain exactly the reviewed groups');
  for (const g of expected.groups) {
    const row = doc.locator(`[data-friday-row="${g.kind}"]`).filter({has:doc.page().getByRole('heading',{name:g.clock,exact:true})});
    const rule = g.kind==='texas' ? 'At least 4 selected drives per player.' : 'Tied nine: split, ½ point per side.';
    fact(await row.count() === 1 && await row.isVisible(), 'one visible card at the reviewed Eastern time');
    const lines = [`${venues[g.kind]} · White tees`];
    for (const [side,ids] of [['Blue',g.blue],['White',g.white]]) if (ids.length) lines.push(`${side}: ${ids.map(id=>names.get(id)).join(' & ')}`);
    fact(same(await row.locator('p').allTextContents(), [...lines, rule]), 'venue, tee, both side lineups and rules agree on this card');
    const native = savedGroups?.find(s => s.kind===g.kind && Date.parse(s.starts_at)===Date.parse(g.starts_at));
    fact((!savedGroups || native?.card_id) && await row.getAttribute('data-friday-card') === (native?.card_id ?? null), 'preview has no card ID; published row has the official native ID');
  }
}

export async function reviewFridaySheet(box, players, official = false) {
  const groups = fridayGroups(players), ids = {};
  await visible('organizer can edit the completed draft field',box.locator('[data-friday-editor]'));
  const dateField=box.locator('[name=friday-date]');
  if(await dateField.inputValue()!==date) await dateField.fill(date);
  for (const kind of ['texas','pairs']) {
    await box.locator(`[data-friday-action="show-${kind}"]`).click();
    const round = box.locator(`[data-friday-round="${kind}"]`);
    const course = await selectCatalogId(round.locator('[name=course]'),kind==='texas' ? /^Pinehurst No\. 3(?: · suggested)?$/ : /^Pinehurst No\. 4(?: · suggested)?$/,venues[kind]);
    const teeControl=round.locator('[name=tee]');
    const whiteLabel=official ? /^White(?: tees?)?\b.*\bMen\b.*\d+(?:\.\d+)? \/ \d+\b/i : /^White · Men · \d+(?:\.\d+)? \/ \d+(?: · suggested)?$/;
    const tee = await selectCatalogId(teeControl,whiteLabel,'rated men’s White tee');
    if (official) {
      const available=await teeControl.locator('option:enabled').evaluateAll(nodes=>nodes.map(n=>n.value).filter(Boolean));
      fact(same(available,[tee]),'only the rated White tee is available for this Friday round');
    }
    ids[kind] = {course_id:course, tee_id:tee};
    await round.locator('[name=confirmed]').check();
    if (official) {
      // Fixed rules may be read-only fields or plain text. Review and the independent
      // native-card readback below must still show both rules, without us setting them.
      const field=round.locator(kind==='texas'?'[name=required_tee_shots]':'[name=tie_rule]');
      if (await field.count()) fact(await field.inputValue()===(kind==='texas'?'4':'split'),'the official Friday rule is already set');
    } else if (kind==='texas') await round.locator('[name=required_tee_shots]').fill('4');
    else await round.locator('[name=tie_rule]').selectOption('split');
    const inRound = groups.filter(g=>g.kind===kind);
    fact(await round.locator('[data-friday-group]').count()===inRound.length,'exact group count for the drafted field');
    for (const [i,g] of inRound.entries()) {
      const group = round.locator(`[data-friday-group="${kind}"][data-friday-index="${i+1}"]`);
      if (kind==='texas') await group.locator('[name=size]').selectOption('2');
      await group.locator('[name=time]').fill(g.time);
      for (const side of ['blue','white']) for (const [j,id] of g[side].entries()) {
        await group.locator(`[data-friday-slot="${side}-${j+1}"]`).selectOption(id);
      }
    }
  }
  await button(box,'Review entire tee sheet').click();
  const expected = {groups,ids};
  await verifyFridayDocument(box.locator('[data-friday-preview]'),expected,players);
  fact(await button(box,'Publish Friday tee sheet').isDisabled(), 'preview requires a separate explicit confirmation');
  return expected;
}

export async function publishReviewedFriday(box) {
  await box.getByLabel('I reviewed both Friday rounds',{exact:true}).check();
  await button(box,'Publish Friday tee sheet').click();
  await exactText('publication verified by the organizer’s independent saved-card read',box.locator('[data-friday-status]'),
    'Published Friday tee sheet verified against the saved scorecards.');
}

async function showHome(page) {
  await page.bringToFront();
  const home = page.locator('#homeView');
  if (!await home.isVisible()) await button(page.locator('#memberNav'),'Home').click();
  await visible('signed-in member Home',home);
}

async function homeAction(page, label) {
  await showHome(page);
  const cta = page.locator('#weekendNextAction');
  await exactText(`Home offers ${label}`,cta,label,nextPoll);
  return cta;
}

async function reachedAdmin(page, tool) {
  await wait(`visible organizer workspace: ${tool}`,async () => {
    const root = page.locator('#adminContent');
    return await root.isVisible() && await root.getAttribute('data-admin-route')===tool;
  });
}

async function attention(page) {
  await page.bringToFront();
  const root = page.locator('#adminContent');
  await visible('authorized organizer navigation',root);
  if (await root.getAttribute('data-admin-route')==='home') {
    await root.locator('#adminWorkspaceNav').getByRole('link',{name:'Needs attention',exact:true}).click();
  } else {
    await root.locator('#adminTool').selectOption('attention');
  }
  await reachedAdmin(page,'attention');
  return slot(page,'attention');
}

async function followAttention(page, edition, kind, tool, target) {
  const list = await attention(page);
  const href = `admin.html?${new URLSearchParams({tool,edition,...target})}`;
  const item = list.locator(`li[data-attention-kind="${kind}"] a[data-attention-link][href="${href}"]`);
  const destination = new URL(href,page.url()).href;
  await visible(`checklist has the exact ${kind} target`,item);
  await item.click();
  await wait(`arrived at that checklist record`,() => page.url()===destination);
  await reachedAdmin(page,tool);
}

export async function checkScorecardLinkKeepsDraft(page,edition,matchId,whileOpen) {
  await page.bringToFront();
  const tool=page.locator('#adminTool'), tournament=page.locator('#texasScrambleTournament');
  const saved=page.locator('#texasScrambleSavedSession'), name=page.locator('#texasScrambleForm [name=name]');
  await tool.selectOption('scramble');
  await reachedAdmin(page,'scramble');
  await tournament.selectOption(edition);
  await saved.selectOption('');
  const original=await name.inputValue(), draft='Unsubmitted Saturday lineup';
  await name.fill(draft); // Do not save or create a third Texas match.
  await followAttention(page,edition,'scorecard','scorecards',{match:matchId});
  const selected=page.locator('#resultMatch');
  await wait('checklist opened the played Texas scorecard',async()=>await selected.isVisible() && await selected.inputValue()===matchId);
  if (whileOpen) await whileOpen();
  await tool.selectOption('scramble');
  await reachedAdmin(page,'scramble');
  fact(await tournament.inputValue()===edition && await saved.inputValue()==='' && await name.inputValue()===draft,
    'following the scorecard checklist link must preserve the separate unsaved lineup');
  await name.fill(original);
}

async function confirmScratch(f,p) {
  const person = f.players[3];
  const original = await f.read.profiles();
  const unentered = original.filter(r=>r.handicap_needs_entry);
  fact(unentered.length===1 && unentered[0].id===person.id && unentered[0].handicap_index!=null && Number(unentered[0].handicap_index)===0,
    'only the White partner starts with an unentered signup zero');
  const page = p.organizer;
  await homeAction(page,'Set up draft');
  await page.locator('#adminLink').click();
  await reachedAdmin(page,'home');
  await followAttention(page,f.tournament.id,'handicap','roster',{member:person.id});
  const card = page.locator(`#activeMembers [data-member-id="${person.id}"]`);
  const index = card.getByRole('spinbutton',{name:'Handicap index'});
  await wait('the checklist focused the exact roster handicap',async () => await index.isVisible() && await index.evaluate(n=>n===document.activeElement));
  await index.fill('0');
  await button(card,'Save handicap').click();
  await wait('explicit zero was stored and cleared the unentered marker',async () => {
    const saved = (await f.read.profiles()).find(r=>r.id===person.id);
    return saved?.handicap_needs_entry===false && saved.handicap_index!=null && Number(saved.handicap_index)===0;
  });
  const checklist = await attention(page);
  await exactText('no outstanding item after confirming scratch',checklist.locator('[data-attention-status]'),'No unfinished checklist items for this tournament.');
  fact(await checklist.locator('[data-attention-link]').count()===0,'no stale handicap link remains');
  await page.getByRole('link',{name:'Player portal',exact:true}).click();
}

// Independent signed-in projections; neither operation mutates the competition.
async function readCompetition(page, edition, projection) {
  return page.evaluate(async ({edition,projection}) => {
    const name = {totals:'get_competition_totals',skills:'get_skills_contests'}[projection];
    const {getSupabase} = await import('/src/supabase.js?v=weekend-flow-1');
    const {data,error} = await (await getSupabase()).rpc(name,{target_tournament_id:edition});
    if (error || !data) throw new Error('Friday competition readback failed.');
    return data;
  },{edition,projection});
}

async function draftFromHome(f,p) {
  const edition = f.tournament.id, [blue,white,partner,other] = f.players;
  await (await homeAction(p.organizer,'Set up draft')).click();
  await reachedAdmin(p.organizer,'draft');
  fact(new URL(p.organizer.url()).searchParams.get('edition')===edition,'Home opened draft setup for this edition');
  const admin = slot(p.organizer,'draft');
  await startFridayDraft(admin,f.players);

  await (await homeAction(p.member,'View team rosters')).click();
  await verifyObserverRosters(p.member,f,{status:'open',cardinal:[blue],silver:[white]});
  await homeAction(p.white,'Follow the draft'); // White is a captain, but not on turn yet.
  await (await homeAction(p.blue,'Make your pick')).click();
  await pickFridayPlayer(slot(p.blue,'draft'),partner,"Pick 2: White's turn.");
  const first = await f.read.memberships();
  fact(first.find(m=>m.user_id===partner.id)?.team==='cardinal' && first.find(m=>m.user_id===other.id)?.team===null,
    'only the first pick was added to Blue');
  // Return/focus or the normal Home poll must change the CTA. Do not repair stale Home by refreshing it.
  await homeAction(p.blue,'Follow the draft');
  await (await homeAction(p.partner,'View team rosters')).click();
  await verifyObserverRosters(p.partner,f,{status:'open',cardinal:[blue,partner],silver:[white]});
  await (await homeAction(p.white,'Make your pick')).click();
  await submitCaptainPick(slot(p.white,'draft'),other);
  const complete={status:'complete',cardinal:[blue,partner],silver:[white,other]};
  await verifyObserverRosters(p.white,f,complete);
  // The first partner was assigned by a different phone. Revisit the still-open Cup;
  // the roster, not the captain’s pick history, must show the finished teams.
  await revisitCup(p.member);
  const [roster,board] = await Promise.all([f.read.memberships(),verifyObserverRosters(p.member,f,complete)]);
  const expected = [[blue,'cardinal',true,null],[white,'silver',true,null],[partner,'cardinal',false,1],[other,'silver',false,2]];
  fact(board.tournament_id===edition && board.status==='complete' && board.version===3 && board.entries.length===4 &&
    expected.every(([p,side,captain,pick])=>board.entries.some(e=>e.id===p.id && e.side===side && e.is_captain===captain && e.pick_no===pick)
      && roster.some(m=>m.tournament_id===edition && m.user_id===p.id && m.team===side && m.role==='player' && m.status==='active')),
    'both captain turns and all four playing memberships agree');
  for (const [page,team] of [[p.white,'White'],[p.member,'Blue']]) {
    await showHome(page);
    await exactText('post-pick Home reflects the persisted membership',page.locator('#homeTeam'),team,nextPoll);
  }
  await p.organizer.bringToFront();
  async function enterFriday(draft) {
    const link = draft.getByRole('link',{name:'Build Friday pairings',exact:true});
    await visible('finished draft offers the organizer the Friday editor',link,nextPoll);
    fact(await link.getAttribute('href')===`admin.html?tool=friday&edition=${edition}`,'finished draft links to its own edition');
    await link.click();
    await reachedAdmin(p.organizer,'friday');
  }
  await enterFriday(admin);
  // The same verified, noncaptain organizer keeps the finished handoff in Cup, too.
  // No editor changes or publication before the reviewed sheet below.
  await p.organizer.getByRole('link',{name:'Player portal',exact:true}).click();
  await enterFriday(await openCaptainTools(p.organizer));
}

async function noArchiveOrRounds(f) {
  const [archive,rounds] = await Promise.all([f.read.archive(),f.read.playerRounds()]);
  fact(archive.edition===null && archive.results.length===0 && rounds.length===0,
    'this edition has no result archive or personal rounds, including standalone rounds');
}

async function noAwardRows(page, edition, beforePlay, priorSkills=[]) {
  const skills = await page.evaluate(async ({edition,beforePlay}) => {
    const {getSupabase} = await import('/src/supabase.js?v=weekend-flow-1');
    const db = await getSupabase();
    // Zero points can be a real award. Check for rows, not just totals.
    const queries = [db.from('skills_cup_rows').select('source_id,blue_points,white_points').eq('tournament_id',edition).order('display_order'),
      db.from('pair_scramble_cup_rows').select('source_id').eq('tournament_id',edition).limit(1)];
    if (beforePlay) queries.push(db.from('texas_scramble_squads')
      .select('match_id,texas_scramble_sessions!inner(tournament_id)').eq('texas_scramble_sessions.tournament_id',edition)
      .or('points.not.is.null,finalized_at.not.is.null').limit(1));
    const [awards,...friday]=await Promise.all(queries);
    if(awards.error || !Array.isArray(awards.data) || !friday.every(r=>!r.error && Array.isArray(r.data) && r.data.length===0)) return null;
    return awards.data.map(r=>[r.source_id,r.blue_points,r.white_points]);
  },{edition,beforePlay});
  fact(same(skills,priorSkills.map(r=>[r.source_id,r.blue_points,r.white_points])), 'Friday planning added no award rows or changes to previously recorded skills');
}

async function noAwards(f,p,events,recorded) {
  const [totals,skills] = await Promise.all([readCompetition(p.member,f.tournament.id,'totals'),readCompetition(p.member,f.tournament.id,'skills'),
    noArchiveOrRounds(f),noAwardRows(p.organizer,f.tournament.id,true,recorded?.awards)]);
  const before=recorded?.totals ?? {blue:0,white:0,event_count:0};
  fact(totals.blue===before.blue && totals.white===before.white && totals.event_count===before.event_count+events && totals.pending_count===events &&
    skills.tournament_id===f.tournament.id && same(skills.contests,recorded?.sheet.contests ?? []),'planning awarded nothing and did not create or alter any skills result');
}

export async function publishFromEditor(f,p,recordedSkills) {
  const edition = f.tournament.id, page = p.organizer, box = slot(page,'friday');
  const requests = [];
  const observe = r => {
    if (r.method()==='POST' && new URL(r.url()).pathname==='/rest/v1/rpc/publish_friday_tee_sheet') requests.push(r.postDataJSON().request_id);
  };
  page.on('request',observe);
  try {
    const expected = await reviewFridaySheet(box,f.players,f.rulesLane);
    const before = await readFridayEvidence(page,edition);
    fact(before.readback.tournament_id===edition && before.readback.sheet===null && !before.matches.length && !before.squads.length && !before.pairs.length && !requests.length,
      'preview did not publish or create a native match');
    await noAwards(f,p,0,recordedSkills);
    fact((await f.read.matchNotices()).length===0,'preview did not queue a match notice');
    await publishReviewedFriday(box);
    // Squad-level RLS hides other sides from a player. Check all native ledgers as organizer,
    // and independently check the sheet as a golfer who did not publish it.
    const [official,member] = await Promise.all([readFridayEvidence(page,edition),readFridayEvidence(p.member,edition)]);
    const groups = checkFridayEvidence(official,edition,date,expected.groups), sheet = official.readback.sheet;
    checkFridayReminders(official.matches,await f.read.matchNotices(),f.rulesLane ? edition : null);
    fact(requests.length===1 && requests[0]===sheet.id && same(member.readback,official.readback) && sheet.draft_version===3,
      'one confirmation produced this exact sheet and golfers see the same saved edition');
    fact(groups.every(g=>g.course_id===expected.ids[g.kind].course_id && g.tee_id===expected.ids[g.kind].tee_id) &&
      same(sheet.texas,{...expected.ids.texas,required_tee_shots:4}) && same(sheet.pairs,{...expected.ids.pairs,tie_rule:'split'}),
      'the saved rounds use the selected database course and tee IDs, four drives and split ties');
    fact(official.squads.every(s=>s.status!=='final' && s.texas_scramble_hole_scores.length===0) && official.pairs.every(m=>
      m.tie_rule==='split' && m.started_at===null && m.holes.length===18 && m.holes.every(h=>!h.blue_score && !h.white_score) &&
      m.nines.every(n=>n.settled===false && n.played===0 && n.blue_points===null && n.white_points===null)),
      'published native cards have no submitted scores, settled nines or awards');
    await noAwards(f,p,1,recordedSkills);
    await verifyFridayDocument(box.locator(`[data-friday-published="${sheet.id}"]`),expected,f.players,groups);
    return groups;
  } finally { page.off('request',observe); }
}

async function openHomeCard(page, kind, clock, partner, underway=false) {
  const cta = await homeAction(page,'Open scorecard');
  const status = page.locator('#weekendNextDetail');
  await wait('Home identifies the native format, Eastern tee time, course and assigned partner',async () => {
    const detail = (await status.textContent()).replace(/\s+/gu,' ').split(' · ');
    return detail.includes(kind==='texas'?'Texas Scramble':'2v2 Scramble') && detail.some(part=>part.endsWith(clock)) &&
      detail.includes(venues[kind]) && detail.includes(`With ${partner.name}`) && detail.includes('In play')===underway;
  },nextPoll);
  await cta.click();
}

async function playFromHome(f,p,[blue,white,pair],publishingDocument) {
  const edition = f.tournament.id;
  // An old fixture date must still represent pre-tee-off on a later CI run. Leave
  // timers (especially Home polling) and live JWT lifetimes alone; never advance the clock.
  const beforeTeeOff = new Date(`${date}T11:00:00Z`);
  if (Date.now()>=beforeTeeOff.getTime()) {
    for (const page of [p.blue,p.white,p.member,p.partner]) await page.clock.setFixedTime(beforeTeeOff);
  }
  await openHomeCard(p.white,'texas','8:12 AM ET',f.players[3]);
  await playAssignedTexas(p.white,f,white,f.captains.white);
  await openHomeCard(p.partner,'texas','8:12 AM ET',f.captains.white,true);
  const first = p.partner.locator('#teamScorecardRows .team-hole-row').first();
  await wait('the partner opens the same locked drive without selecting a match or tee',async () =>
    await first.isVisible() && await p.partner.locator('#matchSelect').inputValue()===white.card_id &&
    await button(first,'Locked').count()===1 && await button(first,'Locked').isDisabled() && await first.locator('input').inputValue()==='4' && await first.locator('select').inputValue()===white.white[0]);
  await checkScorecardLinkKeepsDraft(p.organizer,edition,white.card_id,async()=>{
    const captain=f.captains.white, partner=f.players[3];
    const entries=[{hole:1,gross:4,actor:captain,driver:captain}];
    await verifyPublishingTabHoles(p.organizer,publishingDocument,p.partner,edition,white.card_id,entries);
    await attention(p.organizer);
    await p.partner.bringToFront();
    await saveFridayTexasHole(p.partner,white.card_id,2,5,partner.id);
    await followAttention(p.organizer,edition,'scorecard','scorecards',{match:white.card_id});
    entries.push({hole:2,gross:5,actor:partner,driver:partner});
    await verifyPublishingTabHoles(p.organizer,publishingDocument,p.partner,edition,white.card_id,entries);
  });

  await openHomeCard(p.member,'texas','8:00 AM ET',f.captains.blue);
  await wait('the Blue partner is on the same assigned morning card',async () => await p.member.locator('#teamScorecard').isVisible() && await p.member.locator('#matchSelect').inputValue()===blue.card_id);
  await openHomeCard(p.blue,'texas','8:00 AM ET',f.member);
  await playAssignedTexas(p.blue,f,blue,f.captains.blue,{finish:true});
  await openHomeCard(p.blue,'pairs','1:40 PM ET',f.member);
  await visible('desktop Home moved to the exact afternoon pair',slot(p.blue,'pairs').locator(`[data-pair-card="${pair.card_id}"]`));
  await openHomeCard(p.member,'pairs','1:40 PM ET',f.captains.blue);
  await playAssignedBackNine(p.member,f,pair,f.member);
  const target = `[data-pair-card="${pair.card_id}"]`, saved = slot(p.member,'pairs').locator(target);
  fact(await saved.locator('[data-pair-entry], [data-pair-action="edit-score"]').count()===0 && await p.member.locator('#adminLink').isHidden(),
    'a player cannot edit the saved team gross or enter an organizer correction');
  await followAttention(p.organizer,edition,'pair','pairs',{pair:pair.card_id,nine:'2'});
  const card = slot(p.organizer,'pairs').locator(target), back = button(card,'Back 9');
  await wait('organizer landed on the saved back nine, without changing the nine or card picker',async () =>
    await back.isVisible() && await back.getAttribute('aria-pressed')==='true' && await card.locator('[data-pair-hole="10"]').isVisible() &&
    await button(card,'Edit Blue hole 10').isVisible());
  fact(await card.locator('[data-pair-entry]').count()===0,'the checklist did not turn the organizer into a scoring player');
  const {pairs} = await readFridayEvidence(p.organizer,edition);
  const all = pairs.find(m=>m.id===pair.card_id)?.holes.flatMap(h=>[h.blue_score,h.white_score].filter(Boolean));
  fact(all?.length===1 && all[0].hole===10 && all[0].side==='cardinal' && all[0].gross===5 && all[0].submitted_by===f.member.id,
    'exactly one afternoon gross, on the back nine, by the assigned Blue partner');
}

async function openProvisionalCradle(f,p) {
  const edition = f.tournament.id, page = p.organizer;
  const before = await readCompetition(p.member,edition,'totals');
  await page.locator('#adminTool').selectOption('skills');
  await reachedAdmin(page,'skills');
  const skills = slot(page,'skills');
  await skills.locator('[name=contest_kind]').selectOption('cradle');
  await button(skills,'Start The Cradle').click();
  await exactText('the Cradle start was saved',skills.locator('[role=status]'),'Contest started.');
  await followAttention(page,edition,'skills','skills',{contest:'cradle'});
  await visible('checklist opened the actual provisional podium form',skills.locator('details[open] > form[data-skills="podium"]'));
  fact(await skills.locator('[name=contest_kind]').inputValue()==='cradle' && await skills.getByText('In progress. Recorded results are provisional; no Cup points are awarded.',{exact:true}).isVisible() &&
    await skills.locator('[data-skills="official"]').count()===0,'the active contest, not a confirmed podium or another event, is displayed');
  const [sheet,after] = await Promise.all([readCompetition(p.member,edition,'skills'),readCompetition(p.member,edition,'totals'),noArchiveOrRounds(f),noAwardRows(page,edition,false)]);
  const [contest] = sheet.contests;
  fact(sheet.tournament_id===edition && sheet.editable===false && sheet.contests.length===1 && contest.tournament_id===edition && contest.kind==='cradle' &&
    contest.state==='running' && contest.counts_for_cup===null && contest.podium.length===0 && after.blue===before.blue && after.white===before.white &&
    after.event_count===before.event_count+1 && after.pending_count===before.pending_count+1,'starting or reviewing the Cradle creates one pending event and no awards');
}

export async function playFridayHandoff(f,p) {
  fact(f.weekendLane && f.archiveLane,'Friday mutations require the guarded standalone weekend fixture');
  await showHome(p.member);
  await wait('ordinary player starts at Home before the draft',async () =>
    (await p.member.locator('#weekendNextDetail').textContent()).includes('The captain draft has not started.'));
  await confirmScratch(f,p);
  await draftFromHome(f,p);
  const publishingDocument=await p.organizer.evaluateHandle(()=>document);
  try {
    const groups = await publishFromEditor(f,p);
    await playFromHome(f,p,groups,publishingDocument);
  } finally { await publishingDocument.dispose(); }
  await openProvisionalCradle(f,p);
  console.log('Friday verified: two captain picks, one published sheet, two Texas cards and one 2v2 card. Both scoring formats opened from Home; the checklist reached the missing index, played Texas card, back nine and provisional Cradle podium. No personal rounds or result archive.');
}
