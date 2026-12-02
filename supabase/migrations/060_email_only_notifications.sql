-- Retire draft texting without sending or replaying any notifications.
begin;
-- Fence workers and preference writers before inspecting queued work. If busy, retry this
-- whole transaction after the worker finishes; never invoke 059's pause/fallback to drain it.
lock table private.notification_sms_rollout_config, public.notification_jobs,
  public.notification_deliveries, public.notification_preferences in access exclusive mode nowait;

update private.notification_sms_rollout_config set sms_enabled = false, allow_all = false, updated_at = clock_timestamp()
where sms_enabled or allow_all;
alter table private.notification_sms_rollout_config drop constraint if exists notification_sms_retired;
alter table private.notification_sms_rollout_config add constraint notification_sms_retired check (not sms_enabled and not allow_all);

-- Only retire queued work. Do not equate processing/authorization with a failed send.
update public.notification_deliveries d set status = case when d.attempt_count = 0 and d.claimed_at is null
    and d.sent_at is null and d.delivered_at is null and d.provider_message_sid is null and d.provider_status is null
    and not exists (select 1 from private.notification_sms_dispatch_ledger l where l.delivery_id = d.id)
    then 'suppressed' else 'unknown' end,
  last_error = coalesce(d.last_error, 'Text notifications retired; no retry'), updated_at = clock_timestamp()
where d.channel = 'sms' and d.status = 'pending';
-- NOT VALID preserves historical SMS rows verbatim but rejects new SMS inserts and requeues.
alter table public.notification_deliveries drop constraint if exists notification_deliveries_email_only;
alter table public.notification_deliveries add constraint notification_deliveries_email_only check (channel = 'email') not valid;

-- Text alone was not an opt-in to email. Keep consent evidence and the last member edit intact.
update public.notification_preferences set draft_pick_channel = case draft_pick_channel when 'both' then 'email' else 'off' end
where draft_pick_channel in ('both', 'sms');
alter table public.notification_preferences drop constraint notification_preferences_draft_pick_channel_check;
alter table public.notification_preferences add constraint notification_preferences_draft_pick_channel_check
  check (draft_pick_channel in ('email', 'off'));

-- Some 059 fallbacks are already email rows. Never replay a revoked, misdirected or
-- unclaimed historical pick on a later opt-in. A worker holding mail may already have sent it.
with targets as (
  select j.id, j.recipient_user_id, j.status <> 'cancelled' and m.user_id is not null
    and coalesce(p.draft_pick_channel, 'email') = 'email' as eligible
  from public.notification_jobs j
  left join public.tournament_memberships m on m.tournament_id = j.tournament_id and m.user_id = j.recipient_user_id and m.status = 'active'
  left join public.notification_preferences p on p.tournament_id = j.tournament_id and p.user_id = j.recipient_user_id
  where j.notification_type = 'draft_pick'
), cancelled as (
  update public.notification_jobs j set status = 'cancelled' from targets t
  where j.id = t.id and j.status = 'queued' and not t.eligible
)
update public.notification_deliveries d set status = case when d.status = 'processing' or d.attempt_count > 0 then 'unknown' else 'suppressed' end,
  last_error = coalesce(d.last_error, 'Draft email no longer eligible; no retry'), updated_at = clock_timestamp()
from targets t where d.job_id = t.id and d.channel = 'email' and d.status in ('pending','processing')
  and (not t.eligible or t.recipient_user_id <> d.recipient_user_id);

