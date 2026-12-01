import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { notificationPreferencesOrNull } from '../src/supabase.js';

const migrationUrl = new URL('../supabase/migrations/017_member_email_notifications.sql', import.meta.url);
const edgeFunctionUrl = new URL('../supabase/functions/process-notifications/index.ts', import.meta.url);
const twilioWebhookUrl = new URL('../supabase/functions/twilio-webhooks/index.ts', import.meta.url);
const notificationConfigUrl = new URL('../supabase/functions/_shared/notification-config.ts', import.meta.url);
const appsScriptUrl = new URL('../google-apps-script/notification-worker.gs', import.meta.url);
const portalUrl = new URL('../portal.html', import.meta.url);
const portalScriptUrl = new URL('../src/portal.js', import.meta.url);
const supabaseScriptUrl = new URL('../src/supabase.js', import.meta.url);
const supabaseConfigUrl = new URL('../supabase/config.toml', import.meta.url);

async function sources() {
  return Promise.all([
    readFile(migrationUrl, 'utf8'),
    readFile(edgeFunctionUrl, 'utf8'),
    readFile(appsScriptUrl, 'utf8'),
  ]);
}

test('missing notification schema does not block the signed-in member portal', () => {
  assert.equal(notificationPreferencesOrNull({ data: null, error: { code: 'PGRST205' } }), null);
  assert.deepEqual(
    notificationPreferencesOrNull({ data: { reminders_enabled: true }, error: null }),
    { reminders_enabled: true },
  );
  assert.throws(
    () => notificationPreferencesOrNull({ data: null, error: { code: '42501', message: 'denied' } }),
    error => error.code === '42501' && error.message === 'denied',
  );
});

test('notification storage separates preferences, jobs, and per-recipient delivery tracking', async () => {
  const [sql] = await sources();
  for (const table of ['notification_preferences', 'notification_jobs', 'notification_deliveries']) {
    assert.match(sql, new RegExp(`create table public\\.${table}`, 'i'), `missing ${table}`);
    assert.match(sql, new RegExp(`alter table public\\.${table} enable row level security`, 'i'), `RLS missing for ${table}`);
  }
  assert.match(sql, /unique \(job_id, recipient_user_id\)/i);
  assert.match(sql, /idempotency_key text not null unique/i);
  assert.doesNotMatch(sql, /notification_(?:jobs|deliveries)[\s\S]{0,500}\bemail\b/i,
    'notification storage must use account IDs instead of persisting email addresses');
});

test('new active members enqueue one logical notification whose admins are resolved at claim time', async () => {
  const [sql] = await sources();
  assert.match(sql, /create or replace function public\.enqueue_new_member_notification/i);
  assert.match(sql, /after insert or update of status on public\.tournament_memberships/i);
  assert.match(sql, /if new\.status <> 'active' then[\s\S]*return new/i);
  assert.match(sql, /job_record\.notification_type = 'new_member'/i);
  assert.match(sql, /membership\.role = 'admin'/i);
  assert.match(sql, /membership\.status = 'active'/i);
  assert.match(sql, /membership\.user_id <> \(job_record\.payload ->> 'member_user_id'\)::uuid/i);
  assert.doesNotMatch(sql, /@gmail\.com|@herefordcup/i);
});

test('event and match reminders are queued twelve hours before and changes or cancellations notify immediately', async () => {
  const [sql] = await sources();
  assert.match(sql, /starts_at - interval '12 hours'/i);
  assert.match(sql, /insert into public\.notification_jobs[\s\S]*from public\.tournament_events/i,
    'existing future itinerary activities must receive reminder jobs');
  assert.match(sql, /insert into public\.notification_jobs[\s\S]*from public\.matches/i,
    'existing future matches must receive reminder jobs');
  assert.match(sql, /source_type = 'event'/i);
  assert.match(sql, /source_type = 'match'/i);
  assert.match(sql, /then 'cancellation' else 'schedule_change' end/i);
  assert.match(sql, /'cancellation'/i);
  assert.match(sql, /status in \('scheduled', 'cancelled'\)/i);
  assert.match(sql, /status in \('scheduled', 'live', 'final', 'cancelled'\)/i);
  assert.match(sql, /old\.starts_at is distinct from new\.starts_at/i);
  assert.match(sql, /\(old\.status = 'cancelled'\) is distinct from \(new\.status = 'cancelled'\)/i);
});

