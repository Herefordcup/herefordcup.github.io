import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import {
  canonicalTwilioCallbackUrl,
  environmentSnapshot,
  evaluateHealth,
  parseSmsRollout,
  smsDeliveryEligibility,
} from '../_shared/notification-config.ts';

const jsonHeaders = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: jsonHeaders });
}

export function timingSafeEqual(left: string, right: string) {
  const encoder = new TextEncoder();
  const leftBytes = encoder.encode(left);
  const rightBytes = encoder.encode(right);
  let mismatch = leftBytes.length ^ rightBytes.length;
  const length = Math.max(leftBytes.length, rightBytes.length);
  for (let index = 0; index < length; index += 1) {
    mismatch |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0);
  }
  return mismatch === 0;
}

function twilioSettings(supabaseUrl: string) {
  const accountSid = Deno.env.get('TWILIO_ACCOUNT_SID') ?? '';
  const apiKeySid = Deno.env.get('TWILIO_API_KEY_SID') ?? '';
  const apiKeySecret = Deno.env.get('TWILIO_API_KEY_SECRET') ?? '';
  const messagingServiceSid = Deno.env.get('TWILIO_MESSAGING_SERVICE_SID') ?? '';
  const callbackUrl = Deno.env.get('TWILIO_STATUS_CALLBACK_URL') ?? '';
  const authToken = Deno.env.get('TWILIO_AUTH_TOKEN') ?? '';
  let canonicalCallbackUrl = '';
  try {
    canonicalCallbackUrl = canonicalTwilioCallbackUrl(supabaseUrl, callbackUrl);
  } catch {
    canonicalCallbackUrl = '';
  }
  return {
    accountSid, apiKeySid, apiKeySecret, messagingServiceSid, callbackUrl: canonicalCallbackUrl,
    configured: Boolean(accountSid && apiKeySid && apiKeySecret && messagingServiceSid && authToken && canonicalCallbackUrl),
  };
}

function normalizeE164(value: unknown) {
  const normalized = String(value ?? '').replace(/[\s().-]/g, '');
  return /^\+[1-9]\d{1,14}$/.test(normalized) ? normalized : '';
}

