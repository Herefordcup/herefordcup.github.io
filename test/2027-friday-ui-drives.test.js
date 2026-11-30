import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium, expect } from '@playwright/test';
import { at, course, draft, edition, golfer, native, partner, uuid } from './fixtures/weekend-next.mjs';

// Four is a configuration minimum, not a limit on the attribution selector in Play or Edit.
// Seed four selected drives and a partner's sixth hole. Both browser roles share only this in-memory card.
test('a golfer can submit a fifth selected drive and an organizer can credit a sixth without losing another hole draft',async t=>{
  const browser=await chromium.launch({channel:'chrome'}); t.after(()=>browser.close());
  const tournament={id:edition,name:'Test Cup',slug:'hereford-cup-2027',edition_year:2027,status:'live',starts_on:'2027-03-18',ends_on:'2027-03-21'};
  const match=native('texas',30,at('12')).matches, squad=match.texas_scramble_squads, links=structuredClone(course);
  const tee=links.tees[0]; Object.assign(links,{active:true,available_from:null,unavailable_until:null});
  Object.assign(tee,{course_id:links.id,rating_category:'M',holes:Array.from({length:18},(_,i)=>({hole_number:i+1,stroke_index:i+1,par:4,yardage:350}))});
  const members=[[golfer,'Golfer'],[partner,'Organizer'],[uuid(7),'Third'],[uuid(8),'Fourth']].map(([user_id,name],i)=>({
    user_id,team:'cardinal',side:'cardinal',squad_id:squad.id,playing_order:i+1,profiles:{display_name:name}}));
  match.match_players=match.match_segments[0].match_segment_players=squad.texas_scramble_squad_players=members;
  match.match_segments[0].end_hole=18; Object.assign(squad.texas_scramble_sessions,{end_hole:18,required_tee_shots:4});
  const score=(n,driver)=>({id:uuid(700+n),squad_id:squad.id,hole_number:n,gross_score:4,tee_shot_player_id:driver,submitted_by:golfer});
  const scores=squad.texas_scramble_hole_scores=[1,2,3,4,6].map(n=>score(n,n===6?partner:golfer));
  const writes=[];
  async function open(actor,role) {
    const page=await browser.newPage({serviceWorkers:'block'}), errors=[];
    page.on('pageerror',e=>errors.push(e.message)); t.after(()=>assert.deepEqual(errors,[]));
    const membership={user_id:actor,tournament_id:edition,status:'active',role,team:'cardinal',tournaments:tournament};
    const data={profile:{id:actor,display_name:members.find(p=>p.user_id===actor).profiles.display_name,role:'player',handicap_index:0},
      tournament,memberships:[membership],courses:[links],assignments:[{user_id:actor,team:'cardinal',matches:match}],matches:[match],segments:match.match_segments,
      rounds:[],holeOutcomes:[],scrambleSquads:[squad],events:[],players:[],rules:[],statistics:[],commentaries:[]};
    await page.exposeFunction('loadFixture',()=>structuredClone(data));
    await page.exposeFunction('readFixture',(table,filters)=>{
      if(table==='tournaments') {assert.deepEqual(filters,{id:edition});return {data:{...tournament,legacy_editions:[]}};}
      if(table==='profiles') {assert.deepEqual(filters,{id:actor});return {data:{role:'player'}};}
      assert.equal(table,'texas_scramble_hole_scores'); assert.deepEqual(filters,{id:uuid(706),squad_id:squad.id,hole_number:6});
      return {data:scores.find(s=>s.id===filters.id)};
    });
    await page.exposeFunction('submitFixture',p=>{
      assert.equal(actor,golfer); assert.deepEqual(p,{squadId:squad.id,holeNumber:5,grossScore:'4',teeShotPlayerId:golfer});
      const row=score(p.holeNumber,p.teeShotPlayerId); scores.push(row); writes.push(row.id); return {hole:row,finalized:false};
    });
    await page.exposeFunction('correctFixture',p=>{
      assert.equal(role,'admin');assert.deepEqual(p,{targetType:'texas_scramble_hole',targetId:uuid(706),reason:'Checked the sixth tee shot',grossScore:4,teeShotPlayerId:golfer});
      const row=scores.find(s=>s.id===p.targetId); row.tee_shot_player_id=p.teeShotPlayerId; writes.push(row.id); return row;
    });
    const origin='http://127.0.0.1';
    await page.route('**/*',async route=>{
      const u=new URL(route.request().url());
      if(u.origin!==origin || route.request().method()!=='GET' || !/^\/(portal\.html|[\w-]+\.css|src\/[\w-]+\.js|assets\/icon\.svg)$/.test(u.pathname)) return route.abort();
      const js=body=>route.fulfill({contentType:'text/javascript',body});
      if(u.pathname==='/src/config.js') return js("export const hasSupabaseConfig=()=>true, SUPABASE_URL=location.origin, SUPABASE_PUBLISHABLE_KEY='';");
      if(u.pathname==='/src/supabase.js' && u.search!=='?original') return js(`export * from './supabase.js?original';
        export const getCurrentSession=async()=>({user:{id:${JSON.stringify(actor)}}}), requestTournamentMembership=async()=>{}, loadPlayerData=window.loadFixture,
          loadOwnTournamentMemberships=async()=>(await window.loadFixture()).memberships, submitTexasScrambleHole=window.submitFixture, correctTeamScoreEntry=window.correctFixture;
        export const getSupabase=async()=>({rpc:async name=>{
          if(name==='get_captain_draft') return {data:${JSON.stringify({...draft,roster:[]})}};
          if(name==='get_competition_totals') return {data:{blue:0,white:0,event_count:0,pending_count:0}}; throw Error('Unexpected RPC');},
          from:table=>{const filters={};return {select(){return this;},eq(k,v){filters[k]=v;return this;},maybeSingle(){return window.readFixture(table,filters);}};}});`);
      const type={html:'text/html',js:'text/javascript',css:'text/css',svg:'image/svg+xml'}[u.pathname.split('.').at(-1)];
      return route.fulfill({contentType:type,body:await readFile(new URL('..'+u.pathname,import.meta.url))});
    });
    await page.goto(`${origin}/portal.html`); await page.locator('#memberNav [data-member-view="score"]').click({timeout:5000});
    await page.locator('#matchSelect').selectOption(match.id);
    return {page,row:n=>page.locator('#teamScorecardRows .team-hole-row').nth(n-1)};
  }
  const member=await open(golfer,'player');
  await expect(member.page.locator('#teeShotProgress')).toContainText(/Golfer:.*4/);
  await member.row(5).locator('input').fill('4'); await member.row(5).locator('select').selectOption(golfer);
  await member.row(5).getByRole('button',{name:'Save hole'}).click();
  await expect(member.row(5).locator('select')).toBeDisabled(); await expect(member.row(5).locator('select')).toHaveValue(golfer);
  await expect(member.page.locator('#teeShotProgress')).toContainText(/Golfer:.*5/);
  await expect(member.page.locator('[data-edit-hole]')).toHaveCount(0);
  const org=await open(partner,'admin');
  await org.row(7).locator('input').fill('3'); await org.row(6).locator(`[data-entry-id="${uuid(706)}"]`).click();
  const dialog=org.page.getByRole('dialog'); await expect(dialog.locator('#holeEditDriver')).toHaveValue(partner);
  await dialog.locator('#holeEditDriver').selectOption(golfer); await dialog.locator('#holeEditReason').fill('Checked the sixth tee shot');
  await dialog.getByRole('button',{name:'Save correction'}).click(); await expect(dialog).toHaveCount(0);
  await expect(org.row(6).locator('select')).toHaveValue(golfer); await expect(org.row(7).locator('input')).toHaveValue('3');
  await expect(org.page.locator('#teeShotProgress')).toContainText(/Golfer:.*6/);
  assert.deepEqual(writes,[uuid(705),uuid(706)]); assert.equal(scores.filter(s=>s.tee_shot_player_id===golfer).length,6);
});
