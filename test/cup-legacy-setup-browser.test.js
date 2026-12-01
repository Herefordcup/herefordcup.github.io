import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium, expect } from '@playwright/test';
import { legacyField } from './fixtures/cup-legacy-setup.mjs';

// Real pages and SDK callers. A loopback-only transport projects this disposable
// database into the nested response shapes and executes each write as its actor.
const origin='http://127.0.0.1';
const sdk=`export const createClient=()=>({auth:{getSession:()=>window.sessionForTest()},rpc:window.rpcForTest,
  from(table){const q={table,filters:{}};return {select(s){q.select=s;return this},eq(k,v){q.filters[k]=v;return this},
  in(){return this},contains(){return this},order(){return this},range(){return this},limit(){return this},insert(rows){q.insert=rows;return this},
  single(){return window.rowsForTest(q,true)},maybeSingle(){return window.rowsForTest(q,true)},then(a,b){return window.rowsForTest(q,false).then(a,b)}}}});`;
async function open(t,browser,f,user,path,writes,hooks={}) {
  const page=await browser.newPage({serviceWorkers:'block',viewport:{width:375,height:690}});
  t.after(()=>page.close()); await page.context().setOffline(true); page.setDefaultTimeout(4000);
  const errors=[];page.on('pageerror',e=>errors.push(e.message)); t.after(()=>assert.deepEqual(errors,[]));
  const as=(sql,args=[])=>f.as(user,sql,args);
  const tournaments=await as('select * from public.tournaments where id=$1',[f.cup]);
  const memberships=await as(`select m.*,to_jsonb(p) profiles,to_jsonb(t) tournaments from public.tournament_memberships m
    join public.profiles p on p.id=m.user_id join public.tournaments t on t.id=m.tournament_id where t.id=$1`,[f.cup]);
  const tees=await as(`select t.*,(select jsonb_agg(h order by h.hole_number) from public.holes h where h.tee_id=t.id) holes
    from public.tees t where course_id=$1`,[f.tee.course_id]);
  const [course]=await as('select * from public.courses where id=$1',[f.tee.course_id]);
  const rounds=()=>as(`select r.*, coalesce((select jsonb_agg(h order by h.hole_number) from public.scores h where h.round_id=r.id),'[]') scores
    from public.rounds r where r.match_id=$1`,[f.id]);
  const freshMatch=async()=>{
    const [m]=await as('select * from public.matches where id=$1 and tournament_id=$2',[f.id,f.cup]);
    const s=await as(`select s.*,(select jsonb_agg(to_jsonb(a)||jsonb_build_object('profiles',jsonb_build_object('display_name',p.display_name)) order by a.playing_order)
      from public.match_segment_players a join public.profiles p on p.id=a.user_id where a.segment_id=s.id) match_segment_players
      from public.match_segments s where s.match_id=$1 order by s.segment_number`,[m.id]);
    const roster=await as('select * from public.match_players where match_id=$1',[f.id]);
    return {...m,courses:{name:course.name},match_players:roster,match_segments:s.map(s=>({...s,match_hole_outcomes:[]})),texas_scramble_squads:null};
  };
  await page.exposeFunction('sessionForTest',async()=>({data:{session:{user:{id:await hooks.actor?.() ?? user}}}}));
  await page.exposeFunction('rpcForTest',async(name,args)=>{
    try {
      if (name==='request_tournament_membership') return {data:null}; // Already-approved disposable identity.
      if (['get_friday_tee_sheet','get_captain_draft','get_competition_totals','is_tournament_admin'].includes(name))
        return {data:(await as(`select public.${name}($1) as value`,[args.target_tournament_id]))[0].value};
      if (name==='complete_match_if_ready') return {data:await f.complete(user,args.target_match_id)};
      if (name==='set_tournament_member_handicap') {
        writes.push({name,user,args});
        return {data:await as('select * from public.set_tournament_member_handicap($1,$2,$3)',[args.target_tournament_id,args.target_user_id,args.target_handicap_index])};
      }
      if (name!=='finish_cup_legacy_round_setup') throw Error(`Unexpected RPC: ${name}`);
      writes.push({name,user,args});const data=await f.finish({actor:user,edition:args.p_tournament_id,match:args.p_match_id,tee:args.p_tee_id,expected:args.p_expected_setup});
      return {data};
    } catch(e) { return {error:{message:e.message,code:e.code}}; }
  });
  await page.exposeFunction('rowsForTest',async(q,one)=>{
    if(q.insert) {
      assert.equal(q.table,'scores'); writes.push({name:'scores',user,rows:q.insert});
      await as(`insert into public.scores(user_id,round_id,hole_number,gross_score) select user_id,round_id,hole_number,gross_score
        from jsonb_to_recordset($1) as h(user_id uuid,round_id uuid,hole_number int,gross_score int)`,[JSON.stringify(q.insert)]);
      return {data:null};
    }
    let rows=[];
    switch(q.table) {
      case 'profiles': rows=await as('select * from public.profiles where id=$1',[user]);break;
      case 'tournaments': rows=tournaments;break;
      case 'tournament_memberships':rows=memberships;break;
      case 'courses': rows=[{...course,tees:q.select.includes('holes(')?tees:tees.map(({holes,...tee})=>tee)}];break;
      case 'tees': rows=tees;break;
      case 'rounds': if(hooks.failRead?.(q))return {error:{message:'Offline readback'}};rows=await rounds();break;
      case 'matches':rows=[await freshMatch()];break;
      case 'match_segments':rows=(await freshMatch()).match_segments;break;
      case 'match_players': {
        assert.equal(q.filters.user_id,user);assert.equal(q.filters['matches.tournament_id'],f.cup);
        const m=await freshMatch(),roster=m.match_players.find(p=>p.user_id===user);if(!roster)break;
        const all=await rounds();m.match_handicaps=all;m.rounds=all.filter(r=>r.user_id===user);
        if(q.select.includes('matches!inner(*,courses(name),') && q.filters.match_id) assert.equal(q.filters['matches.rounds.user_id'],user);
        rows=[{...roster,matches:m}];break;
      }
    }
    rows=rows.filter(row=>Object.entries(q.filters).every(([k,v])=>k.includes('.') || row[k]===v));
    return {data:one?rows[0]??null:rows};
  });
  await page.route('**/*',async route=>{
    const u=new URL(route.request().url());if (u.origin!==origin || route.request().method()!=='GET') return route.abort();
    const js=body=>route.fulfill({contentType:'text/javascript',body});
    if(u.pathname==='/sdk.js')return js(sdk);
    if(u.pathname==='/src/config.js')return js("export const hasSupabaseConfig=()=>true,SUPABASE_URL=location.origin,SUPABASE_PUBLISHABLE_KEY='';");
    if(!/^\/(?:(?:admin|portal)\.html|[\w-]+\.css|src\/[\w-]+\.js|assets\/icon\.svg)$/.test(u.pathname))return route.abort();
    let body=await readFile(new URL('..'+u.pathname,import.meta.url),'utf8');
    if(u.pathname.endsWith('.html'))body=body.replace('</head>','<script type="importmap">{"imports":{"https://esm.sh/@supabase/supabase-js@2":"/sdk.js"}}</script></head>');
    return route.fulfill({body,contentType:{html:'text/html',css:'text/css',js:'text/javascript',svg:'image/svg+xml'}[u.pathname.split('.').at(-1)]});
  });
  await page.goto(origin+'/'+path);return page;
}
const play=page=>page.locator('#memberNav').getByRole('button',{name:'Play',exact:true}).click();
const noSetup=page=>expect(page.locator('#scoreView #courseSelect:visible,#scoreView #teeSelect:visible,#scoreView #matchSelect:visible,#scoreView #holeRangeSelect:visible')).toHaveCount(0);

