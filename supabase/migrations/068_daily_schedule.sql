-- One Pinehurst schedule per Eastern play date. A job is a date, not a stored
-- roster: resolve the active players, their opt-ins and the schedule at handoff.
begin;
lock table public.notification_jobs, public.notification_deliveries in access exclusive mode nowait;

alter table public.notification_jobs drop constraint if exists notification_jobs_source_type_check;
alter table public.notification_jobs add constraint notification_jobs_source_type_check check (
  source_type in ('membership','event','match','captain_draft') or
  (source_type='itinerary_day' and notification_type='reminder' and source_id=tournament_id
    and jsonb_typeof(payload->'play_date') is not distinct from 'string')
);

-- Keep the 017 trigger API and everyone else's existing cadence. No new
-- worker, account, email destination, cron, secret or public data surface.
create or replace function public.enqueue_notification_job(
  target_tournament_id uuid, target_notification_type text, target_source_type text,
  target_source_id uuid, target_idempotency_key text, target_subject text,
  target_body text, target_payload jsonb, target_scheduled_for timestamptz
) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  play_day date;
begin
  if target_notification_type='reminder' and public.is_hereford_cup_2027(target_tournament_id) then
    play_day := ((target_payload->>'starts_at')::timestamptz at time zone 'America/New_York')::date;
    if play_day is null or not isfinite(play_day) then return; end if;
    target_scheduled_for := (play_day-1 + time '18:00') at time zone 'America/New_York';
    -- Do not back-send missed reminders when a schedule is added late.
    if target_scheduled_for <= clock_timestamp() then return; end if;
    target_source_type := 'itinerary_day';
    target_source_id := target_tournament_id;
    target_idempotency_key := format('cup-day:%s:%s',target_tournament_id,to_char(play_day,'YYYY-MM-DD'));
    target_subject := 'Hereford Cup | ' || to_char(play_day,'FMDay, FMMonth FMDD');
    target_body := 'Your schedule (Eastern time)';
    target_payload := jsonb_build_object('play_date',to_char(play_day,'YYYY-MM-DD'));
  elsif target_source_type in ('match','event') and target_notification_type in ('schedule_change','cancellation')
    and public.is_hereford_cup_2027(target_tournament_id) then
    if target_notification_type='cancellation' then
      if target_payload->>'old_status'='cancelled' then return; end if;
      if target_source_type='match' then
        -- Capture assignments before a delete cascades. Membership and opt-ins stay live.
        target_payload := target_payload || jsonb_build_object('assigned',coalesce((
          select jsonb_agg(p.user_id) from public.match_players p join public.matches m on m.id=p.match_id
          where m.id=target_source_id and m.tournament_id=target_tournament_id
        ),'[]'::jsonb));
      end if;
    end if;

    -- 017 runs under the source row lock. Use that edit order, not timestamps
    -- or job IDs. Retire stale work now, before it can consume a claim slot.
    update public.notification_jobs set status='cancelled'
    where tournament_id=target_tournament_id and source_type=target_source_type and source_id=target_source_id
      and notification_type in ('schedule_change','cancellation') and status='queued';
    -- Expanded jobs may already have receipts. Preserve those and leave any
    -- in-flight attempt open to a late success under 060, never a stale retry.
    update public.notification_deliveries d set status=case
        when d.status='processing' or d.attempt_count>0 or d.claimed_at is not null then 'unknown' else 'suppressed' end,
      last_error=coalesce(d.last_error,'Superseded schedule notice; do not retry'),updated_at=clock_timestamp()
    from public.notification_jobs j where d.job_id=j.id and j.tournament_id=target_tournament_id
      and j.source_type=target_source_type and j.source_id=target_source_id
      and j.notification_type in ('schedule_change','cancellation') and d.channel='email' and d.status in ('pending','processing');

    -- Distinct material edits can share 017's timestamp key. Disambiguate
    -- a collision rather than losing the new notice to ON CONFLICT below.
    if exists (select 1 from public.notification_jobs where idempotency_key=target_idempotency_key) then
      target_idempotency_key := target_idempotency_key || ':' || gen_random_uuid();
    end if;
  end if;
  insert into public.notification_jobs(tournament_id,notification_type,source_type,source_id,
    idempotency_key,subject,body,payload,scheduled_for)
  values(target_tournament_id,target_notification_type,target_source_type,target_source_id,
    target_idempotency_key,target_subject,target_body,coalesce(target_payload,'{}'::jsonb),target_scheduled_for)
  on conflict (idempotency_key) do nothing;
