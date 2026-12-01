begin;
lock table public.captain_draft_entries in share row exclusive mode;

alter table public.notification_preferences
  add column created_at timestamptz not null default now(),
  add column draft_pick_channel text not null default 'email',
  add column sms_consent_granted_at timestamptz,
  add column sms_consent_version text,
  add column sms_consent_phone_confirmed_at timestamptz;
alter table public.notification_preferences add constraint notification_preferences_draft_pick_channel_check
  check (draft_pick_channel in ('email','sms','both','off'));
alter table public.notification_preferences add constraint notification_preferences_sms_consent_check check (
  (sms_consent_granted_at is null and sms_consent_version is null and sms_consent_phone_confirmed_at is null) or
  (sms_consent_granted_at is not null and sms_consent_version is not null and sms_consent_phone_confirmed_at is not null)
);

create schema if not exists private;
revoke all on schema private from public,anon,authenticated,service_role;

create table private.notification_sms_dispatch_ledger (
  delivery_id uuid primary key,
  recipient_user_id uuid not null,
  phone_e164 text not null check (phone_e164 ~ '^\+[1-9][0-9]{1,14}$'),
  phone_confirmed_at timestamptz not null,
  consent_granted_at timestamptz not null,
  consent_version text not null,
  authorized_at timestamptz not null default now(),
  provider_message_sid text,
  provider_status text,
  provider_error_code text,
  provider_status_updated_at timestamptz,
  updated_at timestamptz not null default now()
);
create table private.notification_sms_suppressions (
  phone_e164 text primary key check (phone_e164 ~ '^\+[1-9][0-9]{1,14}$'),
  reason text not null,
  provider_error_code text,
  suppressed_at timestamptz not null default now(),
  cleared_at timestamptz
);
create table private.notification_sms_rollout_config (
  singleton boolean primary key default true check (singleton),
  sms_enabled boolean not null default false,
  allow_all boolean not null default false,
  updated_at timestamptz not null default now()
);
create table private.notification_sms_rollout_members (
  user_id uuid primary key
);
insert into private.notification_sms_rollout_config(singleton,sms_enabled,allow_all)
values(true,false,false);
revoke all on private.notification_sms_dispatch_ledger from public,anon,authenticated,service_role;
revoke all on private.notification_sms_suppressions from public,anon,authenticated,service_role;
revoke all on private.notification_sms_rollout_config from public,anon,authenticated,service_role;
revoke all on private.notification_sms_rollout_members from public,anon,authenticated,service_role;

create or replace function private.preserve_notification_sms_dispatch_identity()
returns trigger language plpgsql set search_path=pg_catalog as $$
begin
  if new.delivery_id is distinct from old.delivery_id
    or new.recipient_user_id is distinct from old.recipient_user_id
    or new.phone_e164 is distinct from old.phone_e164
    or new.phone_confirmed_at is distinct from old.phone_confirmed_at
    or new.consent_granted_at is distinct from old.consent_granted_at
    or new.consent_version is distinct from old.consent_version
    or new.authorized_at is distinct from old.authorized_at then
    raise exception 'SMS dispatch authorization ledger identity is immutable';
  end if;
  return new;
end; $$;
revoke all on function private.preserve_notification_sms_dispatch_identity() from public,anon,authenticated,service_role;
create trigger preserve_notification_sms_dispatch_identity before update on private.notification_sms_dispatch_ledger
for each row execute function private.preserve_notification_sms_dispatch_identity();

create or replace function private.normalize_notification_phone(target_phone text)
returns text language sql immutable strict set search_path=pg_catalog as $$
  with normalized as (
    select regexp_replace(btrim(target_phone),'[[:space:]().-]','','g') as value
  )
  select case when value ~ '^\+[1-9][0-9]{1,14}$' then value end from normalized
$$;
revoke all on function private.normalize_notification_phone(text) from public,anon,authenticated,service_role;

create or replace function private.notification_sms_rollout_available(target_user_id uuid)
returns boolean language sql stable security definer set search_path=pg_catalog,private as $$
  select coalesce((select c.sms_enabled and (c.allow_all or exists(
    select 1 from private.notification_sms_rollout_members m where m.user_id=target_user_id
  )) from private.notification_sms_rollout_config c where c.singleton),false)
$$;
revoke all on function private.notification_sms_rollout_available(uuid) from public,anon,authenticated,service_role;

alter table public.notification_jobs add column recipient_user_id uuid references public.profiles(id) on delete cascade;
alter table public.notification_jobs drop constraint if exists notification_jobs_notification_type_check;
alter table public.notification_jobs add constraint notification_jobs_notification_type_check
  check (notification_type in ('new_member','reminder','schedule_change','cancellation','draft_pick'));
alter table public.notification_jobs drop constraint if exists notification_jobs_source_type_check;
alter table public.notification_jobs add constraint notification_jobs_source_type_check
  check (source_type in ('membership','event','match','captain_draft'));
alter table public.notification_jobs add constraint notification_jobs_target_check
  check ((notification_type='draft_pick') = (recipient_user_id is not null));

