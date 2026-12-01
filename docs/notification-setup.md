# Hereford Cup notification setup

Email sends through a dedicated free Gmail account by Google Apps Script. Draft-pick SMS is dispatched server-side through a Twilio Messaging Service and remains disabled unless `NOTIFICATION_SMS_ENABLED=true`. It does not require a Gmail app password or 2-Step Verification. Google currently limits consumer Apps Script accounts to 100 email recipients per day.

## Architecture

1. Migration `017_member_email_notifications.sql` creates member preferences, logical notification jobs, per-recipient delivery tracking, and database triggers. Migration `018_membership_approval.sql` changes the new-member trigger to queue an approval request when an ordinary account receives a pending membership.
2. Approval-request jobs resolve every current active tournament administrator when the worker claims the job. No administrator address is hard-coded.
3. Existing and future matches and itinerary activities receive reminder jobs scheduled 12 hours before `starts_at`.
4. Material schedule changes and cancellations enqueue immediate jobs.
5. The `process-notifications` Edge Function claims due deliveries with the service role and resolves each recipient address from Supabase Auth. Addresses are never stored in public notification tables or returned to the browser.
6. A one-minute Apps Script trigger dispatches any eligible SMS independently, then securely claims email messages, sends them with `MailApp`, and acknowledges each result.
7. Migration `059_draft_pick_notification_channels.sql` atomically queues one targeted job per successful captain pick, defaults existing members to email, expands Email/Text/Both into channel-pinned deliveries, and does not backfill old picks.
8. `twilio-webhooks` validates Twilio signatures and records provider acceptance, delivery, failure, and opt-out status. Only `delivered` sets `delivered_at`.

## Required server configuration

Apply migrations `017_member_email_notifications.sql`, `018_membership_approval.sql`, and forward-only `059_draft_pick_notification_channels.sql` in order before deploying browser assets that use notification channels.

Deploy both `supabase/functions/process-notifications/index.ts` and `supabase/functions/twilio-webhooks/index.ts` with JWT verification disabled. Each function performs its own authentication; `supabase/config.toml` records this setting.

Configure these Supabase Edge Function secrets without putting their values in source control, SQL, browser code, logs, or chat:

- `SUPABASE_SERVICE_ROLE_KEY`
- `NOTIFICATION_WORKER_SECRET` — a random value of at least 32 characters
- `NOTIFICATION_SMS_ENABLED` — keep `false` until every SMS rollout gate passes
- `NOTIFICATION_SMS_ALLOWED_USER_IDS` — comma-separated controlled user UUIDs; use `*` only for an explicitly approved roster-wide rollout
- `NOTIFICATION_SMS_NOT_BEFORE` — a valid ISO timestamp; jobs created before this cutover are failed without contacting Twilio, even if expanded later
- `TWILIO_ACCOUNT_SID`
- `TWILIO_API_KEY_SID` and `TWILIO_API_KEY_SECRET` — a restricted server-side API key
- `TWILIO_MESSAGING_SERVICE_SID` — with Advanced Opt-Out configured for STOP/START
- `TWILIO_AUTH_TOKEN` — used only to validate webhook signatures
- `TWILIO_STATUS_CALLBACK_URL` — exactly `${SUPABASE_URL}/functions/v1/twilio-webhooks`; no trailing slash, raw `?` or `#`, query, fragment, alternate host, or alternate path is accepted

`SUPABASE_URL` is supplied automatically by Supabase.

## Supabase Auth phone verification

Outbound Twilio credentials do not configure phone ownership verification. In Supabase Dashboard → Authentication → Providers → Phone, enable and configure a supported phone provider and its SMS credentials. Configure the OTP template, expiry, and rate limits, then prove `auth.updateUser({ phone })` and `verifyOtp({ phone, token, type: 'phone_change' })` with the one controlled account before exposing Text or Both. Keep the phone provider disabled in the portal until that OTP path works; never treat a manually entered number as verified.

The browser receives only verified/masked state. It cannot write SMS consent fields, clear provider suppressions, or bypass the server-side kill switch and rollout gates.

## Google Apps Script setup

1. While signed in to the dedicated sender Gmail account, create a standalone project at `https://script.google.com/` named `Hereford Cup Notifications`.
2. Replace the starter script with the reviewed `google-apps-script/notification-worker.gs` worker.
3. Before enabling SMS, confirm the reviewed Google Apps Script worker is updated in Apps Script and verified to call `dispatch_sms` before the email `claim` action. An older deployed script is a release blocker even when the repository copy is correct.
4. In Project Settings → Script properties, add:
   - `SUPABASE_NOTIFICATION_FUNCTION_URL` = the deployed `process-notifications` function URL
   - `NOTIFICATION_WORKER_SECRET` = the same protected value configured in Supabase
5. Select `installNotificationTrigger` and click Run.
6. The Gmail account owner must personally review and approve Google's permission screen. The script needs permission to call the Edge Function and send Hereford Cup email.
7. Verify the Triggers page shows `runNotificationWorker` on a one-minute time trigger, then run it once with SMS disabled and confirm email claiming still follows the coordinated pause call.