end; $$;

-- 017 omits the prior status from DELETE payloads. Check OLD here so removing
-- an already cancelled item keeps its original notice, even after handoff.
-- Matches must run before the assignment cascade. Keep 017's producers.
create or replace trigger enqueue_match_notifications after insert or update on public.matches
  for each row execute function public.enqueue_match_notifications();
create or replace trigger enqueue_match_deletion before delete on public.matches
  for each row when (old.status<>'cancelled' or not public.is_hereford_cup_2027(old.tournament_id))
  execute function public.enqueue_match_notifications();
create or replace trigger enqueue_event_notifications after insert or update on public.tournament_events
  for each row execute function public.enqueue_event_notifications();
create or replace trigger enqueue_event_deletion after delete on public.tournament_events
  for each row when (old.status<>'cancelled' or not public.is_hereford_cup_2027(old.tournament_id))
  execute function public.enqueue_event_notifications();

-- Current assignments only. A returning golfer can be on two Singles cards
-- at one tee time. A paired Scramble's time comes from the published sheet,
-- never from its name, first submitted hole or the course's general window.
create or replace function private.cup_day_body(edition uuid, golfer uuid, play_day date)
returns text language sql stable security invoker set search_path = pg_catalog, pg_temp as $$
  -- The parent format is just the first nine. Fall back to it only for
  -- legacy match assignments without segments.
  with match_parts as (
    select m.id as match_id,m.starts_at,m.course_id,coalesce(c.name,m.name) as venue,
      s.start_hole,s.end_hole,(s.id is null or p.user_id is not null) as assigned,
      case when x.id is not null then 'Texas Scramble' when coalesce(s.format,m.format)='fourball' then 'Best Ball'
           else initcap(coalesce(s.format,m.format)) end as kind
    from public.matches m join public.match_players a on a.match_id=m.id and a.user_id=golfer
    left join public.match_segments s on s.match_id=m.id
    left join public.match_segment_players p on p.segment_id=s.id and p.user_id=golfer
    left join public.courses c on c.id=m.course_id
    left join public.texas_scramble_squads x on x.match_id=m.id
    where m.tournament_id=edition and m.status in ('scheduled','live')
      and (m.starts_at at time zone 'America/New_York')::date=play_day
  ), personal as (
    -- Only mixed cards need nine labels. Keep same-start rotating Singles
    -- identical so UNION still presents a single tee time.
    select starts_at,course_id,venue,
      case when count(distinct kind)=1 then min(kind)
        else string_agg(kind || case when (start_hole,end_hole)=(1,9) then ' (Front 9)'
          when (start_hole,end_hole)=(10,18) then ' (Back 9)'
          else format(' (Holes %s–%s)',start_hole,end_hole) end,' / ' order by start_hole) filter (where assigned)
      end as kind
    from match_parts group by match_id,starts_at,course_id,venue having bool_or(assigned)
    union
    select g.starts_at,p.course_id,g.course_name,'2v2 Scramble'
    from public.friday_tee_sheets s join public.friday_tee_groups g on g.sheet_id=s.id
    join public.pair_scramble_matches p on p.id=g.pair_match_id and p.tournament_id=s.tournament_id
    where s.tournament_id=edition and s.play_date=play_day and (g.starts_at at time zone 'America/New_York')::date=play_day
      and p.roster @> jsonb_build_array(jsonb_build_object('user_id',golfer))
  ), activities as (
    select e.*,coalesce(e.tee_times[1],e.starts_at) as first_time
    from public.tournament_events e
    where e.tournament_id=edition and e.status='scheduled'
      and (e.starts_at at time zone 'America/New_York')::date=play_day
      and not (e.event_type='golf' and e.is_competitive and exists (
        select 1 from personal p where (p.course_id=e.course_id or p.venue=e.title)
          and (p.starts_at between e.starts_at and coalesce(e.ends_at,e.starts_at) or p.starts_at=any(e.tee_times))))
  ), entries as (
    select true as own,starts_at as at_time, to_char(starts_at at time zone 'America/New_York','FMHH12:MI AM') || '  ' ||
      regexp_replace(venue,'[[:cntrl:]]',' ','g') || ' · ' || kind as line from personal
    union all
    select false,first_time,
      case when tee_times is not null then (select string_agg(to_char(slot at time zone 'America/New_York','FMHH12:MI AM'), ' / ' order by slot) from unnest(tee_times) slot)
        when time_precision='tbd' then 'Time TBD'
        else case when time_precision='approximate' then 'Around ' else '' end ||
          to_char(starts_at at time zone 'America/New_York','FMHH12:MI AM') ||
          case when ends_at>starts_at then ' – ' || to_char(ends_at at time zone 'America/New_York','FMHH12:MI AM') else '' end
      end || '  ' || regexp_replace(title,'[[:cntrl:]]',' ','g') ||
      case when public_details like 'Optional%' then ' (optional)'
           when is_competitive and event_type='golf' then ' (group time)' else '' end
    from activities
  ), sections as (
    select own, case when own then E'Your tee times\n' else E'Group schedule\n' end ||
      string_agg(line,E'\n' order by at_time,line) as block from entries group by own
  ), content as (
    select string_agg(block,E'\n\n' order by own desc) as schedule from sections
  )
  -- The sender caps bodies at 4,000 UTF-16 units. UTF-8 byte count is a
  -- conservative bound. Do not send a truncated tee time or a broken link.
  select case when schedule is not null then
    to_char(play_day,'FMDay, FMMonth FMDD') || E' · All times Eastern\n\n' ||
    case when octet_length(schedule) <= 3700 then schedule else 'Open the portal for your full schedule.' end ||
    E'\n\nYour matchups: https://herefordcup.github.io/portal.html\nItinerary: https://herefordcup.github.io/?day=' ||
    to_char(play_day,'YYYY-MM-DD') || '#itinerary' end from content;