alter table public.notification_deliveries
  add column channel text not null default 'email',
  add column provider_message_sid text,
  add column provider_status text,
  add column provider_status_updated_at timestamptz,
  add column delivered_at timestamptz,
  add column dispatch_token uuid not null default gen_random_uuid();
alter table public.notification_deliveries add constraint notification_deliveries_channel_check check (channel in ('email','sms'));
alter table public.notification_deliveries drop constraint if exists notification_deliveries_status_check;
alter table public.notification_deliveries add constraint notification_deliveries_status_check
  check (status in ('pending','processing','sent','accepted','delivered','failed','suppressed','unknown'));
alter table public.notification_deliveries drop constraint notification_delivery_recipient_unique;
alter table public.notification_deliveries add constraint notification_delivery_recipient_channel_unique unique(job_id,recipient_user_id,channel);

-- Preserve cached-client RLS while keeping all new SMS fields RPC-only.
revoke select,insert,update on table public.notification_preferences from authenticated;
grant select (tournament_id,user_id,reminders_enabled,schedule_updates_enabled,new_member_admin_enabled,created_at,updated_at)
  on table public.notification_preferences to authenticated;
grant insert (tournament_id,user_id,reminders_enabled,schedule_updates_enabled,new_member_admin_enabled,updated_at)
  on table public.notification_preferences to authenticated;
grant update (tournament_id,user_id,reminders_enabled,schedule_updates_enabled,new_member_admin_enabled,updated_at)
  on table public.notification_preferences to authenticated;

create or replace function public.configure_notification_sms_rollout(
  target_enabled boolean,target_allow_all boolean,target_allowed_user_ids uuid[]
) returns void language plpgsql security definer set search_path=pg_catalog,public,private as $$
begin
  if coalesce(auth.role(),'')<>'service_role' then raise exception 'Service role required'; end if;
  if target_enabled is null or target_allow_all is null or target_allowed_user_ids is null then
    raise exception 'SMS rollout configuration must be explicit';
  end if;
  if target_enabled and not target_allow_all and cardinality(target_allowed_user_ids)=0 then
    raise exception 'Enabled SMS rollout requires an allowlist or explicit allow-all';
  end if;
  if cardinality(target_allowed_user_ids)<>cardinality(array(select distinct value from unnest(target_allowed_user_ids) value)) then
    raise exception 'SMS rollout allowlist contains duplicate users';
  end if;
  update private.notification_sms_rollout_config set sms_enabled=target_enabled,allow_all=target_allow_all,
    updated_at=clock_timestamp() where singleton;
  delete from private.notification_sms_rollout_members;
  insert into private.notification_sms_rollout_members(user_id)
    select value from unnest(target_allowed_user_ids) value;

  insert into public.notification_deliveries(job_id,recipient_user_id,channel)
  select d.job_id,d.recipient_user_id,'email' from public.notification_deliveries d
  where d.channel='sms' and d.status in ('pending','processing')
    and not private.notification_sms_rollout_available(d.recipient_user_id)
  on conflict on constraint notification_delivery_recipient_channel_unique do nothing;
  update public.notification_preferences p set
    draft_pick_channel='email',sms_consent_granted_at=null,sms_consent_version=null,
    sms_consent_phone_confirmed_at=null,updated_at=clock_timestamp()
  where p.draft_pick_channel in ('sms','both') and not private.notification_sms_rollout_available(p.user_id);
  update public.notification_deliveries d set status='suppressed',claimed_at=null,
    last_error='Recipient is outside the database SMS rollout',updated_at=clock_timestamp()
  where d.channel='sms' and d.status in ('pending','processing')
    and not private.notification_sms_rollout_available(d.recipient_user_id);
end; $$;
revoke all on function public.configure_notification_sms_rollout(boolean,boolean,uuid[]) from public,anon,authenticated;
grant execute on function public.configure_notification_sms_rollout(boolean,boolean,uuid[]) to service_role;

create or replace function public.pause_notification_sms_rollout()
returns void language plpgsql security definer set search_path=pg_catalog,public,private as $$
begin
  if coalesce(auth.role(),'')<>'service_role' then raise exception 'Service role required'; end if;
  update private.notification_sms_rollout_config set sms_enabled=false,allow_all=false,
    updated_at=clock_timestamp() where singleton;
  insert into public.notification_deliveries(job_id,recipient_user_id,channel)
  select d.job_id,d.recipient_user_id,'email' from public.notification_deliveries d
  where d.channel='sms' and d.status in ('pending','processing')
  on conflict on constraint notification_delivery_recipient_channel_unique do nothing;
  update public.notification_preferences set draft_pick_channel='email',sms_consent_granted_at=null,
    sms_consent_version=null,sms_consent_phone_confirmed_at=null,updated_at=clock_timestamp()
  where draft_pick_channel in ('sms','both');
  update public.notification_deliveries set status='suppressed',claimed_at=null,
    last_error='SMS dispatch paused by service kill switch',updated_at=clock_timestamp()
  where channel='sms' and status in ('pending','processing');