test('the same ordinary golfer goes from “ask the organizer” to scoring the existing matchup without picking a tee',async t=>{
  const f=await legacyField(t);
  await f.rows('update public.holes set stroke_index=null where tee_id=$1',[f.alternate.id]);
  await f.rows('update public.holes set stroke_index=hole_number where tee_id=$1',[f.alternate.id]);
  await f.migrate(52,56);
  const browser=await chromium.launch({channel:'chrome',args:['--disable-background-networking']});t.after(()=>browser.close());
  const writes=[],player=await open(t,browser,f,f.white,'portal.html',writes),pick=player.locator(`[data-cup-match-id="${f.id}"]`);
  await play(player);await pick.click();await expect(player.locator('[data-cup-shell-status]')).toContainText('Ask the organizer');await noSetup(player);
  const admin=await open(t,browser,f,f.bluePartner,'admin.html?tool=matches',writes);
  await admin.selectOption('#matchTournament',f.cup);await admin.selectOption('#matchPlanExisting',f.id);
  await expect(admin.getByRole('button',{name:'Set up side scoring'})).toBeHidden();
  const finish=admin.getByRole('button',{name:'Finish tee setup',exact:true}),tee=admin.getByLabel('Tee for missing rounds');
  await expect(finish).toBeVisible();await expect(finish).toBeDisabled();await expect(tee).toHaveValue('');
  await expect(admin.locator('#legacyRoundSetup')).toContainText('First White');assert.deepEqual(writes,[]);
  assert.equal(await tee.locator('option').count(),3);await tee.selectOption(f.alternate.id);await expect(finish).toBeEnabled();await finish.click();
  await expect(admin.locator('#legacyRoundSetup')).toContainText(/ready/i);await expect(finish).toBeHidden();
  const [stored]=await f.as(f.white,'select id,course_handicap from public.rounds where match_id=$1 and user_id=$2',[f.id,f.white]);
  assert.equal(stored.course_handicap,7);assert.deepEqual(writes,[{name:'finish_cup_legacy_round_setup',user:f.bluePartner,
    args:{p_tournament_id:f.cup,p_match_id:f.id,p_tee_id:f.alternate.id,p_expected_setup:await f.expectedSetup(f.id,{[f.white]:6.5},f.alternate.id)}}]);
  await player.locator('[data-cup-back]').click();await pick.click();await noSetup(player);
  const hole=player.getByLabel('Hole 1 gross score',{exact:true});await hole.fill('6');await player.locator('#saveRound').click();
  await expect.poll(()=>hole.evaluate(el=>el.readOnly)).toBe(true);await expect(hole).toHaveValue('6');
  assert.deepEqual(writes[1],{name:'scores',user:f.white,rows:[{round_id:stored.id,user_id:f.white,hole_number:1,gross_score:6}]});assert.equal(writes.length,2);
  assert.deepEqual(await f.rows('select round_id,hole_number,gross_score,submitted_by from public.scores order by gross_score'),[
    {round_id:f.round,hole_number:1,gross_score:4,submitted_by:null},{round_id:stored.id,hole_number:1,gross_score:6,submitted_by:null}]);
  const first=await open(t,browser,f,f.blue,'portal.html',writes);await play(first);const original=first.locator(`[data-cup-match-id="${f.id}"]`);
  await expect(original).toContainText(f.tee.name);await original.click();await noSetup(first);
  const corrected=first.getByLabel('Hole 1 gross score',{exact:true});await expect(corrected).toHaveValue('4');assert.ok(await corrected.evaluate(el=>el.readOnly));
  await expect(first.locator('#courseHandicap')).toHaveText('1'); // Saved handicap, not today's 23.4 index.
});

