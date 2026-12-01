import { expect } from '@playwright/test';
import { isDeepStrictEqual as same } from 'node:util';
import { assertDisposableSupabaseUrl } from '../../scripts/e2e/safety.mjs';
import { playHeldStandings } from './cup-multimatch-journey.mjs';

// One row per hole: Blue reporter, White reporter, Blue partner, White partner.
// Rating = par, slope 113, SI = hole number. At 90% their playing handicaps are
// 0/0/8/4. Gross alone pays White; the actual Best Ball result pays Blue 1 Up.
export const frontNineGross = [
  [4,5,6,6], [5,4,7,6], [5,4,5,6], [4,4,4,6], [5,4,5,6],
  [4,4,4,6], [4,4,6,5], [5,6,7,4], [4,4,4,5],
];

// Only fixed labels reach the hosted reporter; never include selectors, users, payloads or DOMs.
function fact(ok, label) { if (!ok) throw new Error(`Cup Play acceptance: ${label}.`); }
async function wait(label, predicate, timeout=15_000) {
  try { await expect.poll(predicate, { message: label, timeout }).toBe(true); }
  catch { fact(false, label); }
}
const button = (root, name) => root.getByRole('button', { name, exact: true });
const side = i => i % 2 ? 'silver' : 'cardinal';
const ids = players => players.map(p => p.id);
const byOwner = rows => [...rows].sort((a,b) => a.user_id.localeCompare(b.user_id));
const rowValue = ({ id, user_id, hole_number, gross_score }) => ({ id, user_id, hole_number, gross_score });
const apiOrigin = () => assertDisposableSupabaseUrl(process.env.E2E_SUPABASE_URL);

async function actionReply(page, rpc, action) {
  const origin = apiOrigin();
  const [reply] = await Promise.all([page.waitForResponse(r => {
    const u = new URL(r.url());
    return u.origin === origin && u.pathname === `/rest/v1/rpc/${rpc}` && r.request().method() === 'POST';
  }, { timeout: 15_000 }), action()]);
  return reply;
}

export function verifyNativeLedger(f, match, { rounds, scores }, sideHoles) {
  const four = f.players.slice(0,4), owners = four.filter((_, i) => sideHoles[i % 2] > 0);
  fact(rounds.length === owners.length && new Set(rounds.map(r => r.id)).size === rounds.length &&
    owners.every(p => rounds.some(r => r.id && r.user_id === p.id && r.match_id === match && r.course_id === f.course.id &&
      r.tee_id === f.tee.id && r.course_handicap === p.handicap)), 'one correctly handicapped official round per scoring owner, no personal or other-group rounds');
  fact(scores.length === 2 * (sideHoles[0] + sideHoles[1]) && new Set(scores.map(s => s.id)).size === scores.length,
    'only the expected number of native gross scores exists');
  for (const [i,p] of four.entries()) {
    const round = rounds.find(r => r.user_id === p.id);
    const own = scores.filter(s => s.user_id === p.id).sort((a,b) => a.hole_number - b.hole_number);
    fact(own.length === sideHoles[i % 2] && own.every((s,j) => s.id && s.round_id === round.id && s.hole_number === j+1 &&
      s.gross_score === frontNineGross[j][i] && s.submitted_by === four[i % 2].id), 'each golfer owns the exact gross, hole and round; only their actual side reporter submitted it');
  }
}

async function noPlayerSetup(view) {
  const controls = '#cupCourseSelect:visible,#cupAssignmentSelect:visible,#courseSelect:visible,#teeSelect:visible,#matchSelect:visible,#holeRangeSelect:visible,#handicapIndex:visible,#saveRound:visible,[data-pair-select="match"]:visible,[data-competition-member="pairs"]:visible';
  const personal = /personal round|personal scorecard|standalone|independent round/i;
  fact(!await view.locator(controls).count() && !await view.getByRole('combobox', { name: /course|tee|format|handicap/i }).count() &&
    !await view.getByRole('button', { name: personal }).count() && !await view.getByRole('link', { name: personal }).count(),
    'tournament Play exposes no course, tee, handicap, format, personal or unrelated scoring controls');
}