$$;

-- NULL means that there is no longer a message for this member. Use the
-- same decision during expansion and again after a quota delay, opt-out or
-- reassignment. Only the worker's service-only claim returns these bodies.
create or replace function private.member_notification_body(j public.notification_jobs, golfer uuid)
returns text language plpgsql stable security invoker set search_path = pg_catalog, pg_temp as $$
declare
  recipient record;
  play_day date;
begin
  if j.status='cancelled' then return null; end if;
  select m.role,coalesce(p.reminders_enabled,true) reminders,coalesce(p.schedule_updates_enabled,true) changes,
    coalesce(p.new_member_admin_enabled,true) approvals,coalesce(p.draft_pick_channel,'email') drafts into recipient
  from public.tournament_memberships m left join public.notification_preferences p
    on p.tournament_id=m.tournament_id and p.user_id=m.user_id
  where m.tournament_id=j.tournament_id and m.user_id=golfer and m.status='active';
  if not found then return null; end if;
  if j.notification_type='draft_pick' then
    return case when j.recipient_user_id=golfer and recipient.drafts='email' then j.body end;
  elsif j.notification_type='new_member' then
    return case when recipient.role='admin' and recipient.approvals and golfer<>(j.payload->>'member_user_id')::uuid then j.body end;
  end if;
  if j.notification_type='reminder' and not recipient.reminders then return null; end if;
  if j.notification_type in ('schedule_change','cancellation') and not recipient.changes then return null; end if;
  if not public.is_hereford_cup_2027(j.tournament_id) then
    return case when j.source_type<>'itinerary_day' then j.body end;
  end if;
  if not exists (select 1 from public.tournaments t where t.id=j.tournament_id and t.status in ('setup','open','live'))
    or exists (select 1 from public.legacy_editions e where e.source_tournament_id=j.tournament_id) then return null; end if;
  if j.notification_type='reminder' then
    if j.source_type<>'itinerary_day' then return null; end if;
    play_day := (j.payload->>'play_date')::date;
    if play_day < (statement_timestamp() at time zone 'America/New_York')::date then return null; end if;
    -- If delivery was already attempted by the old worker, don't assume
    -- the recipient did not get it. A late acknowledgement is still valid.
    if exists (
      select 1 from public.notification_jobs old join public.notification_deliveries d on d.job_id=old.id
      where old.tournament_id=j.tournament_id and old.notification_type='reminder' and old.source_type in ('event','match')
        and d.recipient_user_id=golfer and d.channel='email' and d.status in ('processing','sent','unknown')
        and (coalesce((old.payload->>'starts_at')::timestamptz,old.scheduled_for+interval '12 hours')
          at time zone 'America/New_York')::date=play_day
    ) then return null; end if;
    return private.cup_day_body(j.tournament_id,golfer,play_day);
  elsif j.source_type='match' then
    if j.notification_type='cancellation' and j.payload ? 'assigned' then
      return case when (j.payload->'assigned') ? golfer::text then j.body end;
    end if;
    -- Recheck the saved lineup, not every tournament member. A later tee
    -- change or cancellation supersedes an unclaimed reschedule.
    return case when exists (
      select 1 from public.matches m join public.match_players p on p.match_id=m.id
      where m.id=j.source_id and m.tournament_id=j.tournament_id and p.user_id=golfer
        and ((j.notification_type='cancellation' and m.status='cancelled') or
          (j.notification_type='schedule_change' and m.status in ('live','scheduled')
            and m.starts_at is not distinct from (j.payload->>'new_starts_at')::timestamptz))
    ) then j.body end;
  end if;
  return j.body;