create or replace function public.get_notification_preferences(target_tournament_id uuid)
returns jsonb language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare p record; channel text;
begin
  if auth.uid() is null or not public.has_tournament_access(target_tournament_id) then
    raise exception 'Tournament access required' using errcode = '42501';
  end if;
  select n.reminders_enabled, n.schedule_updates_enabled, n.new_member_admin_enabled, n.draft_pick_channel into p
    from public.notification_preferences n where n.tournament_id = target_tournament_id and n.user_id = auth.uid();
  channel := coalesce(p.draft_pick_channel, 'email');
  return jsonb_build_object('reminders_enabled', coalesce(p.reminders_enabled, true),
    'schedule_updates_enabled', coalesce(p.schedule_updates_enabled, true),
    'new_member_admin_enabled', coalesce(p.new_member_admin_enabled, true),
    'draft_pick_email_enabled', channel = 'email', 'draft_pick_channel', channel);
end; $$;

create or replace function public.save_email_notification_preferences(
  target_tournament_id uuid, target_reminders_enabled boolean, target_schedule_updates_enabled boolean,
  target_new_member_admin_enabled boolean, target_draft_pick_email_enabled boolean
) returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  if auth.uid() is null or not public.has_tournament_access(target_tournament_id) then
    raise exception 'Tournament access required' using errcode = '42501';
  end if;
  if target_draft_pick_email_enabled is null then raise exception 'Choose Email or Off for draft picks'; end if;
  insert into public.notification_preferences(tournament_id, user_id, reminders_enabled, schedule_updates_enabled,
    new_member_admin_enabled, draft_pick_channel, updated_at)
  values (target_tournament_id, auth.uid(), coalesce(target_reminders_enabled, false), coalesce(target_schedule_updates_enabled, false),
    coalesce(target_new_member_admin_enabled, false), case when target_draft_pick_email_enabled then 'email' else 'off' end, clock_timestamp())
  on conflict (tournament_id, user_id) do update set reminders_enabled = excluded.reminders_enabled,
    schedule_updates_enabled = excluded.schedule_updates_enabled, new_member_admin_enabled = excluded.new_member_admin_enabled,
    draft_pick_channel = excluded.draft_pick_channel, updated_at = excluded.updated_at;
  if not target_draft_pick_email_enabled then
    update public.notification_jobs set status = 'cancelled' where tournament_id = target_tournament_id
      and recipient_user_id = auth.uid() and notification_type = 'draft_pick' and status = 'queued';
    update public.notification_deliveries d set status = case when d.status = 'processing' or d.attempt_count > 0 then 'unknown' else 'suppressed' end,
      last_error = coalesce(d.last_error, 'Draft email disabled; no retry'), updated_at = clock_timestamp()
    from public.notification_jobs j where d.job_id = j.id and j.tournament_id = target_tournament_id and j.notification_type = 'draft_pick'
      and d.recipient_user_id = auth.uid() and d.channel = 'email' and d.status in ('pending','processing');
  end if;
  return public.get_notification_preferences(target_tournament_id);
end; $$;

-- Keep #67's argument names exactly: cached PostgREST calls may still send the unused consent flag.
create or replace function public.save_notification_preferences(
  target_tournament_id uuid, target_reminders_enabled boolean, target_schedule_updates_enabled boolean,
  target_new_member_admin_enabled boolean, target_draft_pick_channel text, target_sms_consent boolean
) returns jsonb language sql security definer set search_path = pg_catalog, public as $$
  select public.save_email_notification_preferences(target_tournament_id, target_reminders_enabled,
    target_schedule_updates_enabled, target_new_member_admin_enabled,
    case target_draft_pick_channel when 'email' then true when 'off' then false end)
$$;

-- CREATE OR REPLACE retains the old owner and ACLs; give the new routine that same durable owner.
do $$ declare native_owner name;
begin
  select pg_get_userbyid(proowner) into strict native_owner from pg_proc
    where oid = 'public.save_notification_preferences(uuid,boolean,boolean,boolean,text,boolean)'::regprocedure;
  if current_user <> native_owner then
    execute format('alter function public.save_email_notification_preferences(uuid,boolean,boolean,boolean,boolean) owner to %I', native_owner);
  end if;