async function planFrontNine(page, f, { format, name, lineup, time }) {
  await page.goto(`/admin.html?tool=matches&edition=${f.tournament.id}`);
  const form = page.locator('#matchPlanForm');
  await wait('organizer opened the canonical match planner', async () => await form.isVisible() && await form.locator('#matchTournament').inputValue() === f.tournament.id);
  const existing = (await f.read.matches()).length;
  await form.locator('#matchPlanExisting').selectOption('');
  await form.locator('[name=matchName]').fill(name);
  await form.locator('[name=session]').fill('Saturday morning');
  await form.locator('[name=startsAt]').fill(`2027-03-20T${time}`);
  const segments = form.locator('#segmentRows .segment-card');
  fact(await segments.count() === 2 && await segments.last().locator('[name=startHole]').inputValue() === '10', 'canonical planner offers two nines');
  await segments.last().locator('.remove-segment').click();
  const front = segments.first();
  await front.locator('[name=format]').selectOption(format);
  await front.locator('[name=entryMode]').selectOption('individual_scores');
  for (const [i,p] of lineup.entries()) await front.locator('[data-player-select]').nth(i).selectOption(p.id);
  await form.locator('#matchCourse').selectOption(f.course.id);
  const tee = form.getByRole('combobox', { name: 'Match tee', exact:true });
  await wait('two rated non-Blue tees require an explicit organizer choice', async () =>
    await tee.isEnabled() && await tee.locator('option:not([value=""]):enabled').count() === 2 && await tee.inputValue() === '');
  await tee.selectOption(f.tee.id);
  fact(await segments.count() === 1 && same(await Promise.all(['startHole','endHole','scoringMode','handicapAllowance','pointValue'].map(n =>
    front.locator(`[name=${n}]`).inputValue())), ['1','9','net',format === 'fourball' ? '90' : '100','1']) && (await f.read.matches()).length === existing,
    'the unsaved organizer form configures a net, one-point front nine without creating a match');
  const reply = await actionReply(page, 'save_cup_side_match_plan', () => button(form, 'Save match plan').click());
  fact(reply.ok() && reply.request().postDataJSON().p_tee_id === f.tee.id, 'organizer saved the selected rated tee with the match, not a legacy unbound plan');
  const match = await reply.json();
  await wait('organizer reloaded the saved match plan', async () => await form.locator('#matchPlanExisting').inputValue() === match &&
    (await form.locator('#matchPlanMessage').textContent()) === 'Match plan saved.');
  const matches = await f.read.matches(), row = matches.find(m => m.id === match);
  const native = await f.read.segments(match), s = native[0];
  fact(matches.length === existing + 1 && row?.name === name && row.status === 'scheduled' && row.tournament_id === f.tournament.id && row.course_id === f.course.id &&
    row.cup_tee_id === f.tee.id && native.length === 1 && s.start_hole === 1 && s.end_hole === 9 && s.format === format && s.entry_mode === 'individual_scores' &&
    s.status === 'scheduled' && s.scoring_mode === 'net' && s.handicap_allowance === (format === 'fourball' ? 90 : 100) && s.match_stroke_cap === 1 && s.point_value === 1,
    'the organizer form produced exactly one correctly bound native match and nine');
  fact(same(await f.read.lineup(s.id), lineup.map((p,i) => ({ user_id:p.id, team:side(i), side:side(i) }))), 'persisted exact native pairings and sides');
  return { match, segment:s.id, name };
}

async function officialPoints(page, f, group, finalized, outcome=null) {
  const reply = await actionReply(page, 'get_public_tournament_preview', () => page.goto('/index.html'));
  fact(reply.ok(), 'signed-out standings returned the official preview');
  const preview = await reply.json(), t = f.tournament, own = preview.matches.find(m => m.name === group.name);
  const white=Number(Boolean(outcome?.final));
  if(outcome){
    const back=preview.matches.find(m=>m.name===outcome.name);
    fact(back?.status===(outcome.final ? 'final' : 'scheduled') && back.segments?.length===1 && back.segments[0].startHole===10 && back.segments[0].endHole===18 &&
      back.segments[0].pointValue===1 && same(back.segments[0].result,outcome.final ? {differential:-5,holesPlayed:5} : null),'the public back nine reflects precisely its native award');
  }
  fact(same(preview.tournament, { name:t.name,editionYear:t.edition_year,startsOn:t.starts_on,endsOn:t.ends_on,status:t.status }) &&
    preview.matches.length === (outcome?3:2) && own?.segments.length === 1 && own.segments[0].pointValue === 1 &&
    same(own.segments[0].result, finalized ? { differential:1,holesPlayed:9 } : null) &&
    preview.totals.blue === Number(finalized) && preview.totals.white === white, 'official numeric standings pay each nine once, only after completion');
  await wait('signed-out scoreboard rendered the same Blue and White points', async () => same(
    await page.locator('#cardinalTotal:visible, #silverTotal:visible').allInnerTexts(), [String(Number(finalized)), String(white)]));
}