Do not deploy the script as a public web app. It runs only as an owner-authorized time trigger.

## Controlled production test

Do not test by emailing the roster. In the Supabase SQL editor:

1. Insert one `notification_jobs` row with `status = 'expanded'` and a unique test idempotency key.
2. Insert one `notification_deliveries` row for the designated administrator's existing Supabase user ID.
3. Run `runNotificationWorker` once from Apps Script.
4. Verify exactly one Gmail message arrived at the controlled recipient.
5. Read back the exact delivery row and confirm `status = 'sent'`, `attempt_count = 1`, `sent_at is not null`, and `last_error is null`.
6. Delete only the controlled test job; its delivery cascades. Never delete live delivery history.

Then validate one job of each email type in a non-roster test path: new member, reminder boundary, schedule change, and cancellation. Confirm idempotency by rerunning the worker and observing no duplicate email.

## Controlled SMS rollout

Do not enable roster-wide SMS based on an API `2xx`, `queued`, or `sent` response. Those prove provider acceptance, not handset delivery.

1. Complete sender registration and configure the Messaging Service, its Advanced Opt-Out STOP/START behavior, and the exact callback URL.
2. Configure the private database rollout with the service-only `configure_notification_sms_rollout(enabled, allow_all, allowed_user_ids)` RPC. Keep it disabled by default; enable either an explicit private user allowlist or an explicitly approved allow-all, never an implicit roster rollout. The browser receives only `sms_rollout_available`, not the allowlist.
3. Set the Edge `NOTIFICATION_SMS_ALLOWED_USER_IDS` to the same controlled scope and set `NOTIFICATION_SMS_NOT_BEFORE` to the approved test cutover. Database rollout eligibility and the Edge allowlist must both be configured; neither replaces the other. This prevents roster sends and prevents an old allowed-user backlog from flushing.
4. Verify that controlled user's phone through the Supabase Auth OTP flow and save explicit transactional-SMS consent through the portal.
5. Confirm the authenticated `health` action reports `ready: true`, `emailReady: true`, `smsConfigured: true`, and `smsEnabled: false` before changing the kill switch. If SMS is enabled with any missing Twilio, callback-authentication, allowlist, or cutover setting, `ready` must be false and deployment readiness must fail.
6. Confirm the reviewed Google Apps Script worker has been updated and verified, then set `NOTIFICATION_SMS_ENABLED=true` only for the controlled test window and run one draft-pick delivery.
7. Require all three proofs: Twilio reports `delivered`, the exact database delivery has `status='delivered'` and `delivered_at is not null`, and the designated handset received the text.
8. Re-run the worker and confirm no second Twilio message was created. Treat timeout-after-transmission as `unknown`; reconcile it manually rather than retrying.
9. Ending the controlled test requires both controls off: set `NOTIFICATION_SMS_ENABLED=false`, invoke `dispatch_sms` once so the Edge worker calls the service-only pause RPC, and explicitly verify `configure_notification_sms_rollout(false, false, '{}'::uuid[])` has left database availability off. Do not leave database SMS availability enabled. Error `21610` durably suppresses the exact normalized destination used for that delivery across users, profile recreation, tournaments, and later confirmation timestamps; error `21614` fails or suppresses only that delivery and is not STOP.

Actual provider delivery and handset receipt proof remain external to source and credential-free tests.

## Operational START clearance

A same-phone STOP remains blocked through re-verification, profile recreation, or cross-account reuse. STOP opts the handset out; START alone does not resume Hereford Cup texts. After Twilio records an explicit START for the same handset, an organizer using the service role must call `clear_sms_suppression_after_provider_start(phone_e164)` with that exact normalized E.164 destination. The member must then explicitly re-consent in the portal. Do not expose this clearance RPC to the browser, do not return the phone from browser RPCs, and do not clear suppression from a preference save.

## Operational behavior

- Missing preference rows default to all email categories enabled.
- Members can change settings under Portal → More → Notifications.
- New-member alerts apply only to active tournament administrators.
- Reminder and schedule messages apply only to active tournament members.
- Failed sends retry with backoff up to five attempts.
- Processing claims become retryable after 15 minutes.
- Apps Script remembers recently sent delivery IDs before acknowledgement to reduce duplicates if acknowledgement fails.
- If the Gmail daily quota is exhausted, the worker claims nothing until quota is available again.

To stop SMS immediately without stopping email, set `NOTIFICATION_SMS_ENABLED=false` and run the worker once; `dispatch_sms` calls `pause_notification_sms_rollout()` before the Apps Script proceeds to email claim, suppressing pending SMS and creating channel-unique email fallbacks. Verify the masked portal RPC reports SMS unavailable. To stop all notification sending, delete the Apps Script time trigger or run `removeNotificationTrigger`; queued jobs and delivery history remain intact.
