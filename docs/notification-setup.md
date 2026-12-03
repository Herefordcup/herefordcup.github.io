# Hereford Cup email notifications

Members manage their email under **Portal → More → Notifications**. **Draft pick emails** covers your own pick and, if you captain a side, your final team roster. Uncheck it and select **Save notification settings** to opt out. Saving does not send a test message. Reminders, schedule changes and administrator new-member alerts are independent.

The sender is the existing dedicated Gmail account, using Google Apps Script `MailApp`. No paid messaging service, phone number, verification code or Gmail app password is required. Google lists a consumer Apps Script quota of **100 email recipients per day** ([current quotas](https://developers.google.com/apps-script/guides/services/quotas)). This is a recipient limit shared by the account, not unlimited delivery.

## What gets sent

- A successful captain pick creates one job for the selected golfer, not the roster. A retry or reopening the draft does not create another alert for that pick. Old picks are not replayed.
- When the last golfer is picked, each captain gets a different email from the player welcome: **Captain, here’s your Team Blue roster** (or White). It lists their own active team as it stood at the final pick, not the other side. The two captains receive separate messages, not a group email. The existing email sender handles these on its normal run. Starting the draft, replacing presets, and closing early do not send a captain recap; installation does not replay a past draft.
- Active members can receive match and activity reminders 12 hours before the start, and notices for material schedule changes and cancellations.
- A pending membership request notifies eligible active administrators of the same tournament. The recipients are not hard-coded.
- Recipient addresses are resolved from Supabase Auth only by the protected email processor. Do not copy addresses into public tables, browser code, logs, screenshots or issues.

## Upgrading the existing sender

Keep the current Gmail account, Apps Script project, time trigger and worker secret. Apply the repository's migrations in order, including `060_email_only_notifications.sql`; do not rerun or edit the already deployed `059` migration. **Email** and **Both** keep draft emails; **Off** and **Text only** do not receive draft emails unless the member turns them on. Members without a saved choice keep the existing email default. Other email preferences are unchanged. Retiring texting does not delete Supabase Auth phone numbers or resend old alerts.

The protected production workflow applies migrations, replaces the retired `twilio-webhooks` endpoint with a static HTTP 410, deploys `process-notifications`, checks email health, and then publishes the portal. The retired endpoint does not read or process callback data. No provider settings are required. The former worker's authenticated `dispatch_sms` request is a no-op so its next email claim still works. The current worker skips that extra request. Changing the repository does not replace code inside Apps Script; update only the dedicated **Hereford Cup Notifications** project when convenient, not a separate **Untitled project**. Leave the existing trigger in place.

If the previous SMS sender was ever enabled, pause its time trigger and let any in-flight execution finish before cutover. Do not use the old database pause command to drain it: that version can create email fallbacks. If the upgrade reports a busy lock, wait for the worker and retry the deployment instead of forcing the migration. Restore one email trigger after deployment if you paused it. Already accepted provider requests cannot be recalled.

## Setting up a new sender only

1. Deploy the reviewed `process-notifications` Edge Function. It authenticates requests via `x-notification-secret`; `supabase/config.toml` disables gateway JWT verification for this worker. `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` belong in the trusted function runtime, never in the browser or Apps Script.
2. Configure `NOTIFICATION_WORKER_SECRET` privately in Supabase and in the GitHub `production` environment for the protected health check. For a new installation, use a random value of at least 32 characters. Use the same value in the sender's Script Properties. Do not print or paste the value into chat, screenshots or source control. Health and production readiness do not send mail.
3. Sign in to Apps Script as the intended sender. Put the reviewed `google-apps-script/notification-worker.gs` in a standalone project named **Hereford Cup Notifications**. In **Project Settings → Script properties**, set `SUPABASE_NOTIFICATION_FUNCTION_URL` to the canonical function URL and `NOTIFICATION_WORKER_SECRET` to the matching value. Leave `SENT_DELIVERY_IDS` alone; it prevents repeats after delayed acknowledgements.
4. If there is no existing trigger, run `installNotificationTrigger` once and personally review Google's permission prompt. Verify **Triggers** lists **one** time-driven `runNotificationWorker`, every minute. Do not deploy the script as a public web app. To stop sending, remove that trigger or use `removeNotificationTrigger`; queued history remains.

## Checking delivery safely

Use the disposable competition journey and offline worker tests before release. They verify who would receive a draft alert without contacting a mailbox. A green health check, a queued row, and an email in a recipient's inbox are three different things.

If a live delivery test is separately approved, agree on one controlled recipient and one labeled test message. Do not edit the live schedule, make a real draft pick, send to the roster, or manually drain the general worker queue. Use a single targeted email delivery and its unique test ID, let the existing trigger process it, then verify both that same row (`sent`, `sent_at` populated) and receipt in the intended inbox. If receipt is uncertain, check the original delivery before trying again.

The worker checks the remaining quota before claiming, so pending mail waits when the quota is zero. A script lock prevents overlapping runs; saved recent delivery IDs reduce duplicates if acknowledgement fails. Failed deliveries retry with backoff up to five attempts. A stale processing claim may be retried after 15 minutes. A message already handed to a provider cannot be recalled.