async function readFinalAsPartner(page, f, group, ledger) {
  // Final matches leave the open list. Use the supported read-only call in the partner's real portal session.
  const card = await page.evaluate(async ({ edition, match }) => {
    const loaded = performance.getEntriesByType('resource').map(e => new URL(e.name)).find(u => u.origin === location.origin && u.pathname === '/src/supabase.js');
    if (!loaded) return null;
    const client = await (await import(loaded.href)).getSupabase();
    const { data, error } = await client.rpc('get_cup_side_card', { p_tournament_id:edition, p_match_id:match });
    return error ? null : data;
  }, { edition:f.tournament.id, match:group.match });
  const blue = ids([f.players[0],f.players[2]]), expected = ledger.scores.filter(s => blue.includes(s.user_id)).map(rowValue);
  const s = card?.segments?.[0], rows = s?.scores?.filter(r => blue.includes(r.user_id));
  fact(card?.actor_id === f.players[2].id && card.match_id === group.match && card.tournament_id === f.tournament.id && card.tee_id === f.tee.id && card.match_status === 'final' &&
    card.segments.length === 1 && s.id === group.segment && s.side === 'cardinal' && s.differential === 1 && s.holes_played === 9 &&
    rows?.length === expected.length && expected.every(r => rows.some(h => same(rowValue(h), r))), 'previously absent partner can read all eighteen exact shared entries after points settled');
}

// Probe a real conflicting draft in another tab for Blue. Do not forgive any unrelated API error.
async function conflictingTab(f, blue, group, strokes, makeCard) {
  const page = await blue.page.context().newPage();
  page.setDefaultTimeout(15_000);
  let pageErrors = 0;
  const failures = [], origin = apiOrigin();
  page.on('pageerror', () => ++pageErrors);
  page.on('response', r => { if (new URL(r.url()).origin === origin && r.status() >= 400) failures.push(r); });
  try {
    const stale = makeCard(page,0);
    await stale.enterPlay(); await stale.open();
    const conflict = await stale.draft(1, strokes(0,1).map(s => ({ ...s, gross_score:s.gross_score+3 })));
    verifyNativeLedger(f, group.match, await f.read.ledger(), [0,0]); // Even a filled draft created nothing.
    await blue.post(1, strokes(0,1), false);
    await blue.post(2, strokes(0,2), false);
    const before = await f.read.ledger();
    verifyNativeLedger(f, group.match, before, [2,0]);
    let duplicate;
    if (await stale.save.isEnabled()) {
      duplicate = await stale.clickSave(conflict);
      if (duplicate.ok()) {
        const receipt = await duplicate.json(), original = before.scores.filter(s => s.hole_number === 1).map(rowValue);
        fact(receipt.actor_id === f.players[0].id && receipt.match_id === group.match && receipt.segment_id === group.segment && receipt.hole_number === 1 &&
          same(byOwner(receipt.scores.map(rowValue)),byOwner(original)), 'duplicate receipt identifies original immutable values, not the conflicting draft');
      } else fact(duplicate.status()===409 && (await duplicate.json()).code==='23505', 'stale side submission was refused specifically as an existing score');
    } else await stale.locked(1, strokes(0,1)); // A proactive same-user refresh may already have locked it.
    await blue.back(); await blue.open();
    await blue.locked(1, strokes(0,1)); await blue.locked(2, strokes(0,2));
    fact(same(await f.read.ledger(), before) && !pageErrors && failures.length <= 1 && failures.every(r => r === duplicate),
      'the conflicting tab changed neither hole, no new round or other failed API response');
  } finally { await page.close(); }
}