end; $$;

-- New private helpers must outlive a temporary migration installer.
do $$ declare native_owner name; fn regprocedure;
begin
  select pg_get_userbyid(proowner) into strict native_owner from pg_proc
    where oid='public.claim_notification_deliveries(integer)'::regprocedure;
  foreach fn in array array['private.cup_day_body(uuid,uuid,date)'::regprocedure,
    'private.member_notification_body(public.notification_jobs,uuid)'::regprocedure] loop
    execute format('alter function %s owner to %I',fn,native_owner);
    execute format('revoke all on function %s from public,anon,authenticated,service_role',fn);
  end loop;
end; $$;

create or replace function public.expand_notification_jobs(target_limit integer)
returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare job public.notification_jobs%rowtype;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'Service role required'; end if;
  for job in select j.* from public.notification_jobs j where j.status='queued' and j.scheduled_for<=clock_timestamp()
    order by j.scheduled_for,j.created_at,j.id for update skip locked limit target_limit loop
    insert into public.notification_deliveries(job_id,recipient_user_id,channel)
    select job.id,m.user_id,'email' from public.tournament_memberships m
    where m.tournament_id=job.tournament_id and m.status='active'
      and private.member_notification_body(job,m.user_id) is not null
    on conflict on constraint notification_delivery_recipient_channel_unique do nothing;
    update public.notification_jobs set status='expanded' where id=job.id;
  end loop;
end; $$;

