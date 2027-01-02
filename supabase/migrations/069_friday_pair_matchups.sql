begin;

-- Carry forward 046's selected edition, totals and access and 063's itinerary.
-- Merge cards for display only: competition_cup_summary already pays each
-- settled paired nine. Adding pairs to public_segments would pay them twice.
create or replace function public.get_public_tournament_preview()
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  with selected_tournament as (
    select tournament.id, tournament.name, tournament.edition_year,
           tournament.starts_on, tournament.ends_on, tournament.status
    from public.tournaments tournament
    where tournament.starts_on is not null
      and tournament.ends_on is not null
      and tournament.status in ('setup', 'open', 'live')
      and (tournament.status = 'live'
        or tournament.ends_on >= (current_timestamp at time zone 'America/New_York')::date)
    order by
      case tournament.status when 'live' then 0 when 'open' then 1 else 2 end,
      tournament.starts_on,
      tournament.edition_year desc
    limit 1
  ),
  public_matches as (
    -- Selecting the shared Texas tee marks an unplayed squad and segment live.
    -- A submitted hole (not a tee lock or the clock) is evidence of play.
    select match_record.*, match_record.status = 'live' and exists (
      select 1 from public.texas_scramble_squads q
      where q.match_id = match_record.id
        and not exists (select 1 from public.texas_scramble_hole_scores h where h.squad_id = q.id)
    ) as tee_only
    from public.matches match_record
    cross join selected_tournament
    where match_record.tournament_id = selected_tournament.id
      and selected_tournament.status in ('open', 'live')
      and match_record.status <> 'cancelled'
      and match_record.starts_at is not null
      and (match_record.starts_at at time zone 'America/New_York')::date
          between selected_tournament.starts_on and selected_tournament.ends_on
      and exists (
        select 1
        from public.match_segments planned_segment
        where planned_segment.match_id = match_record.id
      )
  ),
  public_segments as (
    select segment.*
    from public.match_segments segment
    join public_matches match_record on match_record.id = segment.match_id
  ),
  point_summary as (
    select
      count(*) as segment_count,
      coalesce(sum(segment.point_value), 0) as planned_points,
      bool_and(segment.point_value = 1) as standard_points,
      coalesce(sum(
        case
          when segment.status = 'final' and segment.differential > 0 then segment.point_value
          when segment.status = 'final' and segment.differential = 0 then segment.point_value / 2
          else 0
        end
      ), 0) as blue_points,
      coalesce(sum(
        case
          when segment.status = 'final' and segment.differential < 0 then segment.point_value
          when segment.status = 'final' and segment.differential = 0 then segment.point_value / 2
          else 0
        end
      ), 0) as white_points
    from public_segments segment
  ),
  extra_points as materialized (
    select case when t.status in ('open', 'live') then public.competition_cup_summary(t.id) end as totals
    from selected_tournament t
  ),
  match_cards as (
    select match_record.starts_at, match_record.name, match_record.id, jsonb_build_object(
      'name', match_record.name,
      'session', match_record.session,
      'startsAt', match_record.starts_at,
      'course', course.name,
      'status', case when match_record.tee_only then 'scheduled' else match_record.status end,
      'segments', coalesce((
        select jsonb_agg(jsonb_build_object(
          'segmentNumber', segment.segment_number,
          'startHole', segment.start_hole,
          'endHole', segment.end_hole,
          'format', segment.format,
          'pointValue', segment.point_value,
          'status', case when match_record.tee_only and segment.status = 'live' then 'scheduled' else segment.status end,
          'pairings', coalesce((
            select jsonb_agg(jsonb_build_object(
              'team', pairing.side,
              -- A player may have pasted an address or account ID into their name.
              'displayName', case when pairing.display_name ~ '@|[[:xdigit:]]{8}(-[[:xdigit:]]{4}){3}-[[:xdigit:]]{12}'
                then 'Player' else pairing.display_name end
            ) order by pairing.side, pairing.display_name, pairing.profile_id)
            from (
              select assignment.side, profile.display_name, profile.id as profile_id
              from public.match_segment_players assignment
              join public.profiles profile on profile.id = assignment.user_id
              where assignment.segment_id = segment.id
            ) pairing
          ), '[]'::jsonb),
          'result', case when segment.status = 'final' then jsonb_build_object(
            'differential', segment.differential,
            'holesPlayed', segment.holes_played
          ) else null end
        ) order by segment.segment_number)
        from public_segments segment
        where segment.match_id = match_record.id
      ), '[]'::jsonb)
    ) as card
    from public_matches match_record
    left join public.courses course on course.id = match_record.course_id
    union all
    -- A pair plan has no scheduled time. Only 047's published slot binds the
    -- card to this edition and date. Never use a name or a scoring timestamp.
    select g.starts_at, '2v2 Scramble', p.id, jsonb_build_object(
      'name', '2v2 Scramble',
      'session', 'Friday afternoon',
      'startsAt', g.starts_at,
      'course', g.course_name,
      'tee', g.tee_name,
      'status', case when card.finished then 'final' when p.started_at is not null then 'live' else 'scheduled' end,
      'segments', card.segments
    )
    from selected_tournament t
    join public.friday_tee_sheets sheet on sheet.tournament_id = t.id
    join public.friday_tee_groups g on g.sheet_id = sheet.id
    join public.pair_scramble_matches p on p.id = g.pair_match_id and p.tournament_id = t.id
    cross join lateral (
      select jsonb_agg(jsonb_build_object(
        'team', player->>'side',
        'displayName', case when player->>'name' ~ '@|[[:xdigit:]]{8}(-[[:xdigit:]]{4}){3}-[[:xdigit:]]{12}'
          then 'Player' else player->>'name' end
      ) order by pos) as names
      from jsonb_array_elements(p.roster) with ordinality as assigned(player, pos)
    ) lineup
    cross join lateral (
      select bool_and(n.settled) as finished, jsonb_agg(jsonb_build_object(
        'segmentNumber', n.nine,
        'startHole', (n.nine - 1) * 9 + 1,
        'endHole', n.nine * 9,
        'format', 'pair_scramble',
        'pointValue', 1,
        -- A nine has started after the first side posts; played advances
        -- only once both sides have returned a score for the same hole.
        'status', case when n.settled then 'final' when exists (
          select 1 from public.pair_scramble_scores h
          where h.match_id = n.match_id and h.hole between (n.nine - 1) * 9 + 1 and n.nine * 9
        ) then 'live' else 'scheduled' end,
        'pairings', lineup.names,
        'result', case when n.settled then jsonb_build_object('differential', n.lead, 'holesPlayed', n.played) end
      ) order by n.nine) as segments
      from public.pair_scramble_nines n where n.match_id = p.id
      having count(*) = 2
    ) card
    where t.status in ('open', 'live')
      and sheet.play_date between t.starts_on and t.ends_on
      and (g.starts_at at time zone 'America/New_York')::date = sheet.play_date
  )
  select jsonb_build_object(
    'tournament', jsonb_build_object(
      'name', selected_tournament.name,
      'editionYear', selected_tournament.edition_year,
      'startsOn', selected_tournament.starts_on,
      'endsOn', selected_tournament.ends_on,
      'status', selected_tournament.status
    ),
    'events', coalesce((
      select jsonb_agg(jsonb_build_object(
        'title', event_record.title,
        'eventType', event_record.event_type,
        'startsAt', event_record.starts_at,
        'endsAt', event_record.ends_at,
        'timePrecision', event_record.time_precision,
        'publicDetails', event_record.public_details,
        'course', course.name,
        'isCompetitive', event_record.is_competitive
      ) || case when event_record.tee_times is null then '{}'::jsonb
        else jsonb_build_object('teeTimes', event_record.tee_times, 'startsAt', event_record.tee_times[1],
          'timePrecision', 'exact', 'course', coalesce(event_record.tee_course_label, course.name)) end
        order by coalesce(event_record.tee_times[1], event_record.starts_at), event_record.sort_order, event_record.title)
      from public.tournament_events event_record
      left join public.courses course on course.id = event_record.course_id
      where event_record.tournament_id = selected_tournament.id
        and event_record.status <> 'cancelled'
        and (event_record.starts_at at time zone 'America/New_York')::date
            between selected_tournament.starts_on and selected_tournament.ends_on
    ), '[]'::jsonb),
    'matches', coalesce((
      select jsonb_agg(card order by starts_at, name, id) from match_cards
    ), '[]'::jsonb),
    'totals', jsonb_build_object(
      'blue', point_summary.blue_points + coalesce((extra_points.totals ->> 'blue')::numeric, 0),
      'white', point_summary.white_points + coalesce((extra_points.totals ->> 'white')::numeric, 0),
      'target', case
        when point_summary.segment_count > 0 and point_summary.standard_points
          then point_summary.planned_points / 2 + 0.5
        else null
      end
    )
  )
  from selected_tournament
  cross join point_summary cross join extra_points;
