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
  const players=members.map(({user_id,team,profiles})=>({user_id,team,profiles,tournament_id:edition,status:'active',role:user_id===partner?'admin':'player'}));
  match.match_players=match.match_segments[0].match_segment_players=squad.texas_scramble_squad_players=members;
  match.match_segments[0].end_hole=18; Object.assign(squad.texas_scramble_sessions,{end_hole:18,required_tee_shots:4});
  const score=(n,driver)=>({id:uuid(700+n),squad_id:squad.id,hole_number:n,gross_score:4,tee_shot_player_id:driver,submitted_by:golfer,revision:3});
  const scores=squad.texas_scramble_hole_scores=[1,2,3,4,6].map(n=>score(n,n===6?partner:golfer));
  const writes=[];
  async function open(actor,role) {
    const page=await browser.newPage({serviceWorkers:'block'}), errors=[];
    await page.context().setOffline(true); page.setDefaultTimeout(5000);
    page.on('pageerror',e=>errors.push(e.message)); t.after(()=>assert.deepEqual(errors,[]));
    const membership={user_id:actor,tournament_id:edition,status:'active',role,team:'cardinal',tournaments:tournament};
    const data={profile:{id:actor,display_name:members.find(p=>p.user_id===actor).profiles.display_name,role:'player',handicap_index:0},
      tournament,memberships:[membership],courses:[links],assignments:[{user_id:actor,team:'cardinal',matches:match}],matches:[match],segments:match.match_segments,
      rounds:[],holeOutcomes:[],scrambleSquads:[squad],events:[],players,rules:[],statistics:[],commentaries:[]};
    const detailReads=[];
    await page.exposeFunction('loadFixture',()=>structuredClone(data));
    await page.exposeFunction('readFixture',(table,fields,filters,single)=>{
      if(table==='tournament_memberships') {assert.deepEqual(filters,{tournament_id:edition,status:'active'});return {data:players};}
      if(table==='pair_scramble_matches') {assert.equal(filters.tournament_id,edition);assert.deepEqual(JSON.parse(filters.roster),[{user_id:actor}]);return {data:[]};}
      if(table==='match_players') {
        assert.equal(filters.user_id,actor); assert.equal(filters['matches.tournament_id'],edition);
        if(single) {
          assert.equal(filters['matches.rounds.user_id'],actor);assert.equal(filters.match_id,match.id);detailReads.push(match.id);
          assert.match(fields,/texas_scramble_hole_scores\(\*\)/);
          return {data:{user_id:actor,team:'cardinal',matches:{...match,cup_tee_id:null,match_handicaps:[]}}};
        }
        const play=fields.includes('cup_tee_id');assert.equal(filters['matches.rounds.user_id'],play?actor:undefined);
        assert.deepEqual(filters['matches.status'],['scheduled','live']);assert.match(fields,/texas_scramble_hole_scores\(count\)/);assert.doesNotMatch(fields,/\*|gross_score|hole_number/);
        const {id,tournament_id,name,starts_at,status,format,scoring_mode,course_id,courses}=match;
        const session=squad.texas_scramble_sessions;
        const compact={id,tournament_id,name,starts_at,status,format,scoring_mode,course_id,courses,...(play&&{cup_tee_id:null}),rounds:[],
          match_players:members.map(({user_id,team})=>({user_id,team})),
          match_segments:match.match_segments.map(({status,start_hole,end_hole,format,scoring_mode,point_value,entry_mode})=>({status,start_hole,end_hole,format,scoring_mode,point_value,entry_mode,
            match_segment_players:members.map(({user_id,side,profiles})=>({user_id,side,profiles})),match_hole_outcomes:[{count:0}]})),
          texas_scramble_squads:{id:squad.id,match_id:id,session_id:session.id,side:squad.side,status:squad.status,
            texas_scramble_sessions:{id:session.id,tournament_id,course_id:session.course_id,tee_id:session.tee_id,status:session.status,...(play&&{start_hole:session.start_hole,end_hole:session.end_hole})},
            texas_scramble_squad_players:members.map(({squad_id,user_id})=>({squad_id,user_id})),texas_scramble_hole_scores:[{count:scores.length}]}};
        return {data:[{user_id:actor,team:'cardinal',matches:compact}]};
      }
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
      assert.equal(role,'admin');assert.deepEqual(p,{targetType:'texas_scramble_hole',targetId:uuid(706),expectedRevision:3,reason:'Checked the sixth tee shot',grossScore:4,teeShotPlayerId:golfer});
      const row=scores.find(s=>s.id===p.targetId); row.tee_shot_player_id=p.teeShotPlayerId; row.revision++; writes.push(row.id); return row;
    });
    await page.exposeFunction('rpcFixture',(name,args)=>{
      if(name==='get_captain_draft') return {data:{...draft,roster:players.map(p=>({id:p.user_id,name:p.profiles.display_name,team:p.team}))}};
      if(name==='get_competition_totals') return {data:{blue:0,white:0,event_count:0,pending_count:0}};
      if(name==='get_friday_tee_sheet') {assert.deepEqual(args,{target_tournament_id:edition});return {data:{tournament_id:edition,sheet:null}};}
      writes.push(name);throw Error(`Unexpected RPC ${name}`);
    });
    const origin='http://127.0.0.1';
    await page.route('**/*',async route=>{
      const u=new URL(route.request().url());
      if(u.origin!==origin || route.request().method()!=='GET' || !/^\/(portal\.html|[\w-]+\.css|src\/[\w-]+\.js|assets\/icon\.svg)$/.test(u.pathname)) return route.abort();
      const js=body=>route.fulfill({contentType:'text/javascript',body});
      if(u.pathname==='/src/config.js') return js("export const hasSupabaseConfig=()=>true, SUPABASE_URL=location.origin, SUPABASE_PUBLISHABLE_KEY='';");
      if(u.pathname==='/src/supabase.js' && u.search!=='?original') return js(`export * from './supabase.js?original';
        export const getCurrentSession=async()=>({user:{id:${JSON.stringify(actor)}}}), requestTournamentMembership=async()=>{}, loadPlayerData=window.loadFixture,
          loadOwnTournamentMemberships=async()=>(await window.loadFixture()).memberships, submitTexasScrambleHole=window.submitFixture, correctTeamScoreEntry=window.correctFixture,
          selectTexasScrambleCourseTee=p=>window.rpcFixture('select_texas_scramble_course_tee',p);
        export const getSupabase=async()=>({rpc:window.rpcFixture,from:table=>{const filters={};let fields;
          return {select(f){fields=f;return this;},eq(k,v){filters[k]=v;return this;},in(k,v){filters[k]=v;return this;},contains(k,v){filters[k]=v;return this;},order(){return this;},
            maybeSingle(){return window.readFixture(table,fields,filters,true);},then(ok,no){return window.readFixture(table,fields,filters,false).then(ok,no);}};}});`);
      const type={html:'text/html',js:'text/javascript',css:'text/css',svg:'image/svg+xml'}[u.pathname.split('.').at(-1)];
      return route.fulfill({contentType:type,body:await readFile(new URL('..'+u.pathname,import.meta.url))});
    });
    await page.goto(`${origin}/portal.html`); await page.locator('#memberNav [data-member-view="score"]').click({timeout:5000});
    const choice=page.locator(`#cupMatchups [data-cup-match-id="${match.id}"]`);
    await expect(choice).toContainText('Golfer & Organizer & Third & Fourth'); await expect(choice).toContainText('White tees');
    await expect(page.locator('#teamScorecard')).toBeHidden(); assert.deepEqual(detailReads,[]);
    await choice.click(); await expect(page.locator('#teamScorecard')).toBeVisible();
    await expect(page.locator('.round-setup')).toBeHidden(); assert.deepEqual(detailReads,[match.id]);
    return {page,row:n=>page.locator('#teamScorecardRows .team-hole-row').nth(n-1)};
  }
  const member=await open(golfer,'player');
  const drives=(page,count)=>page.locator('#teeShotProgress').getByText(`Golfer: ${count} of 4 required drives used`,{exact:true});
  await expect(drives(member.page,4)).toBeVisible();
  await member.row(5).locator('input').fill('4'); await member.row(5).locator('select').selectOption(golfer);
  await member.row(5).getByRole('button',{name:'Save hole'}).click();
  await expect(member.row(5).locator('select')).toBeDisabled(); await expect(member.row(5).locator('select')).toHaveValue(golfer);
  await expect(drives(member.page,5)).toBeVisible();
  await expect(member.page.locator('[data-edit-hole]')).toHaveCount(0);
  const org=await open(partner,'admin');
  await expect(drives(org.page,5)).toBeVisible(); await expect(org.row(6).locator('select')).toHaveValue(partner);
  await org.row(7).locator('input').fill('3'); await org.row(7).locator('select').selectOption(partner);
  await org.row(6).locator(`[data-entry-id="${uuid(706)}"]`).click();
  const dialog=org.page.getByRole('dialog'); await expect(dialog.locator('#holeEditDriver')).toHaveValue(partner);
  await dialog.locator('#holeEditDriver').selectOption(golfer); await dialog.locator('#holeEditReason').fill('Checked the sixth tee shot');
  await dialog.getByRole('button',{name:'Save correction'}).click(); await expect(dialog).toHaveCount(0);
  await expect(org.row(6).locator('select')).toHaveValue(golfer); await expect(org.row(7).locator('input')).toHaveValue('3');
  await expect(org.row(7).locator('select')).toHaveValue(partner); await expect(drives(org.page,6)).toBeVisible();
  assert.ok(!scores.some(s=>s.hole_number===7),'the pending seventh hole was not submitted');
  assert.deepEqual(writes,[uuid(705),uuid(706)]); assert.equal(scores.filter(s=>s.tee_shot_player_id===golfer).length,6);
});
