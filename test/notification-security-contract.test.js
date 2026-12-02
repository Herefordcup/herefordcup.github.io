import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';

const root=new URL('../',import.meta.url);
const read=path=>readFile(new URL(path,root),'utf8');
async function runtime(folder){
  const files=(await readdir(new URL(folder,root))).filter(f=>f.endsWith('.ts')&&!/(?:_test|\.test|\.deno)\.ts$/.test(f));
  return (await Promise.all(files.map(f=>read(folder+'/'+f)))).join('\n');
}

test('current production notification code has no text provider, phone verifier, or outgoing SMS claim even if old settings exist',async()=>{
  const [worker,shared,retired,gmail,lock]=await Promise.all([
    runtime('supabase/functions/process-notifications'),runtime('supabase/functions/_shared'),
    runtime('supabase/functions/twilio-webhooks'),read('google-apps-script/notification-worker.gs'),read('deno.lock'),
  ]);
  const current=[worker,shared,retired,gmail].join('\n');
  assert.doesNotMatch(current,/api\.twilio\.com|npm:twilio|TWILIO_[A-Z_]+|NOTIFICATION_SMS_[A-Z_]+|claim_sms_notification_deliveries|authorize_sms_notification_delivery|record_sms_delivery_status/i);
  assert.doesNotMatch(gmail,/dispatch_sms|pause_notification_sms_rollout/i);
  assert.doesNotMatch(lock,/npm:twilio@|"twilio@/);
  assert.match(retired,/\b410\b/);assert.doesNotMatch(retired,/request\.text|formData\(|\.rpc\(|console\.(?:log|info|debug)|Deno\.env\.get/);
});

test('readiness and publication require authenticated email health, not a texting provider',async()=>{
  const [production,readiness]=await Promise.all([read('.github/workflows/production.yml'),read('.github/workflows/deployment-readiness.yml')]);
  for(const workflow of [production,readiness]){
    assert.match(workflow,/if\(!h\.ready\|\|!h\.emailReady\)process\.exit\(1\)/);
    assert.doesNotMatch(workflow,/TWILIO_(?:ACCOUNT|AUTH|API|MESSAGING)|NOTIFICATION_SMS_[A-Z_]+/);
  }
});

test('retired phone-specific styles are gone; the operator guide requires only the existing email worker',async()=>{
  const [css,docs]=await Promise.all([read('portal.css'),read('docs/notification-setup.md')]);
  assert.doesNotMatch(css,/notification-phone-controls|notification-channel-grid|notification-consent/);
  assert.match(docs,/Draft pick emails/);
  assert.match(docs,/NOTIFICATION_WORKER_SECRET/);
  assert.match(docs,/runNotificationWorker/);
  assert.doesNotMatch(docs,/NOTIFICATION_SMS_ENABLED=true|configure_notification_sms_rollout\(true|TWILIO_AUTH_TOKEN|Enable phone authentication/i);
});
