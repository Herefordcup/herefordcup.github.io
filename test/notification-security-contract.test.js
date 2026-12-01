import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root=new URL('../',import.meta.url);
const read=path=>readFile(new URL(path,root),'utf8');

test('SMS rollout configuration fails closed, coordinates the kill switch, and reauthorizes immediately before Twilio',async()=>{
  const [worker,config,migration,appsScript]=await Promise.all([
    read('supabase/functions/process-notifications/index.ts'),
    read('supabase/functions/_shared/notification-config.ts'),
    read('supabase/migrations/059_draft_pick_notification_channels.sql'),
    read('google-apps-script/notification-worker.gs'),
  ]);
  for(const name of ['TWILIO_AUTH_TOKEN','NOTIFICATION_SMS_ALLOWED_USER_IDS','NOTIFICATION_SMS_NOT_BEFORE'])assert.match(config,new RegExp(name));
  assert.match(config,/ready:\s*emailReady\s*&&\s*\(!smsEnabled\s*\|\|\s*smsReady\)/);
  assert.match(worker,/smsDeliveryEligibility/);
  assert.match(worker,/delivery\.job_created_at/);
  assert.doesNotMatch(worker,/smsDeliveryEligibility\([\s\S]{0,160}delivery\.created_at/);
  assert.match(migration,/returns table\([^)]*job_created_at timestamptz\)/s);
  const disabled=worker.indexOf("rpc('pause_notification_sms_rollout'");
  const smsClaim=worker.indexOf("rpc('claim_sms_notification_deliveries'");
  assert.ok(disabled>0&&smsClaim>disabled,'disabled dispatch must pause database SMS before any SMS claim');
  assert.match(migration,/create or replace function public\.pause_notification_sms_rollout\(\)/i);
  assert.match(appsScript,/action: 'dispatch_sms'[\s\S]*coordinate (?:the )?SMS kill switch[\s\S]*throw error[\s\S]*action: 'claim'/i);
  const rolloutRejectStart=worker.indexOf('if (!eligibility.allowed) {');
  const rolloutRejectEnd=worker.indexOf('} else {',rolloutRejectStart);
  assert.match(worker.slice(rolloutRejectStart,rolloutRejectEnd),/authorize_sms_notification_delivery/);
  const missingPhoneStart=worker.indexOf('if (error || !recipient || !phoneConfirmedAt) {');
  const missingPhoneEnd=worker.indexOf('continue;',missingPhoneStart);
  assert.match(worker.slice(missingPhoneStart,missingPhoneEnd),/authorize_sms_notification_delivery/);
  const authorize=worker.indexOf("rpc('authorize_sms_notification_delivery'");
  const provider=worker.indexOf('https://api.twilio.com/');
  assert.ok(authorize>0&&provider>authorize,'service authorization must be immediately before provider dispatch');
});

test('readiness workflows reject health when ready is false',async()=>{
  const [production,readiness]=await Promise.all([
    read('.github/workflows/production.yml'),read('.github/workflows/deployment-readiness.yml'),
  ]);
  for(const workflow of [production,readiness])assert.match(workflow,/if\(!h\.ready\|\|!h\.emailReady\)process\.exit\(1\)/);
});

test('browser reads masked SMS eligibility only through the consent-binding RPC',async()=>{
  const supabase=await read('src/supabase.js');
  const portal=await read('src/portal.js');
  assert.match(supabase,/rpc\('get_notification_preferences'/);
  assert.doesNotMatch(supabase,/select\([^)]*sms_consent_granted_at/);
  assert.match(supabase,/sms_rollout_available/);
  assert.match(portal,/phone_verified:\s*true,[\s\S]{0,180}sms_consent_granted:\s*false/,
    'verifying any phone must clear the prior phone consent in the UI');
  assert.match(portal,/Review the text consent again/);
});

test('mobile phone verification fields override checkbox dimensions',async()=>{
  const css=await read('portal.css');
  assert.match(css,/\.notification-preferences-form \.notification-phone-controls input\{[^}]*width:100%[^}]*height:auto[^}]*margin:0/);
});

test('notification operations documentation covers phone OTP, coordinated rollout controls, reviewed worker, START clearance, and external proof',async()=>{
  const docs=await read('docs/notification-setup.md');
  assert.match(docs,/Supabase Auth[\s\S]*phone provider[\s\S]*OTP/i);
  assert.match(docs,/NOTIFICATION_SMS_ENABLED/);
  assert.match(docs,/NOTIFICATION_SMS_ALLOWED_USER_IDS/);
  assert.match(docs,/NOTIFICATION_SMS_NOT_BEFORE/);
  assert.match(docs,/exactly[^\n]*\/functions\/v1\/twilio-webhooks/i);
  assert.match(docs,/database rollout[\s\S]*Edge allowlist/i);
  assert.match(docs,/START[\s\S]*organizer|organizer[\s\S]*START/i);
  assert.match(docs,/START[\s\S]*clear_sms_suppression_after_provider_start[\s\S]*re-consent/i);
  assert.match(docs,/reviewed Google Apps Script worker[\s\S]*updated[\s\S]*verified[\s\S]*enabl/i);
  assert.match(docs,/end(?:ing)? the (?:controlled )?test[\s\S]*NOTIFICATION_SMS_ENABLED=false[\s\S]*configure_notification_sms_rollout\(false/i);
  assert.match(docs,/provider[\s\S]*handset[\s\S]*external/i);
  assert.doesNotMatch(docs,/21610 or 21614 suppresses the member's future SMS choice/i);
});