test('delivery claiming dynamically applies active membership and notification preferences', async () => {
  const [sql] = await sources();
  assert.match(sql, /create or replace function public\.claim_notification_deliveries/i);
  assert.match(sql, /for update skip locked/i);
  assert.match(sql, /membership\.status = 'active'/i);
  assert.match(sql, /coalesce\(preference\.reminders_enabled, true\)/i);
  assert.match(sql, /coalesce\(preference\.schedule_updates_enabled, true\)/i);
  assert.match(sql, /coalesce\(preference\.new_member_admin_enabled, true\)/i);
  assert.match(sql, /claimed_at < clock_timestamp\(\) - interval '15 minutes'/i);
  assert.match(sql, /create or replace function public\.complete_notification_deliveries/i);
  assert.match(sql, /attempt_count >= 5/i);
  assert.match(sql, /revoke all on function public\.claim_notification_deliveries/i);
  assert.match(sql, /grant execute on function public\.claim_notification_deliveries[^;]*service_role/i);
});

test('notification Edge Function authenticates the worker and resolves email only in the trusted service context', async () => {
  const [[, source], config] = await Promise.all([sources(), readFile(supabaseConfigUrl, 'utf8')]);
  assert.match(source, /Deno\.env\.get\('NOTIFICATION_WORKER_SECRET'\)/);
  assert.match(source, /Deno\.env\.get\('SUPABASE_SERVICE_ROLE_KEY'\)/);
  assert.match(source, /timingSafeEqual/);
  assert.match(source, /rpc\('claim_notification_deliveries'/);
  assert.match(source, /auth\.admin\.getUserById/);
  assert.match(source, /rpc\('complete_notification_deliveries'/);
  assert.match(source, /UUID_PATTERN/);
  assert.match(source, /'Cache-Control': 'no-store'/);
  assert.match(config, /\[functions\.process-notifications\][\s\S]*verify_jwt\s*=\s*false/i);
  assert.doesNotMatch(source, /console\.(?:log|info|debug)\([^)]*(?:email|messages|body)/i);
});

test('Apps Script worker sends through the dedicated Gmail account without logging secrets or duplicating acknowledged deliveries', async () => {
  const [, , source] = await sources();
  assert.match(source, /PropertiesService\.getScriptProperties\(\)/);
  assert.match(source, /NOTIFICATION_WORKER_SECRET/);
  assert.match(source, /SUPABASE_NOTIFICATION_FUNCTION_URL/);
  assert.match(source, /MailApp\.sendEmail/);
  assert.match(source, /MailApp\.getRemainingDailyQuota/);
  assert.match(source, /ScriptApp\.newTrigger\('runNotificationWorker'\)/);
  assert.match(source, /everyMinutes\(1\)/);
  assert.match(source, /delivery_id/);
  assert.match(source, /sentDeliveryIds/);
  assert.match(source, /MAX_SENT_CACHE_SIZE\s*=\s*100/);
  assert.doesNotMatch(source, /Logger\.log|console\.log/);
  assert.doesNotMatch(source, /herefordcup@gmail\.com/i, 'sender address is implicit in the authorized account');
});

test('SMS dispatch is server-only, kill-switched by default, and records acceptance separately from delivery', async () => {
  const [[, processSource, appsScript], webhookSource, config, notificationConfig] = await Promise.all([
    sources(), readFile(twilioWebhookUrl, 'utf8'), readFile(supabaseConfigUrl, 'utf8'), readFile(notificationConfigUrl, 'utf8'),
  ]);
  assert.match(processSource, /input\.action === 'health'/);
  assert.match(notificationConfig, /NOTIFICATION_SMS_ENABLED/);
  assert.match(notificationConfig, /TWILIO_AUTH_TOKEN/);
  assert.match(notificationConfig, /ready:\s*emailReady\s*&&\s*\(!smsEnabled\s*\|\|\s*smsReady\)/);
  assert.match(processSource, /input\.action === 'dispatch_sms'/);
  assert.match(processSource, /rpc\('claim_sms_notification_deliveries'/);
  assert.match(processSource, /auth\.admin\.getUserById/);
  assert.match(processSource, /phone_confirmed_at/);
  assert.match(processSource, /api\.twilio\.com\/2010-04-01\/Accounts/);
  assert.match(processSource, /MessagingServiceSid/);
  assert.match(processSource, /StatusCallback/);
  assert.match(processSource, /rpc\('complete_sms_notification_deliveries'/);
  assert.match(processSource, /status:\s*'unknown'/);
  assert.doesNotMatch(processSource, /console\.(?:log|info|debug)/);
  assert.ok(appsScript.indexOf("action: 'dispatch_sms'") < appsScript.indexOf('MailApp.getRemainingDailyQuota()'));
  assert.match(webhookSource, /from 'npm:twilio@/);
  assert.match(webhookSource, /validateRequest/);
  assert.match(webhookSource, /x-twilio-signature/i);
  assert.match(webhookSource, /rpc\('record_sms_delivery_status'/);
  assert.doesNotMatch(webhookSource, /console\.(?:log|info|debug)/);
  assert.match(config, /\[functions\.twilio-webhooks\][\s\S]*verify_jwt\s*=\s*false/i);
});

test('members can manage notification channels and verify a phone without browser access to delivery records', async () => {
  const [html, portal, supabase] = await Promise.all([
    readFile(portalUrl, 'utf8'),
    readFile(portalScriptUrl, 'utf8'),
    readFile(supabaseScriptUrl, 'utf8'),
  ]);
  assert.match(html, /id="notificationPreferencesForm"/);
  assert.match(html, /name="remindersEnabled"/);
  assert.match(html, /name="scheduleUpdatesEnabled"/);
  assert.match(html, /name="newMemberAdminEnabled"/);
  assert.match(html, /name="draftPickChannel" value="email"/);
  assert.match(html, /name="draftPickChannel" value="sms"/);
  assert.match(html, /name="draftPickChannel" value="both"/);
  assert.match(html, /name="draftPickChannel" value="off"/);
  assert.match(html, /id="notificationSmsAvailability"/);
  assert.match(html, /name="smsConsent"/);
  assert.match(html, /STOP opts you out[^<]*After START, organizer clearance and explicit re-consent are required/i);
  assert.doesNotMatch(html, /START to resume/i);
  assert.match(html, /id="notificationPhone"/);
  assert.match(html, /id="notificationPhoneOtp"/);
  assert.match(portal, /saveNotificationPreferences/);
  assert.match(portal, /requestNotificationPhoneVerification/);
  assert.match(portal, /confirmNotificationPhoneVerification/);
  assert.match(portal, /playerData\.notificationPreferences/);
  assert.match(portal, /sms_rollout_available/);
  assert.match(portal, /smsChannels[\s\S]{0,300}\.disabled/);
  assert.match(supabase, /rpc\('get_notification_preferences'/);
  assert.match(supabase, /rpc\('save_notification_preferences'/);
  assert.match(supabase, /auth\.updateUser\(\{ phone/);
  assert.match(supabase, /auth\.verifyOtp/);
  assert.doesNotMatch(supabase, /from\('notification_preferences'\)\.upsert/);
  assert.doesNotMatch(supabase, /from\('notification_(?:jobs|deliveries)'\)/);
  assert.match(html, /portal\.css\?v=draft-notifications-1/);
  assert.match(html, /src\/portal\.js\?v=draft-notifications-1/);
  assert.match(portal, /supabase\.js\?v=draft-notifications-1/);
});
