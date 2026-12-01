import assert from 'node:assert/strict';
import {
  canonicalTwilioCallbackUrl,
  evaluateHealth,
  parseSmsRollout,
  smsDeliveryEligibility,
} from './notification-config.ts';

const uuid='11111111-1111-4111-8111-111111111111';
const complete={
  NOTIFICATION_WORKER_SECRET:'secret',SUPABASE_URL:'https://project.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'service',
  NOTIFICATION_SMS_ENABLED:'true',TWILIO_ACCOUNT_SID:'AC123',TWILIO_API_KEY_SID:'SK123',
  TWILIO_API_KEY_SECRET:'key',TWILIO_MESSAGING_SERVICE_SID:'MG123',TWILIO_AUTH_TOKEN:'auth',
  TWILIO_STATUS_CALLBACK_URL:'https://project.supabase.co/functions/v1/twilio-webhooks',
  NOTIFICATION_SMS_ALLOWED_USER_IDS:uuid,NOTIFICATION_SMS_NOT_BEFORE:'2026-12-01T12:00:00Z',
};

Deno.test('SMS-enabled health fails closed for every incomplete rollout dependency',()=>{
  assert.deepEqual(evaluateHealth(complete),{ready:true,emailReady:true,smsEnabled:true,smsConfigured:true,smsReady:true});
  for(const key of ['TWILIO_AUTH_TOKEN','NOTIFICATION_SMS_ALLOWED_USER_IDS','NOTIFICATION_SMS_NOT_BEFORE']){
    assert.deepEqual(evaluateHealth({...complete,[key]:''}).ready,false,key);
  }
  assert.deepEqual(evaluateHealth({...complete,NOTIFICATION_SMS_ENABLED:'false'}).ready,true);
});

Deno.test('rollout parser accepts UUID rosters or explicit wildcard and rejects malformed values',()=>{
  assert.deepEqual(parseSmsRollout(uuid,'2026-12-01T12:00:00Z').allowAll,false);
  assert.deepEqual(parseSmsRollout('*','2026-12-01T12:00:00Z').allowAll,true);
  assert.throws(()=>parseSmsRollout(`${uuid},*`,'2026-12-01T12:00:00Z'));
  assert.throws(()=>parseSmsRollout('not-a-uuid','2026-12-01T12:00:00Z'));
  assert.throws(()=>parseSmsRollout(uuid,'not-a-date'));
  assert.throws(()=>parseSmsRollout(uuid,'2026-02-30T12:00:00Z'));
});

Deno.test('allowlist and cutover block roster recipients and stale allowed-user backlog',()=>{
  const rollout=parseSmsRollout(uuid,'2026-12-01T12:00:00Z');
  assert.deepEqual(smsDeliveryEligibility(rollout,uuid,'2026-12-01T12:00:00Z'),{allowed:true});
  assert.deepEqual(smsDeliveryEligibility(rollout,'22222222-2222-4222-8222-222222222222','2026-12-01T12:00:01Z').allowed,false);
  assert.deepEqual(smsDeliveryEligibility(rollout,uuid,'2026-12-01T11:59:59Z').allowed,false);
});

Deno.test('Twilio callback must exactly match the canonical Supabase function URL',()=>{
  const base='https://project.supabase.co';
  const canonical=`${base}/functions/v1/twilio-webhooks`;
  assert.equal(canonicalTwilioCallbackUrl(base,canonical),canonical);
  for(const malformed of [
    `${canonical}/`,`${canonical}?`,`${canonical}#`,`${canonical}?delivery_id=x`,`${canonical}#fragment`,
    'https://other.supabase.co/functions/v1/twilio-webhooks',
    `${base}/functions/v1/process-notifications`,
  ]) assert.throws(()=>canonicalTwilioCallbackUrl(base,malformed),Error,malformed);
  for(const invalidBase of [
    `${base}/`,`${base}?`,`${base}#`,'http://project.supabase.co',`${base}/rest/v1`,
  ]) assert.throws(()=>canonicalTwilioCallbackUrl(invalidBase,canonical),Error,invalidBase);
});