export function verifyFinalPair(expected,replies) {
  const won=replies.filter(r=>r.status===200), denied=replies.filter(r=>r.status>=400);
  fact(replies.length===2 && won.length===1 && denied.length===1, 'two identical concurrent saves returned exactly one new result');
  const r=won[0].data, d=denied[0];
  fact(r?.actor_id===expected.actor && r.match_id===expected.match && r.tournament_id===expected.edition && r.segment_id===expected.segment
    && r.tee_id===expected.tee && r.hole_number===expected.hole && r.side==='silver' && r.completion?.finalized===true && r.completion.already_final===false
    && r.scores?.length===2 && new Set(r.scores.map(h=>h.id)).size===2 && expected.scores.every(v=>r.scores.some(h=>h.id && h.user_id===v.user_id && h.gross_score===v.gross_score && h.hole_number===expected.hole)),
    'the one finalizing receipt identifies this side, both golfers and the last hole');
  fact(d.status===400 && d.data?.code==='P0001' && d.data.message==='This Cup scorecard is final or cancelled.' || d.status===409 && d.data?.code==='23505',
    'the other save lost to the closed card or the already-recorded hole');
}

export async function verifyScorerViews(page, documentAtSave, matchName, otherName, timeout=15_000, outcome=null) {
  const sameDocument=()=>page.evaluate(d=>d===document,documentAtSave).catch(()=>false);
  fact(await sameDocument(),'standings start in the same document the player used to score');
  const nav=page.getByRole('navigation',{name:'Member portal'});
  const points=['1',outcome?.final ? '1' : '0'];
  const scoreIsOfficial=async selector=>same(await page.locator(`${selector}:visible strong:visible`).allInnerTexts(),points);
  const status=(rows,title,badge,name,expected,verdict)=>page.locator(rows).evaluateAll((nodes,q)=>{
    const matches=nodes.filter(n=>n.querySelector(q.title)?.textContent.trim()===q.name);
    return matches.length===1 && matches[0].querySelector(q.badge)?.textContent.trim()===q.expected &&
      (!q.verdict || [...matches[0].querySelectorAll(q.verdict.selector)].some(n=>n.checkVisibility() && n.textContent.trim()===q.verdict.text));
  },{title,badge,name,expected,verdict});
  const home=(name,badge,verdict)=>status('#recentResults .home-result-item:visible','.result-details strong','.result-meta strong',name,badge,verdict);
  const backHome=outcome?.final ? {selector:'.result-details > span',text:'Holes 10–18: White wins 5 & 4'} : null;
  const backCup=outcome?.final ? {selector:'div > small',text:'White wins 5 & 4'} : null;
  await button(nav,'Home').click();
  await wait('the scoring phone shows the net Cup point and the completed match on Home',async()=>
    await scoreIsOfficial('#cupScorePreview') &&
    await home(matchName,'FINAL',{selector:'.result-details > span',text:'Holes 1–9: Blue wins 1 Up'}) &&
    (!outcome || await home(outcome.name,outcome.final ? 'FINAL' : 'UP NEXT',backHome)),timeout);
  await button(nav,'Cup').click();
  const cup=(name,expected,verdict)=>status('#cupMatchList .match-list-item:visible','div > strong',':scope > strong',name,expected,verdict);
  await wait('Cup shows the same net point, the final match, and the still-scheduled group',async()=>
    await scoreIsOfficial('#cupStandingsScore') && await cup(matchName,'FINAL',{selector:'div > small',text:'Blue wins 1 Up'}) &&
    await cup(otherName,'SCHEDULED') && (!outcome || await cup(outcome.name,outcome.final ? 'FINAL' : 'SCHEDULED',backCup)),timeout);
  fact(await sameDocument(),'neither standings check used a new page or reload');
}

