import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import { skillsField, skillsPhone } from './fixtures/skills-member-phone.mjs';

let chrome;
before(async () => { chrome=await chromium.launch({channel:'chrome',args:['--disable-background-networking']}); });
after(async () => { await chrome?.close(); });
const nav = (p,name) => p.locator('#memberNav').getByRole('button',{name,exact:true}).click();
const skills = p => p.locator('[data-competition-slot="skills"]');
const disclosure = p => p.locator('#cupView [data-competition-member="skills"] > summary');
const podium = p => skills(p).locator('[data-skills=official] li');
const score = p => p.locator('#cupStandingsScore:visible strong');
const refresh = p => skills(p).getByRole('button',{name:'Refresh results',exact:true});
const form = p => skills(p).locator('form[data-skills=outcome]');
const sameDocument = async phone => assert.ok(await phone.page.evaluate(d=>d===document,phone.document),'original member document');
const points = ledger => [String(ledger.totals.blue),String(ledger.totals.white)];
const awarded = ledger => ledger.awards.map(a=>`1st · ${a.display_name} · ${a.side==='silver'?'White':'Blue'} · ${a.half_points/2} Cup points`);
async function openMember(t,f) {
  const phone=await skillsPhone(t,chrome,f,f.white); await nav(phone.page,'Cup'); await disclosure(phone.page).click();
  await expect(skills(phone.page).getByRole('heading',{name:'Skills results',exact:true})).toBeVisible(); return phone;
}
const openOrganizer = async (t,f) => (await skillsPhone(t,chrome,f,f.bluePartner,`admin.html?tool=skills&edition=${f.cup}`)).page;
async function save(p,golfer,value) {
  await skills(p).locator('[name=contest_kind]').selectOption('cradle');
  await form(p).locator('[name=place_1]').selectOption(golfer); await form(p).locator('[name=points_1]').fill(String(value));
  await form(p).getByRole('button',{name:'Save result',exact:true}).click(); await expect(skills(p).getByRole('status')).toHaveText('Result saved.');
}
async function reopen(p) {
  const correction=skills(p).locator('form[data-skills=reopen]'); await correction.locator('..').locator(':scope > summary').click();
  await correction.locator('[name=change_reason]').fill('Check the first place'); await correction.getByRole('button',{name:'Reopen for correction',exact:true}).click();
  await expect(form(p)).toBeVisible();
}

test('the original member phone follows a Save and Reopen in a separate organizer session',async t=>{
  const f=await skillsField(t), organizer=await openOrganizer(t,f), phone=await openMember(t,f), p=phone.page;
  await expect(skills(p)).toContainText('No skills results have been recorded'); await expect(score(p)).toHaveText(['0','0']);
  const baselineCalls=phone.calls.length;
  await save(organizer,f.white,2.5);
  const saved=await f.ledger(), [{id}]=saved.events, [{source_id:source}]=saved.awards;
  assert.deepEqual(saved,{events:[{id,kind:'cradle',state:'confirmed',revision:2}],totals:{blue:0,white:2.5,event_count:1,pending_count:0},
    awards:[{event_id:id,source_id:source,player_id:f.white,place:1,display_name:'Avery Pine',side:'silver',half_points:5,blue:0,white:2.5}]});
  await refresh(p).click(); await expect(podium(p)).toHaveText(awarded(saved));
  await t.test('explicit Refresh also reads the current Cup total',async()=>{
    await sameDocument(phone); await expect(score(p)).toHaveText(points(saved),{timeout:2500});
  });
  // Positive control, never a substitute for the original phone.
  const fresh=await openMember(t,f); await expect(score(fresh.page)).toHaveText(points(saved)); await expect(podium(fresh.page)).toHaveText(awarded(saved));
  await nav(p,'Home'); await expect(p.locator('#cupScorePreview:visible strong')).toHaveText(points(saved));
  await reopen(organizer);
  const withdrawn=await f.ledger(); assert.deepEqual(withdrawn,{events:[{id,kind:'cradle',state:'running',revision:3}],
    totals:{blue:0,white:0,event_count:1,pending_count:1},awards:[]});
  await nav(p,'Cup'); await expect(score(p)).toHaveText(points(withdrawn));
  await t.test('return to Cup also withdraws the mounted winner',async()=>{
    await sameDocument(phone); await expect(podium(p)).toHaveText([],{timeout:2500}); await expect(skills(p)).toContainText('No result recorded yet.');
  });
  // Stay on Cup, fold the mounted disclosure and let the organizer correct the winner.
  await disclosure(p).click(); await save(organizer,f.blue,1.5); const corrected=await f.ledger();
  assert.deepEqual(corrected,{events:[{id,kind:'cradle',state:'confirmed',revision:4}],totals:{blue:1.5,white:0,event_count:1,pending_count:0},
    awards:[{event_id:id,source_id:source,player_id:f.blue,place:1,display_name:'Cameron Birch',side:'cardinal',half_points:3,blue:1.5,white:0}]});
  await disclosure(p).click();
  await t.test('reopening Skills refreshes both the mounted result and standings',async()=>{
    await sameDocument(phone); await expect(podium(p)).toHaveText(awarded(corrected),{timeout:2500}); await expect(score(p)).toHaveText(points(corrected));
  });
  assert.deepEqual(await f.ledger(),corrected); assert.deepEqual(phone.writes,[]);
  const visits=phone.calls.slice(baselineCalls);
  assert.ok(visits.every(c=>c.name.startsWith('get_') && c.actor===f.white && c.args.target_tournament_id===f.cup),'navigation reads only this member and edition');
  assert.equal(phone.bootstraps,1);
});