Deno.serve(async request => {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const workerSecret = Deno.env.get('NOTIFICATION_WORKER_SECRET') ?? '';
  const suppliedSecret = request.headers.get('x-notification-secret') ?? '';
  if (!workerSecret || !timingSafeEqual(workerSecret, suppliedSecret)) {
    return json({ error: 'Unauthorized' }, 401);
  }

  let input: Record<string, unknown>;
  try {
    input = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const environment = environmentSnapshot();
  const health = evaluateHealth(environment);
  const smsEnabled = health.smsEnabled;
  const twilio = twilioSettings(supabaseUrl);
  if (input.action === 'health') {
    return json(health);
  }
  if (!supabaseUrl || !serviceRoleKey) return json({ error: 'Server configuration incomplete' }, 500);

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  if (input.action === 'claim') {
    const requestedLimit = Number(input.limit ?? 20);
    const limit = Number.isInteger(requestedLimit) ? Math.min(50, Math.max(1, requestedLimit)) : 20;
    const { data: deliveries, error: claimError } = await supabase.rpc('claim_notification_deliveries', {
      target_limit: limit,
    });
    if (claimError) return json({ error: 'Unable to claim notifications' }, 500);

    const messages = [];
    const rejected = [];
    for (const delivery of deliveries ?? []) {
      const { data, error } = await supabase.auth.admin.getUserById(delivery.recipient_user_id);
      const recipient = data?.user?.email?.trim();
      if (error || !recipient) {
        rejected.push({
          delivery_id: delivery.delivery_id,
          status: 'failed',
          error: 'Recipient account has no deliverable email address',
        });
        continue;
      }
      messages.push({
        delivery_id: delivery.delivery_id,
        to: recipient,
        subject: delivery.subject,
        body: delivery.body,
      });
    }

    if (rejected.length) {
      const { error: rejectError } = await supabase.rpc('complete_notification_deliveries', {
        delivery_results: rejected,
      });
      if (rejectError) return json({ error: 'Unable to record rejected notifications' }, 500);
    }
    return json({ messages });
  }

  if (input.action === 'complete') {
    const results = input.results;
    if (!Array.isArray(results) || results.length > 50) {
      return json({ error: 'Results must be an array of at most 50 items' }, 400);
    }
    if (results.some(result =>
      !result || typeof result !== 'object'
      || !UUID_PATTERN.test(String(result.delivery_id ?? ''))
      || !['sent', 'failed'].includes(String(result.status ?? ''))
    )) {
      return json({ error: 'Each result requires a valid delivery ID and status' }, 400);
    }
    const sanitizedResults = results.map(result => ({
      delivery_id: String(result?.delivery_id ?? ''),
      status: String(result?.status),
      error: String(result?.error ?? '').slice(0, 500),
    }));
    const { error } = await supabase.rpc('complete_notification_deliveries', {
      delivery_results: sanitizedResults,
    });
    if (error) return json({ error: 'Unable to complete notifications' }, 500);
    return json({ completed: sanitizedResults.length });
  }

  if (input.action === 'dispatch_sms') {
    if (!smsEnabled) {
      const { error } = await supabase.rpc('pause_notification_sms_rollout');
      if (error) return json({ error: 'Unable to coordinate the SMS kill switch with database rollout' }, 500);
      return json({ sms: { enabled: false, dispatched: 0, reason: 'disabled' } });
    }
    if (!health.smsReady || !twilio.configured) return json({ error: 'SMS provider or rollout configuration incomplete' }, 503);
    const rollout = parseSmsRollout(
      environment.NOTIFICATION_SMS_ALLOWED_USER_IDS ?? '',
      environment.NOTIFICATION_SMS_NOT_BEFORE ?? '',
    );
    const requestedLimit = Number(input.limit ?? 20);
    const limit = Number.isInteger(requestedLimit) ? Math.min(50, Math.max(1, requestedLimit)) : 20;
    const { data: deliveries, error: claimError } = await supabase.rpc('claim_sms_notification_deliveries', { target_limit: limit });
    if (claimError) return json({ error: 'Unable to claim SMS notifications' }, 500);

    const rolloutRejected: Array<Record<string, string>> = [];
    const eligibleDeliveries = [];
    for (const delivery of deliveries ?? []) {
      const eligibility = smsDeliveryEligibility(
        rollout,
        String(delivery.recipient_user_id ?? ''),
        String(delivery.job_created_at ?? ''),
      );
      if (!eligibility.allowed) {
        const { error: fallbackError } = await supabase.rpc('authorize_sms_notification_delivery', {
          target_delivery_id: delivery.delivery_id,
          target_dispatch_token: delivery.dispatch_token,
          target_phone_e164: '',
          target_phone_confirmed_at: null,
        });
        if (fallbackError) return json({ error: 'Unable to create email fallback outside the Edge SMS rollout' }, 500);
        rolloutRejected.push({
          delivery_id: String(delivery.delivery_id),
          status: 'failed',
          error: eligibility.reason ?? 'SMS delivery is outside the controlled rollout',
        });
      } else {
        eligibleDeliveries.push(delivery);
      }
    }
    if (rolloutRejected.length) {
      const { error } = await supabase.rpc('complete_sms_notification_deliveries', { delivery_results: rolloutRejected });
      if (error) return json({ error: 'Unable to suppress SMS outside the controlled rollout' }, 500);
    }

    const dispatchResults: Array<Record<string, string>> = [];
    for (const delivery of eligibleDeliveries) {
      const { data, error } = await supabase.auth.admin.getUserById(delivery.recipient_user_id);
      const recipient = normalizeE164(data?.user?.phone);
      const phoneConfirmedAt = data?.user?.phone_confirmed_at;
      if (error || !recipient || !phoneConfirmedAt) {
        const { error: fallbackError } = await supabase.rpc('authorize_sms_notification_delivery', {
          target_delivery_id: delivery.delivery_id,
          target_dispatch_token: delivery.dispatch_token,
          target_phone_e164: recipient,
          target_phone_confirmed_at: phoneConfirmedAt ?? null,
        });
        if (fallbackError) return json({ error: 'Unable to create email fallback for revoked phone authorization' }, 500);
        dispatchResults.push({ delivery_id: delivery.delivery_id, status: 'failed', error: 'Recipient account has no verified phone' });
        continue;
      }
      const form = new URLSearchParams({
        To: recipient, MessagingServiceSid: twilio.messagingServiceSid,
        Body: String(delivery.body ?? '').slice(0, 320),
        StatusCallback: `${twilio.callbackUrl}?delivery_id=${encodeURIComponent(delivery.delivery_id)}`,
      });
      const { data: authorized, error: authorizationError } = await supabase.rpc('authorize_sms_notification_delivery', {
        target_delivery_id: delivery.delivery_id,
        target_dispatch_token: delivery.dispatch_token,
        target_phone_e164: recipient,
        target_phone_confirmed_at: phoneConfirmedAt,
      });
      if (authorizationError) return json({ error: 'Unable to authorize SMS immediately before dispatch' }, 500);
      if (!authorized) {
        dispatchResults.push({ delivery_id: delivery.delivery_id, status: 'failed', error: 'SMS authorization was revoked before dispatch' });
        continue;
      }
      try {
        const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(twilio.accountSid)}/Messages.json`, {
          method: 'POST',
          headers: {
            Authorization: `Basic ${btoa(`${twilio.apiKeySid}:${twilio.apiKeySecret}`)}`,
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          },
          body: form,
          signal: AbortSignal.timeout(10_000),
        });
        const provider = await response.json().catch(() => ({}));
        if (!response.ok || !provider.sid) dispatchResults.push({ delivery_id: delivery.delivery_id, status: 'failed', provider_status: String(provider.status ?? ''), error_code: String(provider.code ?? ''), error: `SMS provider rejected request (${response.status})` });
        else dispatchResults.push({ delivery_id: delivery.delivery_id, status: 'accepted', provider_message_sid: String(provider.sid), provider_status: String(provider.status ?? 'accepted') });
      } catch {
        dispatchResults.push({ delivery_id: delivery.delivery_id, status: 'unknown', error: 'SMS dispatch outcome unknown; manual reconciliation required' });
      }
    }
    if (dispatchResults.length) {
      const { error } = await supabase.rpc('complete_sms_notification_deliveries', { delivery_results: dispatchResults });
      if (error) return json({ error: 'Unable to record SMS dispatch results' }, 500);
    }
    const results = [...rolloutRejected, ...dispatchResults];
    return json({ sms: {
      enabled: true,
      dispatched: results.filter(result => result.status === 'accepted').length,
      failed: results.filter(result => result.status === 'failed').length,
      unknown: results.filter(result => result.status === 'unknown').length,
    } });
  }

  return json({ error: 'Unsupported action' }, 400);
});
