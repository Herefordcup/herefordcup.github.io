import twilio from 'npm:twilio@5.10.4';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { canonicalTwilioCallbackUrl } from '../_shared/notification-config.ts';
import { parseTwilioCallback } from './callback-validation.ts';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const { validateRequest } = twilio;

function response(body: Record<string, unknown>, status: number) {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

Deno.serve(async request => {
  if (request.method !== 'POST') return response({ error: 'Method not allowed' }, 405);
  const signature = request.headers.get('x-twilio-signature') ?? '';
  const authToken = Deno.env.get('TWILIO_AUTH_TOKEN') ?? '';
  const callbackBase = Deno.env.get('TWILIO_STATUS_CALLBACK_URL') ?? '';
  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  let canonicalCallback = '';
  try {
    canonicalCallback = canonicalTwilioCallbackUrl(supabaseUrl, callbackBase);
  } catch {
    canonicalCallback = '';
  }
  const requestUrl = new URL(request.url);
  const deliveryId = requestUrl.searchParams.get('delivery_id') ?? '';
  if (!authToken || !canonicalCallback || !serviceRoleKey) return response({ error: 'Server configuration incomplete' }, 503);
  if (`${requestUrl.origin}${requestUrl.pathname}` !== canonicalCallback
    || requestUrl.searchParams.size !== 1) return response({ error: 'Invalid callback URL' }, 400);
  if (!UUID_PATTERN.test(deliveryId)) return response({ error: 'Invalid delivery reference' }, 400);

  const form = await request.formData();
  const parameters: Record<string, string> = {};
  for (const [key, value] of form.entries()) {
    if (typeof value === 'string') parameters[key] = value;
  }
  const signedUrl = `${canonicalCallback}?delivery_id=${encodeURIComponent(deliveryId)}`;
  if (!validateRequest(authToken, signature, signedUrl, parameters)) return response({ error: 'Invalid provider signature' }, 403);

  let callback;
  try {
    callback = parseTwilioCallback(parameters);
  } catch {
    return response({ error: 'Invalid callback body' }, 400);
  }
  const supabase = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error } = await supabase.rpc('record_sms_delivery_status', {
    target_delivery_id: deliveryId,
    target_provider_message_sid: callback.messageSid,
    target_provider_status: callback.messageStatus,
    target_error_code: callback.errorCode,
  });
  if (error) return response({ error: 'Unable to record provider status' }, 500);
  return response({}, 204);
});