end; $$;
revoke all on function public.pause_notification_sms_rollout() from public,anon,authenticated;
grant execute on function public.pause_notification_sms_rollout() to service_role;

create or replace function public.prevent_notification_job_created_at_change()
returns trigger language plpgsql set search_path=pg_catalog as $$
begin
  if new.created_at is distinct from old.created_at then raise exception 'notification_jobs.created_at is immutable'; end if;
  return new;
end; $$;
revoke all on function public.prevent_notification_job_created_at_change() from public,anon,authenticated,service_role;
create trigger prevent_notification_job_created_at_change before update on public.notification_jobs
for each row execute function public.prevent_notification_job_created_at_change();

create or replace function public.get_notification_preferences(target_tournament_id uuid)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public,private as $$
declare
  preference public.notification_preferences%rowtype;
  verified_phone text;
  current_phone_confirmed_at timestamptz;
  consent_current boolean:=false;
  rollout_available boolean:=false;
begin
  if auth.uid() is null or not public.has_tournament_access(target_tournament_id) then
    raise exception 'Tournament access required' using errcode='42501';
  end if;
  select p.* into preference from public.notification_preferences p
    where p.tournament_id=target_tournament_id and p.user_id=auth.uid();
  select case when u.phone_confirmed_at is not null then private.normalize_notification_phone(u.phone) end,u.phone_confirmed_at
    into verified_phone,current_phone_confirmed_at from auth.users u where u.id=auth.uid();
  rollout_available:=private.notification_sms_rollout_available(auth.uid());
  consent_current:=preference.sms_consent_granted_at is not null and current_phone_confirmed_at is not null
    and preference.sms_consent_phone_confirmed_at=current_phone_confirmed_at and verified_phone is not null
    and not exists(select 1 from private.notification_sms_suppressions s where s.phone_e164=verified_phone
      and s.cleared_at is null);
  return jsonb_build_object(
    'reminders_enabled',coalesce(preference.reminders_enabled,true),
    'schedule_updates_enabled',coalesce(preference.schedule_updates_enabled,true),
    'new_member_admin_enabled',coalesce(preference.new_member_admin_enabled,true),
    'draft_pick_channel',coalesce(preference.draft_pick_channel,'email'),
    'sms_consent_granted',consent_current,
    'phone_verified',verified_phone is not null,
    'masked_phone',case when verified_phone is null then null else format('••• ••• %s',right(verified_phone,4)) end,
    'sms_rollout_available',rollout_available
  );
end; $$;

create or replace function public.save_notification_preferences(
  target_tournament_id uuid,target_reminders_enabled boolean,target_schedule_updates_enabled boolean,
  target_new_member_admin_enabled boolean,target_draft_pick_channel text,target_sms_consent boolean
) returns jsonb language plpgsql security definer set search_path=pg_catalog,public,private as $$
declare
  verified_phone text;
  current_phone_confirmed_at timestamptz;
  sms_requested boolean;
begin
  if auth.uid() is null or not public.has_tournament_access(target_tournament_id) then
    raise exception 'Tournament access required' using errcode='42501';
  end if;
  if target_draft_pick_channel is null or target_draft_pick_channel not in ('email','sms','both','off') then raise exception 'Choose Email, Text, Both, or Off'; end if;
  sms_requested:=target_draft_pick_channel in ('sms','both');
  select case when u.phone_confirmed_at is not null then private.normalize_notification_phone(u.phone) end,u.phone_confirmed_at
    into verified_phone,current_phone_confirmed_at from auth.users u where u.id=auth.uid();
  if sms_requested and not private.notification_sms_rollout_available(auth.uid()) then
    raise exception 'Text notifications are not available for this account during the controlled rollout';
  end if;
  if sms_requested and not coalesce(target_sms_consent,false) then raise exception 'Explicit recurring transactional SMS consent is required'; end if;
  if sms_requested and (verified_phone is null or current_phone_confirmed_at is null) then raise exception 'A verified phone is required for text notifications'; end if;
  if sms_requested and exists(select 1 from private.notification_sms_suppressions s where s.phone_e164=verified_phone
    and s.cleared_at is null) then
    raise exception 'SMS is suppressed for this phone until an operational START clearance is recorded';
  end if;
  insert into public.notification_preferences(
    tournament_id,user_id,reminders_enabled,schedule_updates_enabled,new_member_admin_enabled,
    draft_pick_channel,sms_consent_granted_at,sms_consent_version,sms_consent_phone_confirmed_at,updated_at
  ) values(target_tournament_id,auth.uid(),coalesce(target_reminders_enabled,false),coalesce(target_schedule_updates_enabled,false),
    coalesce(target_new_member_admin_enabled,false),target_draft_pick_channel,
    case when sms_requested then clock_timestamp() end,case when sms_requested then 'draft-pick-v1' end,
    case when sms_requested then current_phone_confirmed_at end,clock_timestamp())
  on conflict(tournament_id,user_id) do update set reminders_enabled=excluded.reminders_enabled,
    schedule_updates_enabled=excluded.schedule_updates_enabled,new_member_admin_enabled=excluded.new_member_admin_enabled,
    draft_pick_channel=excluded.draft_pick_channel,sms_consent_granted_at=excluded.sms_consent_granted_at,
    sms_consent_version=excluded.sms_consent_version,sms_consent_phone_confirmed_at=excluded.sms_consent_phone_confirmed_at,
    updated_at=excluded.updated_at;
  if not sms_requested then
    update public.notification_deliveries d set status='suppressed',claimed_at=null,last_error='SMS preference revoked',updated_at=clock_timestamp()
    from public.notification_jobs j where d.job_id=j.id and d.channel='sms' and d.status in ('pending','processing')
      and d.recipient_user_id=auth.uid() and j.tournament_id=target_tournament_id;
  end if;
  return public.get_notification_preferences(target_tournament_id);