test('a Reopen between the two independent member reads cannot pair an old award with a new total',async t=>{
  const f=await skillsField(t), organizer=await openOrganizer(t,f); await save(organizer,f.white,2.5);
  const phone=await openMember(t,f), p=phone.page, release=Promise.withResolvers();
  await expect(score(p)).toHaveText(['0','2.5']); await expect(podium(p)).toHaveText(awarded(await f.ledger()));
  // Hold the first real SQL snapshot and admit the other read only after the
  // organizer commits. This works whichever RPC the UI sends first.
  let first,old;
  phone.beforeRead=async name=>{
    if (!['get_skills_contests','get_competition_totals'].includes(name)) return;
    if (first) await release.promise; else first=name;
  };
  phone.reply=async (name,data)=>{ if (name===first && !old) { old=data; await release.promise; } };
  try {
    await refresh(p).click(); await expect.poll(()=>Boolean(old)).toBe(true);
    assert.ok(first==='get_competition_totals' ? old.white===2.5 : old.contests[0].state==='confirmed');
    await reopen(organizer);
  } finally { release.resolve(); }
  const current=await f.ledger(); assert.deepEqual(current.totals,{blue:0,white:0,event_count:1,pending_count:1}); assert.deepEqual(current.awards,[]);
  await expect(skills(p)).toContainText('No result recorded yet.'); await expect(score(p)).toHaveText(points(current),{timeout:2500});
  await expect(podium(p)).toHaveText([]); await sameDocument(phone); assert.equal(phone.bootstraps,1); assert.deepEqual(phone.writes,[]);
});

function holdNextSheet(phone) {
  const release=Promise.withResolvers(); let snapshot;
  phone.reply=async (name,data)=>{
    if (name==='get_skills_contests' && !snapshot) { snapshot=data; await release.promise; }
  };
  return { release:release.resolve, async captured() { await expect.poll(()=>Boolean(snapshot)).toBe(true); return snapshot; } };
}