end; $$;
revoke all on function public.save_email_notification_preferences(uuid,boolean,boolean,boolean,boolean) from public, anon, authenticated, service_role;
grant execute on function public.save_email_notification_preferences(uuid,boolean,boolean,boolean,boolean) to authenticated;

create or replace function public.expand_notification_jobs(target_limit integer)
returns void language plpgsql security definer set search_path = pg_catalog, public as $$
declare job public.notification_jobs%rowtype;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'Service role required'; end if;
  for job in select j.* from public.notification_jobs j where j.status = 'queued' and j.scheduled_for <= clock_timestamp()
    order by j.scheduled_for, j.created_at for update skip locked limit target_limit loop
    insert into public.notification_deliveries(job_id, recipient_user_id, channel)
    select job.id, m.user_id, 'email' from public.tournament_memberships m
    left join public.notification_preferences p on p.tournament_id = m.tournament_id and p.user_id = m.user_id
    where m.tournament_id = job.tournament_id and m.status = 'active' and case job.notification_type
      when 'draft_pick' then m.user_id = job.recipient_user_id and coalesce(p.draft_pick_channel, 'email') = 'email'
      when 'new_member' then m.role = 'admin' and m.user_id <> (job.payload->>'member_user_id')::uuid and coalesce(p.new_member_admin_enabled, true)
      when 'reminder' then coalesce(p.reminders_enabled, true)
      else coalesce(p.schedule_updates_enabled, true) end
    on conflict on constraint notification_delivery_recipient_channel_unique do nothing;
    update public.notification_jobs set status = 'expanded' where id = job.id;
  end loop;
end; $$;

-- Recheck a draft delivery at handoff, even if it was expanded earlier. Keep ordinary
-- email's bounded batch, 15-minute lease and five-attempt limit. Never retry SMS.
create or replace function public.claim_notification_deliveries(target_limit integer default 20)
returns table(delivery_id uuid, recipient_user_id uuid, subject text, body text)
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  if auth.role() is distinct from 'service_role' then raise exception 'Service role required'; end if;
  if target_limit is null or target_limit not between 1 and 50 then raise exception 'Claim limit must be between 1 and 50'; end if;
  -- A fifth claim still has its lease. Without an acknowledgement, its outcome is unknown, not a confirmed failure.
  update public.notification_deliveries set status = case when status = 'processing' then 'unknown' else 'failed' end,
    updated_at = clock_timestamp(), last_error = coalesce(last_error, 'Maximum delivery attempts reached')
    where channel = 'email' and attempt_count >= 5 and
      (status = 'pending' or (status = 'processing' and claimed_at < clock_timestamp() - interval '15 minutes'));
  perform public.expand_notification_jobs(target_limit);
  return query with candidates as (
    select d.id, (j.notification_type <> 'draft_pick' or (j.status = 'expanded' and d.recipient_user_id = j.recipient_user_id
      and m.user_id is not null and coalesce(p.draft_pick_channel, 'email') = 'email')) as eligible
    from public.notification_deliveries d join public.notification_jobs j on j.id = d.job_id
    left join public.tournament_memberships m on m.tournament_id = j.tournament_id and m.user_id = d.recipient_user_id and m.status = 'active'
    left join public.notification_preferences p on p.tournament_id = j.tournament_id and p.user_id = d.recipient_user_id
    where d.channel = 'email' and d.attempt_count < 5 and (
      (d.status = 'pending' and d.next_attempt_at <= clock_timestamp()) or
      (d.status = 'processing' and d.claimed_at < clock_timestamp() - interval '15 minutes'))
    order by case when d.status = 'processing' then d.claimed_at + interval '15 minutes' else d.next_attempt_at end, d.created_at
    for update of d skip locked limit target_limit
  ), decided as (
    update public.notification_deliveries d set status = case when c.eligible then 'processing'
      when d.status = 'processing' or d.attempt_count > 0 then 'unknown' else 'suppressed' end,
      attempt_count = d.attempt_count + c.eligible::integer, claimed_at = case when c.eligible then clock_timestamp() else d.claimed_at end,
      last_error = case when c.eligible then d.last_error else coalesce(d.last_error, 'Draft email no longer eligible; no retry') end,
      updated_at = clock_timestamp() from candidates c where d.id = c.id returning d.id, d.recipient_user_id, d.job_id, c.eligible
  ) select d.id, d.recipient_user_id, j.subject, j.body from decided d join public.notification_jobs j on j.id = d.job_id where d.eligible;