end; $$;
revoke all on function public.get_notification_preferences(uuid) from public,anon,authenticated,service_role;
revoke all on function public.save_notification_preferences(uuid,boolean,boolean,boolean,text,boolean) from public,anon,authenticated,service_role;
grant execute on function public.get_notification_preferences(uuid) to authenticated;
grant execute on function public.save_notification_preferences(uuid,boolean,boolean,boolean,text,boolean) to authenticated;

create or replace function private.suppress_sms_for_delivery(target_delivery_id uuid,target_error_code text)
returns void language plpgsql security definer set search_path=pg_catalog,public,private as $$
declare target_phone text;
begin
  select ledger.phone_e164 into target_phone
  from private.notification_sms_dispatch_ledger ledger
  where ledger.delivery_id=target_delivery_id;
  if target_phone is null then raise exception 'Authorized SMS destination not found'; end if;

  insert into private.notification_sms_suppressions(phone_e164,reason,provider_error_code,suppressed_at,cleared_at)
  values(target_phone,'Provider STOP opt-out',target_error_code,clock_timestamp(),null)
  on conflict(phone_e164) do update set reason=excluded.reason,
    provider_error_code=excluded.provider_error_code,suppressed_at=excluded.suppressed_at,cleared_at=null;
  update public.notification_preferences p set
    draft_pick_channel=case p.draft_pick_channel when 'both' then 'email' else 'off' end,
    sms_consent_granted_at=null,sms_consent_version=null,sms_consent_phone_confirmed_at=null,updated_at=clock_timestamp()
  where p.user_id in (select u.id from auth.users u
    where private.normalize_notification_phone(u.phone)=target_phone);
  update public.notification_deliveries d set status='suppressed',claimed_at=null,
    last_error='Recipient opted out at provider',updated_at=clock_timestamp()
  where d.channel='sms' and d.status in ('pending','processing') and d.recipient_user_id in (
    select u.id from auth.users u where private.normalize_notification_phone(u.phone)=target_phone
  );
end; $$;
revoke all on function private.suppress_sms_for_delivery(uuid,text) from public,anon,authenticated,service_role;

create or replace function public.clear_sms_suppression_after_provider_start(target_phone_e164 text)
returns boolean language plpgsql security definer set search_path=pg_catalog,public,private as $$
declare changed integer; normalized_phone text;
begin
  if coalesce(auth.role(),'')<>'service_role' then raise exception 'Service role required'; end if;
  normalized_phone:=private.normalize_notification_phone(target_phone_e164);
  if normalized_phone is null or normalized_phone<>target_phone_e164 then raise exception 'Exact normalized E.164 phone required'; end if;
  update private.notification_sms_suppressions set cleared_at=clock_timestamp()
    where phone_e164=normalized_phone and cleared_at is null;
  get diagnostics changed=row_count;
  return changed=1;
end; $$;
revoke all on function public.clear_sms_suppression_after_provider_start(text) from public,anon,authenticated;
grant execute on function public.clear_sms_suppression_after_provider_start(text) to service_role;

create or replace function public.enqueue_captain_draft_pick_notification()
returns trigger language plpgsql security definer set search_path=pg_catalog,public as $$
declare public_side text;
begin
  if new.is_captain or old.side is not null or new.side is null then return new; end if;
  public_side:=case new.side when 'cardinal' then 'Blue' else 'White' end;
  insert into public.notification_jobs(tournament_id,notification_type,source_type,source_id,recipient_user_id,
    idempotency_key,subject,body,payload,scheduled_for)
  values(new.tournament_id,'draft_pick','captain_draft',new.user_id,new.user_id,
    format('draft-pick:%s:%s',new.tournament_id,new.user_id),format('You were drafted to Team %s',public_side),
    format('You were selected for Team %s in the Hereford Cup captain draft.',public_side),jsonb_build_object('side',public_side),clock_timestamp());
  return new;
end; $$;
revoke all on function public.enqueue_captain_draft_pick_notification() from public,anon,authenticated,service_role;
drop trigger if exists enqueue_captain_draft_pick_notification on public.captain_draft_entries;
create trigger enqueue_captain_draft_pick_notification after update of side on public.captain_draft_entries
for each row execute function public.enqueue_captain_draft_pick_notification();