test('a later Refresh supersedes a delayed sheet; a changed account cannot consume or reissue the old read',async t=>{
  const f=await skillsField(t), organizer=await openOrganizer(t,f); await save(organizer,f.white,2.5);
  const phone=await openMember(t,f), p=phone.page, old=holdNextSheet(phone);
  try {
    await refresh(p).click(); assert.equal((await old.captured()).contests[0].state,'confirmed');
    await reopen(organizer); await refresh(p).click({timeout:2000});
    await expect(skills(p)).toContainText('No result recorded yet.'); await expect(score(p)).toHaveText(['0','0']);
  } finally { old.release(); }
  await p.waitForFunction(()=>window.pendingCupCalls===0); await expect(podium(p)).toHaveCount(0); await expect(score(p)).toHaveText(['0','0']);

  await save(organizer,f.blue,1.5);
  const changed=holdNextSheet(phone);
  try {
    await refresh(p).click(); assert.equal((await changed.captured()).contests[0].podium[0].player_id,f.blue);
    phone.actor=f.bluePartner; // The SDK now has a different session from the document.
  } finally { changed.release(); }
  await expect(skills(p).getByRole('status')).toContainText('unavailable'); await expect(podium(p)).toHaveCount(0); await expect(score(p)).toHaveText(['—','—']);
  await refresh(p).click(); await expect(skills(p).getByRole('status')).toContainText('unavailable');
  assert.ok(phone.calls.every(c=>c.actor===f.white),'no extra reads or writes under the replacement session');
  phone.actor=f.white; await refresh(p).click(); const current=await f.ledger();
  await expect(podium(p)).toHaveText(awarded(current)); await expect(score(p)).toHaveText(points(current));

  // Headless Chrome keeps its tabs visible. Deliver the browser visibility
  // transition explicitly, without navigating or replacing the member document.
  await p.evaluate(()=>{ Object.defineProperty(document,'hidden',{configurable:true,value:true}); document.dispatchEvent(new Event('visibilitychange')); });
  const before=phone.calls.length; await reopen(organizer); assert.equal(phone.calls.length,before);
  await p.evaluate(()=>{ delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
  await expect(skills(p)).toContainText('No result recorded yet.'); await expect(score(p)).toHaveText(['0','0']);
  await sameDocument(phone); assert.deepEqual(phone.writes,[]); assert.equal(phone.bootstraps,1);
});

test('a failed or foreign read is not zero; verified match points and an unsaved Play selection survive',async t=>{
  const f=await skillsField(t);
  const plan=async name=>(await f.as(f.admin,'select public.save_match_plan_with_entry_modes($1,$2) id',[
    JSON.stringify({name,tournament_id:f.cup,course_id:f.tee.course_id,session:'Morning',starts_at:'2027-03-20T14:00Z'}),
    JSON.stringify([{segment_number:1,start_hole:1,end_hole:9,format:'singles',scoring_mode:'net',handicap_allowance:100,
      entry_mode:'hole_outcomes',point_value:1,players:f.players.slice(0,2)}]),
  ]))[0].id;
  const final=await plan('Settled singles'), draftMatch=await plan('Next singles');
  const [{id:nine}]=await f.as(f.blue,'select id from public.match_segments where match_id=$1',[final]);
  for(let hole=1;hole<=5;hole++) await f.saveOutcome(f.blue,nine,hole,'cardinal');
  // Inspect the private archive projection only from the disposable fixture, never from either browser.
  const native=async()=>(await f.db.query(`select l.source_match_id,l.source_segment_id,l.cardinal_points::float8 blue,l.silver_points::float8 white
    from public.competition_archive_lines l join public.match_result_audit a on a.segment_id=l.source_segment_id and a.action='finalized'
    where l.tournament_id=$1`,[f.cup])).rows;
  const nativeAward=[{source_match_id:final,source_segment_id:nine,blue:1,white:0}]; assert.deepEqual(await native(),nativeAward);
  // Same year, different slug/ID: this golfer's legacy Play remains reachable.
  await f.as(f.admin,'update public.tournaments set edition_year=2027 where id=$1',[f.tournament]);
  await f.as(f.admin,"select public.start_skills_contest($1,'long_drive')",[f.tournament]);
  const [{sheet:otherEdition}]=await f.as(f.white,'select public.get_skills_contests($1) sheet',[f.tournament]);
  const organizer=await openOrganizer(t,f), phone=await openMember(t,f), p=phone.page;
  await nav(p,'Play'); const card=p.locator(`[data-cup-match-id="${draftMatch}"]`); await card.click();
  const draft=p.locator('#holeOutcomeRows .outcome-hole-row').first().getByLabel('Hole result'); await draft.selectOption('halved');
  await nav(p,'Cup'); await expect(score(p)).toHaveText(['1','0']); await save(organizer,f.white,2.5);
  const saved=await f.ledger(), matchRow=p.locator('#cupMatchList article').filter({hasText:'Settled singles'});
  const offline={error:{message:'Connection lost'}};
  phone.reply=name=>name==='get_competition_totals' ? offline : undefined;
  await refresh(p).click(); await expect(podium(p)).toHaveText(awarded(saved)); await expect(p.locator('#cupStandingsStatus')).toContainText('unavailable');
  await expect(score(p)).toHaveText(['—','—']); await expect(matchRow).toContainText('Blue wins 5 & 4');
  for(const unavailable of [offline,{data:otherEdition}]) {
    phone.reply=name=>name==='get_skills_contests' ? unavailable : undefined;
    await refresh(p).click(); await expect(skills(p).getByRole('status')).toContainText('unavailable'); await expect(podium(p)).toHaveCount(0);
    await expect(skills(p)).not.toContainText('No result recorded'); await expect(score(p)).toHaveText(['1','2.5']); await expect(matchRow).toContainText('FINAL');
  }
  phone.reply=null; await refresh(p).click(); await expect(podium(p)).toHaveText(awarded(saved)); await expect(score(p)).toHaveText(['1','2.5']);
  await nav(p,'Play'); await card.click(); await expect(draft).toHaveValue('halved');
  assert.deepEqual(await f.as(f.white,'select o.id from public.match_hole_outcomes o join public.match_segments s on s.id=o.segment_id where s.match_id=$1',[draftMatch]),[]);
  assert.deepEqual(await native(),nativeAward); assert.deepEqual(await f.ledger(),saved);
  await sameDocument(phone); assert.equal(phone.bootstraps,1); assert.deepEqual(phone.writes,[]);
  const legacy=await skillsPhone(t,chrome,f,f.whitePartner); await nav(legacy.page,'Cup'); await disclosure(legacy.page).click();
  await expect(skills(legacy.page)).toContainText('Saturday skills contests'); await expect(skills(legacy.page)).not.toContainText('Avery Pine');
  await expect(score(legacy.page)).toHaveCount(0); await nav(legacy.page,'Play'); await expect(legacy.page.locator('#courseSelect')).toBeVisible();
});
