begin;

-- The existing starts_at/time_precision remain the organizer and notification anchors.
alter table public.tournament_events
  add column if not exists tee_times timestamptz[],
  add column if not exists tee_course_label text;

-- IF NOT EXISTS permits replay, not an incompatible column from a partial install.
do $$
begin
  if (select count(*) from pg_catalog.pg_attribute a where a.attrelid = 'public.tournament_events'::regclass
      and not a.attisdropped and not a.attnotnull and not a.atthasdef and a.atttypmod = -1
      and ((a.attname = 'tee_times' and a.atttypid = 'timestamptz[]'::regtype and a.attndims = 1)
        or (a.attname = 'tee_course_label' and a.atttypid = 'text'::regtype))) <> 2 then
    raise exception 'Unexpected itinerary tee column definitions';
  end if;
end;
$$;

-- Existing organizer forms edit the single schedule anchor; they need not know about tee lists.
create or replace function public.prepare_itinerary_tee_times()
returns trigger language plpgsql security invoker set search_path = pg_catalog as $$
declare
  venue_changed boolean;
  slot timestamptz;
  previous_slot timestamptz;
  local_day date;
begin
  if tg_op = 'UPDATE' and old.tee_times is not null then
    venue_changed := (new.tournament_id, new.title, new.event_type, new.course_id)
      is distinct from (old.tournament_id, old.title, old.event_type, old.course_id);
    if new.tee_times is not distinct from old.tee_times and (venue_changed or
      (new.starts_at, new.ends_at, new.time_precision, new.status, new.is_competitive) is distinct from
      (old.starts_at, old.ends_at, old.time_precision, old.status, old.is_competitive)) then
      new.tee_times := null;
    end if;
    if venue_changed and new.tee_course_label is not distinct from old.tee_course_label then
      new.tee_course_label := null;
    end if;
  end if;
  if new.tee_times is null then
    new.tee_course_label := null;
    return new;
  end if;

  -- A nonempty one-based vector makes [1] the earliest slot in both projections.
  if array_ndims(new.tee_times) is distinct from 1 or array_lower(new.tee_times, 1) <> 1 then
    raise exception 'Tee times must be a nonempty one-dimensional list' using errcode = '23514';
  end if;
  local_day := (new.starts_at at time zone 'America/New_York')::date;
  foreach slot in array new.tee_times loop
    if slot is null or not isfinite(slot) or slot <= previous_slot or
        (slot at time zone 'America/New_York')::date <> local_day then
      raise exception 'Tee times must be distinct increasing instants on the event’s Eastern day' using errcode = '23514';
    end if;
    previous_slot := slot;
  end loop;
  new.tee_course_label := nullif(btrim(new.tee_course_label), '');
  return new;
end;
$$;
revoke all on function public.prepare_itinerary_tee_times() from public, anon, authenticated, service_role;
create or replace trigger prepare_itinerary_tee_times before insert or update on public.tournament_events
for each row execute function public.prepare_itinerary_tee_times();

-- Only the canonical, active trip. An empty install or an archive has nothing to publish.
do $publish$
declare
  trip record;
  change record;
  event_row public.tournament_events%rowtype;
  optional_round constant text := 'Optional, non-competition round.';
  writes integer := 0;