create or replace function public.expand_notification_jobs(target_limit integer)
returns void language plpgsql security definer set search_path=pg_catalog,public,private as $$
declare job_record public.notification_jobs%rowtype; selected_channel text; sms_ready boolean;
begin
  if coalesce(auth.role(),'')<>'service_role' then raise exception 'Service role required'; end if;
  for job_record in select j.* from public.notification_jobs j where j.status='queued' and j.scheduled_for<=clock_timestamp()
    order by j.scheduled_for,j.created_at for update skip locked limit target_limit loop
    if job_record.notification_type='draft_pick' then
      select coalesce(p.draft_pick_channel,'email'),p.sms_consent_granted_at is not null
        and p.sms_consent_phone_confirmed_at=u.phone_confirmed_at and u.phone_confirmed_at is not null
        and private.normalize_notification_phone(u.phone) is not null
        and private.notification_sms_rollout_available(u.id)
        and not exists(select 1 from private.notification_sms_suppressions s
          where s.phone_e164=private.normalize_notification_phone(u.phone) and s.cleared_at is null)
      into selected_channel,sms_ready from auth.users u left join public.notification_preferences p
        on p.tournament_id=job_record.tournament_id and p.user_id=u.id where u.id=job_record.recipient_user_id;
      selected_channel:=coalesce(selected_channel,'email');
      if selected_channel in ('email','both') or (selected_channel='sms' and not coalesce(sms_ready,false)) then
        insert into public.notification_deliveries(job_id,recipient_user_id,channel) values(job_record.id,job_record.recipient_user_id,'email')
        on conflict on constraint notification_delivery_recipient_channel_unique do nothing;
      end if;
      if selected_channel in ('sms','both') and coalesce(sms_ready,false) then
        insert into public.notification_deliveries(job_id,recipient_user_id,channel) values(job_record.id,job_record.recipient_user_id,'sms')
        on conflict on constraint notification_delivery_recipient_channel_unique do nothing;
      end if;
    else
      insert into public.notification_deliveries(job_id,recipient_user_id,channel)
      select job_record.id,m.user_id,'email' from public.tournament_memberships m
      left join public.notification_preferences p on p.tournament_id=m.tournament_id and p.user_id=m.user_id
      where m.tournament_id=job_record.tournament_id and m.status='active' and case
        when job_record.notification_type='new_member' then m.role='admin' and m.user_id<>(job_record.payload->>'member_user_id')::uuid and coalesce(p.new_member_admin_enabled,true)
        when job_record.notification_type='reminder' then coalesce(p.reminders_enabled,true)
        else coalesce(p.schedule_updates_enabled,true) end
      on conflict on constraint notification_delivery_recipient_channel_unique do nothing;
    end if;
    update public.notification_jobs set status='expanded' where id=job_record.id;
  end loop;
end; $$;

create or replace function public.claim_notification_deliveries(target_limit integer default 20)
returns table(delivery_id uuid,recipient_user_id uuid,subject text,body text)
language plpgsql security definer set search_path=pg_catalog,public as $$
begin
  if coalesce(auth.role(),'')<>'service_role' then raise exception 'Service role required'; end if;
  if target_limit<1 or target_limit>50 then raise exception 'Claim limit must be between 1 and 50'; end if;
  update public.notification_deliveries set status='pending',claimed_at=null,next_attempt_at=clock_timestamp(),updated_at=clock_timestamp()
    where channel='email' and status='processing' and claimed_at<clock_timestamp()-interval '15 minutes' and attempt_count<5;
  update public.notification_deliveries set status='failed',updated_at=clock_timestamp(),last_error=coalesce(last_error,'Maximum delivery attempts reached')
    where channel='email' and status in ('pending','processing') and attempt_count>=5;
  perform public.expand_notification_jobs(target_limit);
  return query with candidates as(select d.id from public.notification_deliveries d where d.channel='email' and d.status='pending'
    and d.next_attempt_at<=clock_timestamp() and d.attempt_count<5 order by d.next_attempt_at,d.created_at for update skip locked limit target_limit),
  claimed as(update public.notification_deliveries d set status='processing',attempt_count=d.attempt_count+1,claimed_at=clock_timestamp(),
    updated_at=clock_timestamp() from candidates where d.id=candidates.id returning d.id,d.recipient_user_id,d.job_id)
  select claimed.id,claimed.recipient_user_id,j.subject,j.body from claimed join public.notification_jobs j on j.id=claimed.job_id;
end; $$;

