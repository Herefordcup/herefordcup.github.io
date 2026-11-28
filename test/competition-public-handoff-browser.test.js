import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';
import { verifyPublicSkillsAwards } from '../e2e/helpers/competition-journey.mjs';

// Follow the same saved podium across SQL, anonymous archive visibility and the
// real Past Trips page. Only the transport between local PostgreSQL/WASM and
// Chrome is substituted. GoTrue and PostgREST are exercised in disposable CI.
test('a confirmed Cradle podium reaches the public Past Trips page as three distinct placings',async t=>{
  const f=await createMixedEntryFixture(); t.after(()=>f.db.close());
  const podium=[f.blue,f.white,f.whitePartner];
  for(const [i,id] of podium.entries()) await f.db.query('update public.profiles set display_name=$2 where id=$1',[id,['River North','Lee West','Kelly East'][i]]);
  await f.db.query("insert into public.legacy_editions(edition_year,venue,destination,status,published) values(2099,'Par 3 course','Test venue','planned',false)");
  const [{event}]=await f.as(f.admin,"select public.start_skills_contest($1,'cradle') as event",[f.tournament]);
  let revision=1;
  for(const [i,id] of podium.entries()) [{rev:revision}]=await f.as(f.admin,"select public.save_skills_entry($1,$2,$3,$4,'qualifying',null,$5,null,null) as rev",[f.tournament,event,revision,id,21+i]);
  await f.as(f.admin,'select public.confirm_skills_podium($1,$2,$3,$4,true,$5,$6)',[f.tournament,event,revision,podium,[1.5,1,0.5],'Organizer checked the chip-off.']);
  await f.as(f.admin,'select public.complete_tournament_archive($1)',[f.tournament]);
  const edition=await f.db.transaction(async tx=>{
    await tx.exec('set local role anon');
    const {rows}=await tx.query(`select to_jsonb(e)||jsonb_build_object('legacy_results',(
      select jsonb_agg(r order by r.sort_order) from public.legacy_results r where r.edition_id=e.id
    ),'legacy_photos','[]'::jsonb) as edition from public.legacy_editions e where e.source_tournament_id=$1 and e.published`,[f.tournament]);
    assert.equal(rows.length,1); return rows[0].edition;
  });
  assert.deepEqual(edition.legacy_results.map(r=>[r.source_type,r.label,r.result,r.cardinal_points,r.silver_points]),[
    ['skills','1st · River North · Blue','Blue awarded points',1.5,0],['skills','2nd · Lee West · White','White awarded points',0,1],
    ['skills','3rd · Kelly East · White','White awarded points',0,0.5]]);
  const browser=await chromium.launch({channel:'chrome'});t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:844},serviceWorkers:'block'});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  const root=new URL('../',import.meta.url),origin='http://127.0.0.1';
  await page.exposeFunction('getPublishedRows',()=>[edition]);
  await page.route('**/*',route=>{
    const u=new URL(route.request().url());if(u.origin!==origin) return route.abort();
    if(u.pathname==='/src/supabase.js') return route.fulfill({contentType:'text/javascript',body:'export const loadLegacyArchive=()=>window.getPublishedRows();export const legacyPhotoUrl=()=>null;'});
    if(!/^\/(past-trips\.html|[\w-]+\.css|src\/(legacy|past-trips)\.js|assets\/icon\.svg)$/.test(u.pathname)) return route.abort();
    return route.fulfill({path:fileURLToPath(new URL(u.pathname.slice(1),root))});
  });
  await page.goto(`${origin}/past-trips.html`);await page.locator('#legacy-tab-2099').click();
  await verifyPublicSkillsAwards(page,edition.legacy_results);assert.deepEqual(errors,[]);
});