// Let both real clicks reach the network boundary before forwarding either request,
// so the loser can't be explained by a disabled browser button. No intercepted reply.
async function finishFromTwoTabs(white,makeCard,strokes,matchName,otherName) {
  const pages=await Promise.all([white.page.context().newPage(),white.page.context().newPage()]);
  const origin=apiOrigin(), gate=Promise.withResolvers(), arrived=new Set(), failures=[], documents=new Map();
  let errors=0,timer;
  try {
    const cards=pages.map(page=>makeCard(page,1));
    for(const c of cards){
      c.page.on('pageerror',()=>++errors);
      c.page.on('response',r=>{if(new URL(r.url()).origin===origin && r.status()>=400)failures.push(r);});
      await c.enterPlay();await c.open();
      documents.set(c,await c.page.evaluateHandle(()=>document));
      await c.page.route(`${origin}/rest/v1/rpc/submit_cup_side_hole`,async route=>{
        if(route.request().method()!=='POST')return route.fallback();
        arrived.add(c.page);if(arrived.size===2)gate.resolve(true);
        return await gate.promise ? route.fallback() : route.abort();
      });
    }
    const drafts=await Promise.all(cards.map(c=>c.draft(9,strokes)));
    timer=setTimeout(()=>gate.resolve(false),10_000);
    const replies=await Promise.all(cards.map((c,i)=>c.clickSave(drafts[i])));
    const values=await Promise.all(replies.map(async r=>({status:r.status(),data:await r.json()})));
    verifyFinalPair({actor:white.actor,match:white.match,edition:white.edition,segment:drafts[0].p_segment_id,tee:white.tee,hole:9,scores:strokes},values);
    const winner=cards[values.findIndex(v=>v.status===200)];
    await wait('the final scorer reloaded the posted match',async()=>/match complete/i.test(await winner.card.locator('[data-cup-status]').textContent()));
    await verifyScorerViews(winner.page,documents.get(winner),matchName,otherName);
    fact(arrived.size===2 && !errors && failures.length===1 && failures[0]===replies.find(r=>!r.ok()), 'only the losing duplicate produced a failed response');
  } finally {clearTimeout(timer);gate.resolve(false);await Promise.all([...documents.values()].map(d=>d.dispose()));await Promise.all(pages.map(page=>page.close()));}
}