create or replace function public.claim_sms_notification_deliveries(target_limit integer default 20)
returns table(delivery_id uuid,recipient_user_id uuid,subject text,body text,dispatch_token uuid,job_created_at timestamptz)
language plpgsql security definer set search_path=pg_catalog,public,private as $$
begin
  if coalesce(auth.role(),'')<>'service_role' then raise exception 'Service role required'; end if;
  if target_limit<1 or target_limit>50 then raise exception 'Claim limit must be between 1 and 50'; end if;
  update public.notification_deliveries set status='unknown',claimed_at=null,updated_at=clock_timestamp(),last_error='Dispatch outcome unknown; manual reconciliation required'
    where channel='sms' and status='processing' and claimed_at<clock_timestamp()-interval '15 minutes';
  perform public.expand_notification_jobs(target_limit);
  insert into public.notification_deliveries(job_id,recipient_user_id,channel)
  select d.job_id,d.recipient_user_id,'email' from public.notification_deliveries d
  join public.notification_jobs j on j.id=d.job_id
  where d.channel='sms' and d.status='pending' and not exists(
    select 1 from public.notification_preferences p join auth.users u on u.id=p.user_id
    where p.tournament_id=j.tournament_id and p.user_id=d.recipient_user_id and p.draft_pick_channel in ('sms','both')
      and p.sms_consent_granted_at is not null and p.sms_consent_phone_confirmed_at=u.phone_confirmed_at
      and u.phone_confirmed_at is not null and private.normalize_notification_phone(u.phone) is not null
      and private.notification_sms_rollout_available(u.id)
      and not exists(select 1 from private.notification_sms_suppressions s
        where s.phone_e164=private.normalize_notification_phone(u.phone) and s.cleared_at is null))
  on conflict on constraint notification_delivery_recipient_channel_unique do nothing;
  update public.notification_deliveries d set status='suppressed',claimed_at=null,last_error='SMS authorization is no longer current',updated_at=clock_timestamp()
  from public.notification_jobs j where d.job_id=j.id and d.channel='sms' and d.status='pending' and not exists(
    select 1 from public.notification_preferences p join auth.users u on u.id=p.user_id
    where p.tournament_id=j.tournament_id and p.user_id=d.recipient_user_id and p.draft_pick_channel in ('sms','both')
      and p.sms_consent_granted_at is not null and p.sms_consent_phone_confirmed_at=u.phone_confirmed_at
      and u.phone_confirmed_at is not null and private.normalize_notification_phone(u.phone) is not null
      and private.notification_sms_rollout_available(u.id)
      and not exists(select 1 from private.notification_sms_suppressions s
        where s.phone_e164=private.normalize_notification_phone(u.phone) and s.cleared_at is null));
  return query with candidates as(
    select d.id from public.notification_deliveries d join public.notification_jobs j on j.id=d.job_id
    where d.channel='sms' and d.status='pending' and d.attempt_count=0 and d.next_attempt_at<=clock_timestamp() and exists(
      select 1 from public.notification_preferences p join auth.users u on u.id=p.user_id
      where p.tournament_id=j.tournament_id and p.user_id=d.recipient_user_id and p.draft_pick_channel in ('sms','both')
        and p.sms_consent_granted_at is not null and p.sms_consent_phone_confirmed_at=u.phone_confirmed_at
        and u.phone_confirmed_at is not null and private.normalize_notification_phone(u.phone) is not null
        and private.notification_sms_rollout_available(u.id)
        and not exists(select 1 from private.notification_sms_suppressions s
          where s.phone_e164=private.normalize_notification_phone(u.phone) and s.cleared_at is null))
    order by d.next_attempt_at,d.created_at for update of d skip locked limit target_limit),
  claimed as(update public.notification_deliveries d set status='processing',attempt_count=1,claimed_at=clock_timestamp(),updated_at=clock_timestamp()
    from candidates where d.id=candidates.id returning d.id,d.recipient_user_id,d.job_id,d.dispatch_token)
  select claimed.id,claimed.recipient_user_id,j.subject,j.body,claimed.dispatch_token,j.created_at
    from claimed join public.notification_jobs j on j.id=claimed.job_id;
end; $$;

create or replace function public.authorize_sms_notification_delivery(
  target_delivery_id uuid,target_dispatch_token uuid,target_phone_e164 text,target_phone_confirmed_at timestamptz
) returns boolean language plpgsql security definer set search_path=pg_catalog,public,private as $$
declare delivery_user_id uuid; delivery_tournament_id uuid; allowed boolean:=false; normalized_phone text;
  authorized_consent_granted_at timestamptz; authorized_consent_version text;