begin
  select id, starts_on, ends_on into trip from public.tournaments
  where slug = 'hereford-cup-2027' and edition_year = 2027 and status in ('setup', 'open', 'live') for share;
  if not found then return; end if;
  -- Organizers can save a lineup before setting trip dates or adding any itinerary events.
  if trip.starts_on is null and trip.ends_on is null and not exists (
    select 1 from public.tournament_events where tournament_id = trip.id
  ) then return; end if;
  if trip.starts_on is distinct from date '2027-03-18' or trip.ends_on is distinct from date '2027-03-21' then
    raise exception 'Canonical trip dates changed; no tee times published';
  end if;

  for change in select * from (values
    ('The Matchbox', timestamptz '2027-03-18 16:32-04', 'exact',
      optional_round || ' Tobacco Road''s 12-hole par-3 course. One foursome.',
      array['2027-03-18 11:52-04', '2027-03-18 16:32-04']::timestamptz[], 'Tobacco Road’s 12-hole par-3 course.'),
    ('Tobacco Road', timestamptz '2027-03-18 13:00-04', 'tbd', optional_round,
      array['2027-03-18 14:12-04', '2027-03-18 14:24-04', '2027-03-18 14:36-04']::timestamptz[], null)
  ) as approved(title, anchor, precision, previous_details, slots, course_label) loop
    -- Count by identity/day *before* checking the exact old time: a second round is ambiguous.
    begin
      select e.* into strict event_row from public.tournament_events e
      where e.tournament_id = trip.id and e.title = change.title and e.event_type = 'golf'
        and e.status = 'scheduled' and not e.is_competitive
        and (e.starts_at at time zone 'America/New_York')::date = date '2027-03-18' for update;
    exception when no_data_found or too_many_rows then
      raise exception 'Expected one scheduled Thursday golf event: %', change.title;
    end;
    if event_row.starts_at <> change.anchor or event_row.time_precision <> change.precision or event_row.ends_at is not null then
      raise exception 'Schedule changed for %; no tee times published', change.title;
    end if;
    if event_row.tee_times = change.slots and event_row.tee_course_label is not distinct from change.course_label
        and event_row.public_details = optional_round then continue; end if;
    if event_row.public_details is distinct from change.previous_details or event_row.tee_times is not null
        or event_row.tee_course_label is not null then
      raise exception 'Public itinerary details changed for %; no tee times published', change.title;
    end if;

    -- 017 runs even on a copy-only update. An existing exact key (including a cancelled
    -- reminder) makes its INSERT ... ON CONFLICT DO NOTHING inert. Never backfill a job.
    perform 1 from public.notification_jobs j
    where j.tournament_id = trip.id and j.source_type = 'event' and j.source_id = event_row.id
      and j.notification_type = 'reminder'
      and j.idempotency_key = format('event-reminder:%s:%s', event_row.id, extract(epoch from event_row.starts_at))
    for share;
    if not found then raise exception 'Missing existing reminder for %; no tee times published', change.title; end if;

    update public.tournament_events set tee_times = change.slots, tee_course_label = change.course_label,
      public_details = optional_round where id = event_row.id;
    writes := writes + 1;
  end loop;
  if writes = 1 then raise exception 'Partially published itinerary; no tee times updated'; end if;
end;
$publish$;

-- Extend only the events aggregate of 046. CREATE OR REPLACE retains the RPC's identity,
-- ownership and grants. An unknown or ambiguous projection aborts the whole migration.
do $projection$
declare
  definition text := replace(pg_get_functiondef('public.get_public_tournament_preview()'::regprocedure), E'\r\n', E'\n');
  event_fields constant text := replace($fields$'startsAt', event_record.starts_at,
        'endsAt', event_record.ends_at,
        'timePrecision', event_record.time_precision,
        'publicDetails', event_record.public_details,
        'course', course.name,
        'isCompetitive', event_record.is_competitive
      )$fields$, E'\r\n', E'\n');
  previous constant text := event_fields || ' order by event_record.starts_at, event_record.sort_order, event_record.title)';
  revised constant text := event_fields || replace($grouped$ || case when event_record.tee_times is null then '{}'::jsonb
        else jsonb_build_object('teeTimes', event_record.tee_times, 'startsAt', event_record.tee_times[1],
          'timePrecision', 'exact', 'course', coalesce(event_record.tee_course_label, course.name)) end
        order by coalesce(event_record.tee_times[1], event_record.starts_at), event_record.sort_order, event_record.title)$grouped$, E'\r\n', E'\n');
  old_count integer := (length(definition) - length(replace(definition, previous, ''))) / length(previous);
  new_count integer := (length(definition) - length(replace(definition, revised, ''))) / length(revised);
begin
  if old_count = 1 and new_count = 0 then
    execute replace(definition, previous, revised);
  elsif old_count <> 0 or new_count <> 1 then
    raise exception 'Unexpected public itinerary projection; no tee times published';
  end if;
end;
$projection$;

commit;