export async function playCupMatchups(f, p) {
  fact(f.archiveLane && f.matchupsLane && !f.rulesLane && f.tournament.slug === 'hereford-cup-2027' && f.tournament.edition_year === 2027 &&
    f.players.length === 6 && same(f.players.slice(0,4).map(x => x.handicap), [0,0,9,4]), 'this journey requires its own empty rated canonical fixture');
  fact(new Set([p.organizer.context(),p.blue.context(),p.white.context(),p.public.context()]).size === 4 && !p.partner && !p.member,
    'organizer, two scorers and anonymous observer have isolated sessions; no partners are present');
  for (const page of [p.organizer,p.blue,p.white,p.public]) page.setDefaultTimeout(15_000);
  let phase = 'empty Play';
  let blueDocument,whiteDocument;
  try {
    const initialArchive = await f.read.publishedVersions(), writers = ids(f.players.slice(0,2));
    fact(same(await f.read.signedInPlayers(), writers) && !(await f.read.matches()).length, 'only the two reporters have signed in; there are no seeded assignments');
    await button(p.blue.getByRole('navigation', { name:'Member portal' }), 'Play').click();
    const empty = p.blue.locator('#scoreView');
    await wait('unassigned player sees an explicit empty matchup list', async () => /(?:no\b[^.\n]*(?:matchup|assign)|(?:not|nothing)\b[^.\n]*assign)/i.test(await empty.innerText()));
    fact(!await empty.locator('[data-cup-match-id]:visible,[data-cup-side-card]:visible').count(), 'no assigned matchups means no selectable card');
    await noPlayerSetup(empty);
    verifyNativeLedger(f, null, await f.read.ledger(), [0,0]);
    phase = 'organizer plan';
    const group = await planFrontNine(p.organizer, f, { format:'fourball',name:'Saturday Best Ball',lineup:f.players.slice(0,4),time:'08:30' });
    const other = await planFrontNine(p.organizer, f, { format:'singles',name:'Separate Saturday group',lineup:f.players.slice(4),time:'08:42' });
    const unrelated = await f.read.segments(other.match);
    const makeCard = (page,i) => new CupMatchupCard(page, { edition:f.tournament.id,match:group.match,tee:f.tee.id,actor:f.players[i].id });
    const [blue,white] = [makeCard(p.blue,0),makeCard(p.white,1)];
    phase = 'explicit matchup selection';
    for (const card of [blue,white]) { await card.enterPlay(); await card.verifyOnlyChoice(f, group); await card.open(); }
    await blue.back(); await blue.verifyOnlyChoice(f, group); await blue.open();
    [blueDocument,whiteDocument]=await Promise.all([p.blue,p.white].map(page=>page.evaluateHandle(()=>document)));
    verifyNativeLedger(f, group.match, await f.read.ledger(), [0,0]);
    const strokes = (i,h) => [i,i+2].map(j => ({ user_id:f.players[j].id, gross_score:frontNineGross[h-1][j] }));
    phase = 'locked concurrent hole';
    await conflictingTab(f, blue, group, strokes, makeCard);
    phase = 'two player scorecards';
    for (let h=1; h<=9; h++) {
      if (h>2) await blue.post(h, strokes(0,h), false);
      if (h===9) {
        verifyNativeLedger(f, group.match, await f.read.ledger(), [9,8]);
        fact(!(await f.read.audits(group.match)).length && (await f.read.matches()).every(m => m.status !== 'final'), 'the incomplete last side has earned no result');
        await officialPoints(p.public, f, group, false);
      }
      if(h===9)await finishFromTwoTabs(white,makeCard,strokes(1,h),group.name,other.name);
      else await white.post(h, strokes(1,h), false);
    }
    phase = 'authoritative result';
    const ledger = await f.read.ledger(), audit = await f.read.audits(group.match), [final] = await f.read.segments(group.match);
    verifyNativeLedger(f, group.match, ledger, [9,9]);
    fact(audit.length === 1 && audit[0].segment_id === group.segment && audit[0].action === 'finalized' && audit[0].changed_by === f.players[1].id &&
      audit[0].new_differential === 1 && audit[0].new_holes_played === 9 && final.id === group.segment && final.status === 'final' &&
      final.differential === 1 && final.holes_played === 9 && final.point_value === 1 && (await f.read.matches()).find(m => m.id === group.match)?.status === 'final',
      'one automatic result, Blue 1 Up through nine, attributed to the last White save');
    await officialPoints(p.public, f, group, true);
    phase = 'other scorer returns to standings';
    await verifyScorerViews(p.blue,blueDocument,group.name,other.name);
    fact(same(await f.read.signedInPlayers(), writers), 'neither partner nor anyone in the other group signed in to settle this match');
    phase = 'read-only partner and archive';
    await readFinalAsPartner(await p.openPartnerForReadback(), f, group, ledger);
    const matches = await f.read.matches();
    fact(matches.length === 2 && matches.find(m => m.id === group.match)?.status === 'final' && matches.find(m => m.id === other.match)?.status === 'scheduled' &&
      same(await f.read.ledger(),ledger) && same(await f.read.audits(group.match),audit) && same(await f.read.segments(other.match),unrelated) && !(await f.read.audits(other.match)).length &&
      !(await f.read.archive()).edition && same(await f.read.publishedVersions(),initialArchive), 'readback changed no scores, points, unrelated group or published archive');
    await officialPoints(p.public, f, group, true);
    phase = 'retained multi-match standings';
    await playHeldStandings(f,p,group,other,[[p.blue,blueDocument],[p.white,whiteDocument]],{
      wait,actionReply,verifyScorerViews,noPlayerSetup,checkPublic:outcome=>officialPoints(p.public,f,group,true,outcome),
    });
    fact(same(await f.read.ledger(),ledger) && same(await f.read.audits(group.match),audit) && same(await f.read.segments(other.match),unrelated) &&
      !(await f.read.audits(other.match)).length && !(await f.read.archive()).edition && same(await f.read.publishedVersions(),initialArchive),
      'the second result created no individual strokes and did not change the first award, the unrelated nine, or any archive');
  } catch (error) {
    if (error?.message?.startsWith('Cup Play acceptance:')) throw error;
    throw new Error(`Cup Play acceptance: ${phase} did not verify.`);
  } finally {await Promise.all([blueDocument,whiteDocument].map(doc=>doc?.dispose()));}
}