begin
  if coalesce(auth.role(),'')<>'service_role' then raise exception 'Service role required'; end if;
  normalized_phone:=private.normalize_notification_phone(target_phone_e164);
  select d.recipient_user_id,j.tournament_id into delivery_user_id,delivery_tournament_id
  from public.notification_deliveries d join public.notification_jobs j on j.id=d.job_id
  where d.id=target_delivery_id and d.dispatch_token=target_dispatch_token and d.channel='sms' and d.status='processing' for update of d;
  if not found then return false; end if;
  if normalized_phone is not null and normalized_phone=target_phone_e164 then
    select p.sms_consent_granted_at,p.sms_consent_version into authorized_consent_granted_at,authorized_consent_version
    from public.notification_preferences p join auth.users u on u.id=p.user_id
    where p.tournament_id=delivery_tournament_id and p.user_id=delivery_user_id and p.draft_pick_channel in ('sms','both')
      and p.sms_consent_granted_at is not null and p.sms_consent_version is not null
      and p.sms_consent_phone_confirmed_at=u.phone_confirmed_at and u.phone_confirmed_at=target_phone_confirmed_at
      and private.normalize_notification_phone(u.phone)=normalized_phone
      and private.notification_sms_rollout_available(u.id)
      and not exists(select 1 from private.notification_sms_suppressions s
        where s.phone_e164=normalized_phone and s.cleared_at is null);
    allowed:=found;
  end if;
  if allowed then
    insert into private.notification_sms_dispatch_ledger(
      delivery_id,recipient_user_id,phone_e164,phone_confirmed_at,consent_granted_at,consent_version,authorized_at
    ) values(target_delivery_id,delivery_user_id,normalized_phone,target_phone_confirmed_at,authorized_consent_granted_at,authorized_consent_version,clock_timestamp())
    on conflict(delivery_id) do nothing;
    select exists(select 1 from private.notification_sms_dispatch_ledger ledger
      where ledger.delivery_id=target_delivery_id and ledger.recipient_user_id=delivery_user_id
        and ledger.phone_e164=normalized_phone and ledger.phone_confirmed_at=target_phone_confirmed_at
        and ledger.consent_granted_at=authorized_consent_granted_at and ledger.consent_version=authorized_consent_version) into allowed;
  end if;
  if not allowed then
    insert into public.notification_deliveries(job_id,recipient_user_id,channel)
    select d.job_id,d.recipient_user_id,'email' from public.notification_deliveries d where d.id=target_delivery_id
    on conflict on constraint notification_delivery_recipient_channel_unique do nothing;
    update public.notification_deliveries set status='suppressed',claimed_at=null,
      last_error='SMS authorization is no longer current',updated_at=clock_timestamp()
    where id=target_delivery_id and status='processing';
  end if;
  return allowed;
end; $$;

create or replace function public.complete_sms_notification_deliveries(delivery_results jsonb)
returns void language plpgsql security definer set search_path=pg_catalog,public,private as $$
declare
  result_record jsonb;
  result_status text;
  result_error_code text;
  result_delivery_id uuid;
  result_provider_sid text;
  result_provider_status text;
  ledger_record private.notification_sms_dispatch_ledger%rowtype;
  delivery_exists boolean;
begin
  if coalesce(auth.role(),'')<>'service_role' then raise exception 'Service role required'; end if;
  if jsonb_typeof(delivery_results)<>'array' or jsonb_array_length(delivery_results)>50 then raise exception 'Delivery results must be an array of at most 50 items'; end if;
  for result_record in select value from jsonb_array_elements(delivery_results) loop
    result_status:=result_record->>'status'; result_error_code:=result_record->>'error_code';
    if result_status not in ('accepted','failed','unknown') then raise exception 'Invalid SMS result status'; end if;
    result_delivery_id:=(result_record->>'delivery_id')::uuid;
    result_provider_sid:=nullif(left(result_record->>'provider_message_sid',80),'');
    result_provider_status:=nullif(left(result_record->>'provider_status',40),'');

    -- Keep the same lock order as provider callbacks: durable ledger, then live delivery.
    select * into ledger_record from private.notification_sms_dispatch_ledger
      where delivery_id=result_delivery_id for update;
    if not found then raise exception 'Authorized SMS dispatch ledger not found'; end if;
    if ledger_record.provider_message_sid is not null and result_provider_sid is not null
      and ledger_record.provider_message_sid<>result_provider_sid then
      raise exception 'Provider message does not match delivery';
    end if;
    perform 1 from public.notification_deliveries
      where id=result_delivery_id and channel='sms' for update;
    delivery_exists:=found;

    if result_status='accepted' then
      if result_provider_sid is null then raise exception 'Accepted SMS result requires a provider message ID'; end if;
      if result_provider_status not in ('accepted','queued','sending','sent','delivered','undelivered','failed','canceled') then
        result_provider_status:='accepted';
      end if;
      -- This function applies monotonic provider ordering and cannot regress a fast callback.
      perform public.record_sms_delivery_status(result_delivery_id,result_provider_sid,result_provider_status,result_error_code);
      if delivery_exists then
        update public.notification_deliveries set claimed_at=null where id=result_delivery_id and channel='sms';
      end if;
    else
      update private.notification_sms_dispatch_ledger set
        provider_message_sid=coalesce(provider_message_sid,result_provider_sid),
        provider_status=case when provider_status is null then result_provider_status else provider_status end,
        provider_error_code=coalesce(nullif(left(result_error_code,40),''),provider_error_code),
        provider_status_updated_at=case when provider_status is null and result_provider_status is not null
          then clock_timestamp() else provider_status_updated_at end,
        updated_at=clock_timestamp()
      where delivery_id=result_delivery_id;
      if delivery_exists and result_status='failed' and ledger_record.provider_status is null then
        insert into public.notification_deliveries(job_id,recipient_user_id,channel)
        select d.job_id,d.recipient_user_id,'email' from public.notification_deliveries d where d.id=result_delivery_id
        on conflict on constraint notification_delivery_recipient_channel_unique do nothing;
      end if;
      if delivery_exists and ledger_record.provider_status is null then
        update public.notification_deliveries set status=case when result_error_code in ('21610','21614') then 'suppressed' else result_status end,
          provider_message_sid=result_provider_sid,provider_status=result_provider_status,
          provider_status_updated_at=clock_timestamp(),claimed_at=null,last_error=case when result_status in ('failed','unknown')
            then left(coalesce(result_record->>'error','SMS dispatch failed'),500) end,updated_at=clock_timestamp()
        where id=result_delivery_id and channel='sms';
      elsif delivery_exists then
        -- A callback already established provider state; completion may only release the claim.
        update public.notification_deliveries set claimed_at=null where id=result_delivery_id and channel='sms';
      end if;
      if result_error_code='21610' then
        perform private.suppress_sms_for_delivery(result_delivery_id,result_error_code);
        update public.notification_deliveries set status='suppressed',claimed_at=null,
          last_error='Recipient opted out at provider',updated_at=clock_timestamp()
        where id=result_delivery_id and channel='sms' and status<>'suppressed';
      end if;
    end if;
  end loop;