end; $$;

create or replace function public.complete_notification_deliveries(delivery_results jsonb)
returns void language plpgsql security definer set search_path = pg_catalog, public as $$
declare item jsonb; outcome text;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'Service role required'; end if;
  if jsonb_typeof(delivery_results) is distinct from 'array' or jsonb_array_length(delivery_results) > 50 then
    raise exception 'Delivery results must be an array of at most 50 items';
  end if;
  for item in select value from jsonb_array_elements(delivery_results) loop
    outcome := item->>'status';
    if outcome is null or outcome not in ('sent','failed') then raise exception 'Invalid delivery result status'; end if;
    update public.notification_deliveries d set status = case when outcome = 'sent' then 'sent' when d.attempt_count >= 5 then 'failed' else 'pending' end,
      sent_at = case when outcome = 'sent' then clock_timestamp() else d.sent_at end, claimed_at = null,
      next_attempt_at = case when outcome = 'failed' then clock_timestamp() + make_interval(mins => greatest(1, d.attempt_count * d.attempt_count)) else d.next_attempt_at end,
      -- The old Edge may still pass Gmail's raw error. Store only known, address-free reasons.
      last_error = case when outcome = 'failed' then case when item->>'error' = 'Recipient account has no deliverable email address'
        then 'Recipient account has no deliverable email address' else 'Email delivery failed' end end, updated_at = clock_timestamp()
    where d.id = (item->>'delivery_id')::uuid and d.channel = 'email' and (d.status = 'processing'
      or (outcome = 'sent' and d.status = 'unknown' and d.claimed_at is not null));
  end loop;
end; $$;

-- Service-only compatibility for cached workers. Neither dispatch branch can expand jobs,
-- write a fallback, disclose a destination or grant a pre-cutover claim permission to send.
create or replace function public.pause_notification_sms_rollout()
returns void language plpgsql security definer set search_path = pg_catalog as $$
begin
  if auth.role() is distinct from 'service_role' then raise exception 'Service role required'; end if;
end; $$;
create or replace function public.claim_sms_notification_deliveries(target_limit integer default 20)
returns table(delivery_id uuid, recipient_user_id uuid, subject text, body text, dispatch_token uuid, job_created_at timestamptz)
language plpgsql security definer set search_path = pg_catalog as $$
begin
  if auth.role() is distinct from 'service_role' then raise exception 'Service role required'; end if;
  return;
end; $$;
create or replace function public.authorize_sms_notification_delivery(
  target_delivery_id uuid, target_dispatch_token uuid, target_phone_e164 text, target_phone_confirmed_at timestamptz
) returns boolean language plpgsql security definer set search_path = pg_catalog as $$
begin
  if auth.role() is distinct from 'service_role' then raise exception 'Service role required'; end if;
  return false;
end; $$;

-- Do not acknowledge an unrecorded provider outcome. Retire fallback/callback writers,
-- not the ledger, its immutable identity trigger, consent records or STOP history.
drop function if exists public.configure_notification_sms_rollout(boolean,boolean,uuid[]);
drop function if exists public.complete_sms_notification_deliveries(jsonb);
drop function if exists public.record_sms_delivery_status(uuid,text,text,text);
drop function if exists public.clear_sms_suppression_after_provider_start(text);
drop function if exists private.suppress_sms_for_delivery(uuid,text);
drop function if exists private.notification_sms_rollout_available(uuid);
drop function if exists private.normalize_notification_phone(text);

commit;