$$;

revoke all on function public.get_public_tournament_preview() from public, anon, authenticated;
grant execute on function public.get_public_tournament_preview() to anon, authenticated;

-- PostgREST computed field on the member's matches read, in the same snapshot
-- as status. A caller can construct a composite value: verify both IDs against
-- storage. No eligible squad or membership means NULL, not an unplayed tee.
create or replace function public.cup_texas_started(public.matches)
returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select from public.texas_scramble_hole_scores h where h.squad_id = q.id)
  from public.matches m
  join public.texas_scramble_squads q on q.match_id = m.id
  join public.texas_scramble_sessions s on s.id = q.session_id and s.tournament_id = m.tournament_id
  join public.tournaments t on t.id = m.tournament_id
  where m.id = ($1).id and m.tournament_id = ($1).tournament_id and m.format = 'scramble'
    and t.status in ('setup','open','live') and public.is_hereford_cup_2027(t.id)
    and auth.uid() is not null and public.has_tournament_access(t.id);
$$;

-- Keep the same durable reader as the authenticated tee sheet, not the installer.
do $$
declare reader name;
begin
  select pg_get_userbyid(proowner) into strict reader from pg_proc
    where oid = 'public.get_friday_tee_sheet(uuid)'::regprocedure;
  execute format('alter function public.cup_texas_started(public.matches) owner to %I', reader);
end;
$$;
revoke all on function public.cup_texas_started(public.matches) from public, anon, authenticated, service_role;
grant execute on function public.cup_texas_started(public.matches) to authenticated;
commit;