end; $$;

create or replace function public.record_sms_delivery_status(target_delivery_id uuid,target_provider_message_sid text,
  target_provider_status text,target_error_code text default null)
returns void language plpgsql security definer set search_path=pg_catalog,public,private as $$
declare ledger_record private.notification_sms_dispatch_ledger%rowtype; current_rank integer; incoming_rank integer;
  opt_out boolean:=target_error_code='21610'; suppress_one boolean:=target_error_code in ('21610','21614');
begin
  if coalesce(auth.role(),'')<>'service_role' then raise exception 'Service role required'; end if;
  if target_provider_status not in ('accepted','queued','sending','sent','delivered','undelivered','failed','canceled') then raise exception 'Unsupported provider status'; end if;
  select * into ledger_record from private.notification_sms_dispatch_ledger where delivery_id=target_delivery_id for update;
  if not found then raise exception 'Authorized SMS dispatch ledger not found'; end if;
  if ledger_record.provider_message_sid is not null and ledger_record.provider_message_sid<>target_provider_message_sid then raise exception 'Provider message does not match delivery'; end if;
  current_rank:=case ledger_record.provider_status when 'accepted' then 1 when 'queued' then 2 when 'sending' then 3 when 'sent' then 4
    when 'undelivered' then 5 when 'failed' then 5 when 'canceled' then 5 when 'delivered' then 6 else 0 end;
  incoming_rank:=case target_provider_status when 'accepted' then 1 when 'queued' then 2 when 'sending' then 3 when 'sent' then 4
    when 'undelivered' then 5 when 'failed' then 5 when 'canceled' then 5 when 'delivered' then 6 end;
  if incoming_rank>current_rank then
    update private.notification_sms_dispatch_ledger set
      provider_message_sid=coalesce(provider_message_sid,target_provider_message_sid),
      provider_status=target_provider_status,provider_error_code=nullif(left(target_error_code,40),''),
      provider_status_updated_at=clock_timestamp(),updated_at=clock_timestamp()
    where delivery_id=target_delivery_id;
    update public.notification_deliveries set provider_message_sid=coalesce(provider_message_sid,target_provider_message_sid),
      provider_status=target_provider_status,provider_status_updated_at=clock_timestamp(),
      status=case when suppress_one then 'suppressed' when target_provider_status='delivered' then 'delivered'
        when target_provider_status in ('undelivered','failed','canceled') then 'failed' else 'accepted' end,
      delivered_at=case when target_provider_status='delivered' then coalesce(delivered_at,clock_timestamp()) else delivered_at end,
      last_error=case when opt_out then 'Recipient opted out at provider' when target_error_code='21614' then 'Provider rejected non-mobile destination'
        when target_provider_status in ('undelivered','failed','canceled') then 'Provider reported delivery failure' else null end,
      updated_at=clock_timestamp() where id=target_delivery_id and channel='sms';
  end if;
  if opt_out then
    perform private.suppress_sms_for_delivery(target_delivery_id,target_error_code);
    update public.notification_deliveries set status='suppressed',claimed_at=null,
      last_error='Recipient opted out at provider',updated_at=clock_timestamp()
    where id=target_delivery_id and channel='sms' and status<>'suppressed';
  end if;
end; $$;

revoke all on function public.expand_notification_jobs(integer) from public,anon,authenticated;
revoke all on function public.claim_sms_notification_deliveries(integer) from public,anon,authenticated;
revoke all on function public.authorize_sms_notification_delivery(uuid,uuid,text,timestamptz) from public,anon,authenticated;
revoke all on function public.complete_sms_notification_deliveries(jsonb) from public,anon,authenticated;
revoke all on function public.record_sms_delivery_status(uuid,text,text,text) from public,anon,authenticated;
grant execute on function public.expand_notification_jobs(integer) to service_role;
grant execute on function public.claim_sms_notification_deliveries(integer) to service_role;
grant execute on function public.authorize_sms_notification_delivery(uuid,uuid,text,timestamptz) to service_role;
grant execute on function public.complete_sms_notification_deliveries(jsonb) to service_role;
grant execute on function public.record_sms_delivery_status(uuid,text,text,text) to service_role;

commit;
