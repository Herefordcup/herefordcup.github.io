import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';
import { openMixedPage } from './fixtures/cup-mixed-page.mjs';

let chrome;
before(async()=>{chrome=await chromium.launch({channel:'chrome',args:['--disable-background-networking']});});
after(async()=>{await chrome?.close();});
const more=page=>page.locator('#memberNav').getByRole('button',{name:'More',exact:true}).click();
const form=page=>page.locator('#notificationPreferencesForm');
async function field(t){
  const f=await createMixedEntryFixture({throughMigration:60});t.after(()=>f.db.close());
  // Home selects a 2027 membership. The generic fixture's default edition is 2099.
  await f.db.query('update public.tournaments set edition_year=2027 where id=$1',[f.tournament]);
  return {...f,cup:f.tournament,rows:async(sql,args)=>(await f.db.query(sql,args)).rows};
}

// Real portal HTML, JS and SQL role. Only the SDK transport is replaced, offline.
test('More offers draft pick emails, not a phone-number, verification, consent or channel picker',async t=>{
  const f=await field(t),writes=[];const page=await openMixedPage(t,chrome,f,f.blue,'portal.html',writes);await more(page);
  const editor=form(page);await expect(editor).toBeVisible();
  assert.equal(await editor.locator('input[type=tel],input[autocomplete=one-time-code],[name=smsConsent],input[type=radio]').count(),0,'no text setup is shipped in this form');
  await expect(editor.getByRole('checkbox',{name:/draft pick emails/i})).toHaveAccessibleName(/when I.m picked.*my final team roster if I.m a captain/i);
  await expect(editor.getByRole('button',{name:'Save notification settings'})).toBeVisible();
  await expect(editor.locator('[data-admin-notification]')).toBeHidden();assert.deepEqual(writes,[]);
});

test('a golfer can turn only their own draft emails on and off on a phone; nothing sends or saves on navigation',async t=>{
  const f=await field(t),writes=[];
  await f.db.query(`insert into public.notification_preferences(tournament_id,user_id,reminders_enabled,schedule_updates_enabled,new_member_admin_enabled,draft_pick_channel)
    values($1,$2,false,true,false,'off'),($1,$3,true,false,true,'email')`,[f.cup,f.blue,f.white]);
  const rows=()=>f.rows('select user_id,reminders_enabled,schedule_updates_enabled,new_member_admin_enabled,draft_pick_channel from public.notification_preferences where tournament_id=$1 order by user_id',[f.cup]);
  const before=await rows();const jobs=()=>f.rows('select id,status from public.notification_jobs order by id');const notices=await jobs();
  const page=await openMixedPage(t,chrome,f,f.blue,'portal.html',writes);await more(page);const editor=form(page);
  const draft=editor.getByRole('checkbox',{name:/draft pick emails/i}),save=editor.getByRole('button',{name:'Save notification settings'});
  await expect(draft).not.toBeChecked();await expect(editor.getByRole('checkbox',{name:/12-hour reminders/i})).not.toBeChecked();
  await expect(editor.getByRole('checkbox',{name:/Schedule changes/i})).toBeChecked();await draft.check();assert.deepEqual(await rows(),before);
  await save.click();await expect(editor.getByRole('status')).toHaveText('Notification settings saved.');
  assert.deepEqual(await rows(),before.map(r=>r.user_id===f.blue?{...r,draft_pick_channel:'email'}:r));
  await page.reload();await more(page);await expect(draft).toBeChecked();assert.equal(writes.length,1);
  await draft.uncheck();await save.click();await expect(editor.getByRole('status')).toHaveText('Notification settings saved.');
  assert.deepEqual(await rows(),before);assert.deepEqual(await jobs(),notices);
  assert.deepEqual(writes.map(r=>[r.user,r.name,r.args.target_tournament_id,r.args.target_draft_pick_email_enabled]),
    [[f.blue,'save_email_notification_preferences',f.cup,true],[f.blue,'save_email_notification_preferences',f.cup,false]]);
});

test('an active administrator keeps a separate membership email setting on desktop',async t=>{
  const f=await field(t),writes=[];
  await f.db.query(`insert into public.tournament_memberships(tournament_id,user_id,status,role) values($1,$2,'active','admin')
    on conflict(tournament_id,user_id) do update set status='active',role='admin'`,[f.cup,f.admin]);
  const page=await openMixedPage(t,chrome,f,f.admin,'portal.html',writes);await page.setViewportSize({width:1280,height:800});await more(page);
  const editor=form(page),alerts=editor.getByRole('checkbox',{name:/New member alerts/i});
  await expect(alerts).toBeVisible();await expect(alerts).toBeChecked();await alerts.uncheck();
  await editor.getByRole('button',{name:'Save notification settings'}).click();await expect(editor.getByRole('status')).toHaveText('Notification settings saved.');
  const [stored]=await f.rows('select new_member_admin_enabled,draft_pick_channel from public.notification_preferences where tournament_id=$1 and user_id=$2',[f.cup,f.admin]);
  assert.deepEqual(stored,{new_member_admin_enabled:false,draft_pick_channel:'email'});assert.equal(writes.length,1);
});

test('a missing email-preference read leaves the rest of the portal available without guessing opt-ins',async t=>{
  const f=await field(t),writes=[];const as=f.as;let refused=0;
  f.as=(actor,sql,params)=>{if(sql.includes('public.get_notification_preferences(')){refused++;throw new Error('Read unavailable');}return as(actor,sql,params);};
  const page=await openMixedPage(t,chrome,f,f.white,'portal.html',writes);await more(page);
  const editor=form(page);await expect(editor.getByRole('status')).toContainText(/could not load|unavailable/i);
  assert.equal(refused,1);assert.equal(await editor.locator('input:enabled,button:enabled').count(),0);assert.deepEqual(writes,[]);
  await expect(page.locator('#memberNav').getByRole('button',{name:'Home',exact:true})).toBeVisible();
});

test('Pinehurst golfers see the once-daily schedule and can opt out without losing time changes',async t=>{
  const f=await field(t),writes=[];
  await f.db.query(`update public.tournaments set slug='hereford-cup-2027' where id=$1`,[f.cup]);
  const page=await openMixedPage(t,chrome,f,f.blue,'portal.html',writes);
  await more(page);
  const editor=form(page), daily=editor.getByRole('checkbox',{name:/daily schedule/i});
  await expect(daily).toHaveAccessibleName(/one email.*6 PM Eastern.*night before.*tee times/i);
  await expect(daily).toBeChecked();
  await expect(editor).not.toContainText(/12-hour reminders/);
  await expect(editor.getByRole('checkbox',{name:/schedule changes.*your matches/i})).toBeChecked();
  await daily.uncheck();
  await editor.getByRole('button',{name:'Save notification settings'}).click();
  await expect(editor.getByRole('status')).toHaveText('Notification settings saved.');
  assert.deepEqual(await f.rows(`select reminders_enabled,schedule_updates_enabled from public.notification_preferences
    where tournament_id=$1 and user_id=$2`,[f.cup,f.blue]),[{reminders_enabled:false,schedule_updates_enabled:true}]);
  assert.equal(writes.length,1);
});
