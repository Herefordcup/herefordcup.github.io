-- Copy only, on the three named events in the Pinehurst arrival-day itinerary.
-- One atomic statement: a missing/ambiguous row or an organizer edit leaves all three alone.
do $$
declare
  trip_id uuid;
  change record;
  event_row public.tournament_events%rowtype;
  matchbox_note constant text := 'Tobacco Road''s 12-hole par-3 course. One foursome.';
begin
  select id into trip_id from public.tournaments
  where slug = 'hereford-cup-2027' and edition_year = 2027
    and starts_on = date '2027-03-18' and ends_on = date '2027-03-21'
    and status in ('setup','open','live') for share;
  if not found then return; end if; -- No seeded trip on an empty install; never edit an archive.

  for change in select * from (values
    ('The Matchbox', 'golf', matchbox_note, 'Optional, non-competition round. ' || matchbox_note),
    ('Thistle Dhu putting course', 'activity', null, 'Optional.'),
    ('Dinner at The Deuce', 'meal', null, 'Optional.')
  ) as copy(title, kind, previous_note, new_note) loop
    begin
      select e.* into strict event_row from public.tournament_events e
      where e.tournament_id = trip_id and e.title = change.title and e.event_type = change.kind
        and (e.starts_at at time zone 'America/New_York')::date = date '2027-03-18'
        and e.status = 'scheduled' and not e.is_competitive for update;
    exception when no_data_found or too_many_rows then
      raise exception 'Expected one scheduled Thursday event: %', change.title;
    end;
    if event_row.public_details = change.new_note then continue; end if;
    if event_row.public_details is distinct from change.previous_note then
      raise exception 'Existing public details have changed for %; no itinerary notes updated', change.title;
    end if;

    -- Even metadata-only edits pass through 017's reminder trigger. Retain its normal
    -- behavior, but never let this copy edit create a missing future reminder.
    if event_row.starts_at > clock_timestamp() then
      perform 1 from public.notification_jobs j
      where j.tournament_id = trip_id and j.source_type = 'event' and j.source_id = event_row.id
        and j.notification_type = 'reminder'
        and j.idempotency_key = format('event-reminder:%s:%s', event_row.id, extract(epoch from event_row.starts_at))
      for key share;
      if not found then raise exception 'Missing existing reminder for %; no itinerary notes updated', change.title; end if;
    end if;
    update public.tournament_events set public_details = change.new_note where id = event_row.id;
  end loop;
end; $$;