test('returning from Players & teams unlocks the original missing-round action after a confirmed scratch index, without saving a round on return',async t=>{
  const f=await legacyField(t,{unconfirmed:1});await f.migrate(52,56);
  const browser=await chromium.launch({channel:'chrome',args:['--disable-background-networking']});t.after(()=>browser.close());
  const writes=[],page=await open(t,browser,f,f.bluePartner,`admin.html?tool=matches&edition=${f.cup}`,writes);
  const doc=await page.evaluateHandle(()=>document);const route=page.locator('#adminTool'), pick=page.locator('#matchPlanExisting');
  const host=page.locator('#legacyRoundSetup'), finish=host.getByRole('button',{name:'Finish tee setup',exact:true});
  await pick.selectOption(f.id);
  await expect.poll(async()=>await host.isVisible() && (await host.innerText()).includes('Confirm a handicap index'),{message:'Unconfirmed index blocks only this saved card'}).toBe(true);
  await expect(finish).toBeHidden();await route.selectOption('roster');
  const member=id=>page.locator(`#activeMembers [data-member-id="${id}"]`);
  const saveIndex=async(id,value)=>{
    const r=member(id), input=r.getByLabel('Handicap index');await input.fill(value);await r.getByRole('button',{name:'Save handicap',exact:true}).click();
    await expect.poll(async()=>input.getAttribute('data-dirty'),{message:'Roster has verified its saved index'}).toBe('false');
  };
  const savedRounds=()=>f.rows('select id,user_id,tee_id,course_handicap from public.rounds where match_id=$1 order by id',[f.id]);const initial=await savedRounds();
  await saveIndex(f.white,'0');assert.deepEqual(await f.rows('select handicap_needs_entry,handicap_index::int as h from public.profiles where id=$1',[f.white]),[{handicap_needs_entry:false,h:0}]);
  await route.selectOption('matches');assert.equal(await pick.inputValue(),f.id);
  await expect.poll(()=>finish.isVisible(),{message:'The retained match uses the newly confirmed handicap',timeout:2000}).toBe(true);
  const tee=host.locator('select');await expect(tee).toHaveValue('');await expect(finish).toBeDisabled();
  await tee.selectOption(f.tee.id);await route.selectOption('roster');await saveIndex(f.bluePartner,'4.3');await route.selectOption('matches');
  assert.equal(await tee.inputValue(),f.tee.id,'an unrelated player’s handicap must not discard the reviewed tee');
  assert.deepEqual(await savedRounds(),initial);assert.deepEqual(writes.map(r=>r.name),['set_tournament_member_handicap','set_tournament_member_handicap']);
  await finish.click();await expect.poll(async()=>/rounds are ready/.test(await host.innerText()),{message:'Organizer explicitly confirmed the missing round'}).toBe(true);
  assert.deepEqual((await savedRounds()).filter(r=>r.user_id===f.blue),initial);
  assert.equal((await savedRounds()).find(r=>r.user_id===f.white).course_handicap,0);
  assert.equal(await page.evaluate(d=>d===document,doc),true);await doc.dispose();
});