create or replace function public.claim_notification_deliveries(target_limit integer default 20)
returns table(delivery_id uuid,recipient_user_id uuid,subject text,body text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if auth.role() is distinct from 'service_role' then raise exception 'Service role required'; end if;
  if target_limit is null or target_limit not between 1 and 50 then raise exception 'Claim limit must be between 1 and 50'; end if;
  update public.notification_deliveries set status=case when status='processing' then 'unknown' else 'failed' end,
    updated_at=clock_timestamp(),last_error=coalesce(last_error,'Maximum delivery attempts reached')
    where channel='email' and attempt_count>=5 and
      (status='pending' or (status='processing' and claimed_at<clock_timestamp()-interval '15 minutes'));
  perform public.expand_notification_jobs(target_limit);
  return query with candidates as materialized (
    select d.id,j.subject as mail_subject,
      case when j.status='expanded' then private.member_notification_body(j,d.recipient_user_id) end as mail_body
    from public.notification_deliveries d join public.notification_jobs j on j.id=d.job_id
    where d.channel='email' and d.attempt_count<5 and (
      (d.status='pending' and d.next_attempt_at<=clock_timestamp()) or
      (d.status='processing' and d.claimed_at<clock_timestamp()-interval '15 minutes'))
    order by case when d.status='processing' then d.claimed_at+interval '15 minutes' else d.next_attempt_at end,d.created_at,d.id
    for update of d skip locked limit target_limit
  ), decided as (
    update public.notification_deliveries d set status=case when c.mail_body is not null then 'processing'
        when d.status='processing' or d.attempt_count>0 then 'unknown' else 'suppressed' end,
      attempt_count=d.attempt_count+(c.mail_body is not null)::integer,
      claimed_at=case when c.mail_body is not null then clock_timestamp() else d.claimed_at end,
      last_error=case when c.mail_body is not null then d.last_error else coalesce(d.last_error,'Email no longer eligible; no retry') end,
      updated_at=clock_timestamp() from candidates c where d.id=c.id
      returning d.id,d.recipient_user_id,c.mail_subject,c.mail_body
  ) select d.id,d.recipient_user_id,d.mail_subject,d.mail_body from decided d where d.mail_body is not null;
end; $$;

-- Upgrade the exact active edition. Old event/match jobs are retained as
-- evidence but cannot be expanded or retried. Leave other editions, the
-- notification settings, draft, approval and change jobs alone.
do $$ declare trip uuid; start_time timestamptz;
begin
  select t.id into trip from public.tournaments t where public.is_hereford_cup_2027(t.id)
    and t.status in ('setup','open','live')
    and not exists (select 1 from public.legacy_editions e where e.source_tournament_id=t.id);
  if trip is null then return; end if;
  update public.notification_jobs set status='cancelled'
    where tournament_id=trip and notification_type='reminder' and source_type in ('event','match') and status='queued';
  update public.notification_deliveries d set status=case
      when d.status='processing' or d.attempt_count>0 or d.claimed_at is not null then 'unknown' else 'suppressed' end,
    last_error=coalesce(d.last_error,'Replaced by daily schedules; do not retry'),updated_at=clock_timestamp()
  from public.notification_jobs j where d.job_id=j.id and j.tournament_id=trip and j.notification_type='reminder'
    and j.source_type in ('event','match') and d.channel='email' and d.status in ('pending','processing');
  -- The live schedule, not the old queue, is authoritative: an optional
  -- round with published slots may have had its old TBD reminder cancelled.
  for start_time in
    select e.starts_at from public.tournament_events e where e.tournament_id=trip and e.status='scheduled'
    union select m.starts_at from public.matches m where m.tournament_id=trip and m.status in ('scheduled','live')
    union select g.starts_at from public.friday_tee_sheets s join public.friday_tee_groups g on s.id=g.sheet_id
      where s.tournament_id=trip
  loop
    perform public.enqueue_notification_job(trip,'reminder','itinerary_day',trip,null,null,null,
      jsonb_build_object('starts_at',start_time),null);
  end loop;
end; $$;

commit;