// Every save is a real click. Observing the request and its response does not manufacture either.
export class CupMatchupCard {
  constructor(page, { edition, match, tee, actor }) {
    Object.assign(this, { page, edition, match, tee, actor });
    this.view = page.locator('#scoreView');
    this.list = this.view.locator('#cupMatchups');
    this.choice = this.list.locator(`[data-cup-match-id="${match}"]`);
    this.card = this.view.locator('[data-cup-side-card]:visible');
    this.hole = this.card.locator('[data-cup-hole]');
    this.save = button(this.card, 'Save hole');
  }
  field(owner) { return this.card.locator(`input[data-cup-player="${owner}"]`); }
  async enterPlay() {
    await this.page.goto('/portal.html'); // Recover persisted login and newly created assignments.
    await button(this.page.getByRole('navigation', { name: 'Member portal' }), 'Play').click();
  }
  async verifyOnlyChoice(f, group) {
    await wait('the assigned physical matchup is visible', () => this.choice.isVisible());
    fact(await this.list.getByRole('button').count() === 1 && !await this.card.count() && !await this.view.locator('[data-cup-back]:visible').count(),
      'one assignment still starts on the matchup list without opening a scorecard');
    const label = await this.choice.innerText();
    fact(label.includes(group.name) && label.includes(f.course.name) && label.includes(f.tee.name) && /8:30\s*AM\s*ET/i.test(label) && /(?:1\s*[-–—]\s*9|front\s*(?:nine|9))/i.test(label) &&
      f.players.slice(0,4).filter(p => p.id !== this.actor).every(p => label.includes(p.name)) && !f.players.slice(4).some(p => label.includes(p.name)),
      'the choice names this group, course and nine, not the other tee time');
    await noPlayerSetup(this.view);
  }
  async open() {
    const response = await actionReply(this.page, 'get_cup_side_card', () => this.choice.click());
    fact(response.ok() && same(response.request().postDataJSON(), { p_tournament_id:this.edition, p_match_id:this.match }), 'the matchup button opened only the selected native match');
    const snapshot = await response.json();
    fact(snapshot.actor_id === this.actor && snapshot.match_id === this.match && snapshot.tournament_id === this.edition && snapshot.tee_id === this.tee,
      'the authenticated card belongs to this actor, match, edition and shared tee');
    this.segments = snapshot.segments;
    await wait('selected card and Back to matchups are visible', async () => await this.hole.isVisible() && await this.view.locator('[data-cup-back]').isVisible());
    await noPlayerSetup(this.view);
  }
  async back() {
    await this.view.locator('[data-cup-back]').click();
    await wait('Back closes the card and restores the explicit matchup choice', async () => !await this.card.count() && await this.choice.isVisible());
  }
  async draft(hole, scores) {
    const assigned = this.segments.filter(s => s.start_hole <= hole && hole <= s.end_hole);
    fact(assigned.length === 1, 'one assigned segment covers this hole');
    await this.hole.selectOption(String(hole));
    const actualOwners = await this.card.locator('input[data-cup-player]:visible').evaluateAll(nodes => nodes.map(n => n.dataset.cupPlayer).sort());
    fact(same(actualOwners, scores.map(s => s.user_id).sort()), 'only this side’s golfers have gross input fields');
    for (const { user_id, gross_score } of scores) await this.field(user_id).fill(String(gross_score));
    await wait('complete player gross entry enables Save hole', () => this.save.isEnabled());
    return { p_tournament_id:this.edition, p_match_id:this.match, p_segment_id:assigned[0].id, p_tee_id:this.tee, p_hole:hole, p_scores:scores };
  }
  async clickSave(expected) {
    const reply = await actionReply(this.page, 'submit_cup_side_hole', () => this.save.click());
    const { p_scores, ...scope } = reply.request().postDataJSON();
    fact(Array.isArray(p_scores) && same({ ...scope,p_scores:byOwner(p_scores) }, { ...expected,p_scores:byOwner(expected.p_scores) }),
      'Save hole sent just the bound identifiers and each own-side golfer’s gross, never a handicap, side or result');
    return reply;
  }
  async saveDraft(expected, finalized) {
    const reply = await this.clickSave(expected);
    fact(reply.ok(), 'the side score submission was acknowledged');
    const r = await reply.json(), s = this.segments.find(s => s.id === expected.p_segment_id);
    fact(r.actor_id === this.actor && r.tournament_id === this.edition && r.match_id === this.match && r.tee_id === this.tee &&
      r.segment_id === s.id && r.side === s.side && r.hole_number === expected.p_hole && r.completion?.finalized === finalized &&
      r.completion.already_final === false && Array.isArray(r.scores) && r.scores.length === expected.p_scores.length &&
      expected.p_scores.every(v => r.scores.some(h => h.id && h.user_id === v.user_id && h.hole_number === expected.p_hole && h.gross_score === v.gross_score)),
      'side and row receipt match the intended entries; only the last required save finalizes');
    if (!finalized) await wait('the scorer finished processing the saved hole', () => this.hole.isEnabled());
  }
  async post(hole, scores, finalized) { await this.saveDraft(await this.draft(hole,scores), finalized); }
  async locked(hole, scores) {
    await this.hole.selectOption(String(hole));
    await wait('the stored gross values are visible and locked', async () => await this.save.isDisabled() &&
      (await Promise.all(scores.map(async s => await this.field(s.user_id).inputValue() === String(s.gross_score) && !await this.field(s.user_id).isEditable()))).every(Boolean));
  }
}