test('stale Admin selection or account cannot submit; database refusal is retryable but an uncertain readback is not',async t=>{
  const f=await legacyField(t);await f.migrate(52,56);
  const browser=await chromium.launch({channel:'chrome',args:['--disable-background-networking']});t.after(()=>browser.close());
  const writes=[],hooks={},admin=await open(t,browser,f,f.bluePartner,'admin.html?tool=matches',writes,hooks);
  const pick=admin.locator('#matchPlanExisting'),tee=admin.getByLabel('Tee for missing rounds'),finish=admin.getByRole('button',{name:'Finish tee setup',exact:true});
  hooks.failRead=q=>q.filters.match_id===f.id;
  await admin.selectOption('#matchTournament',f.cup);await pick.selectOption(f.id);
  const setupStatus=admin.locator('#legacyRoundSetup [role=status]');
  await expect.poll(async()=>await setupStatus.isVisible() && /verify.*saved rounds/i.test(await setupStatus.textContent()),{message:'Organizer sees a failed setup read rather than a missing action'}).toBe(true);
  await expect(finish).toBeHidden();assert.deepEqual(writes,[]);delete hooks.failRead;
  await pick.selectOption('');await pick.selectOption(f.id);await tee.selectOption(f.tee.id);
  const entered=Promise.withResolvers(),release=Promise.withResolvers();hooks.actor=async()=>{entered.resolve();await release.promise;return f.bluePartner;};
  await finish.click();await entered.promise;await pick.selectOption('');release.resolve();delete hooks.actor;
  await expect(finish).toBeHidden();await pick.selectOption(f.id);await tee.selectOption(f.tee.id);assert.deepEqual(writes,[]);
  hooks.actor=()=>f.white;await finish.click();await expect(admin.locator('#legacyRoundSetup [role=status]')).toContainText(/account changed/i);
  await expect(finish).toBeHidden();assert.deepEqual(writes,[]);delete hooks.actor;
  await pick.selectOption('');await pick.selectOption(f.id);await tee.selectOption(f.alternate.id);await finish.click();
  await expect(admin.locator('#legacyRoundSetup [role=status]')).toContainText(/compatible stroke indexes/i);await expect(finish).toBeEnabled();
  assert.deepEqual(await f.rows('select user_id from public.rounds where match_id=$1',[f.id]),[{user_id:f.blue}]);
  await tee.selectOption(f.tee.id);hooks.failRead=q=>q.filters.match_id===f.id && writes.length===2;
  await finish.evaluate(b=>{b.click(); b.click();});
  await expect(admin.locator('#legacyRoundSetup [role=status]')).toContainText(/may have saved/i);await expect(finish).toBeHidden();delete hooks.failRead;
  const read=()=>f.rows('select id,user_id,course_handicap from public.rounds where match_id=$1 order by user_id',[f.id]), saved=await read();
  assert.deepEqual(saved.map(r=>[r.user_id,r.course_handicap]).sort(),[[f.blue,1],[f.white,7]].sort());
  await pick.selectOption('');await pick.selectOption(f.id);await expect(finish).toBeHidden();assert.deepEqual(await read(),saved);assert.equal(writes.length,2);
});
