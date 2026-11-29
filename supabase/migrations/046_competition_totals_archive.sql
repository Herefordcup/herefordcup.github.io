-- Additive Cup scoring; 044/045 own the source records, readiness and corrections.
-- No data is created, rewritten or published when this migration is applied.
begin;

-- A generated result is either one real match segment or one typed Cup award,
-- never both. Historical/manual rows keep all existing values and null new fields.
alter table public.legacy_results
  add column if not exists source_type text,
  add column if not exists source_id uuid,
  add column if not exists source_display_order integer;
alter table public.legacy_results drop constraint if exists legacy_results_competition_source_check;
alter table public.legacy_results add constraint legacy_results_competition_source_check check (
  (source_type is null and source_id is null and source_display_order is null) or
  (source_type is not null and source_type in ('pair_scramble','skills') and source_id is not null
   and source_display_order is not null and source_match_id is null and source_segment_id is null)
);
create unique index if not exists legacy_results_competition_source_unique
  on public.legacy_results(source_type, source_id) where source_id is not null;
-- Four real names plus the nine/place can exceed the old manual label limit.
-- Preserve them verbatim without relaxing the limit for any manual/segment row.
alter table public.legacy_results drop constraint if exists legacy_results_label_check;
alter table public.legacy_results add constraint legacy_results_label_check check (
  length(btrim(label)) >= 1 and (source_id is not null or length(btrim(label)) <= 160)
);

-- Several full player names from an authoritative team segment may not fit
-- a manual entry field. Keep the 160-character bound on every non-segment row.
alter table public.legacy_results drop constraint if exists legacy_results_cardinal_entry_check;
alter table public.legacy_results add constraint legacy_results_cardinal_entry_check
  check (source_segment_id is not null or cardinal_entry is null or char_length(btrim(cardinal_entry)) <= 160);
alter table public.legacy_results drop constraint if exists legacy_results_silver_entry_check;
alter table public.legacy_results add constraint legacy_results_silver_entry_check
  check (source_segment_id is not null or silver_entry is null or char_length(btrim(silver_entry)) <= 160);

create or replace view public.competition_cup_events with (security_invoker = true) as
  select 'pair_scramble'::text as source_type, tournament_id, event_id, finished, false as no_cup_awards from public.pair_scramble_cup_events
  union all
  select 'skills'::text, tournament_id, event_id, finished, no_cup_awards from public.skills_cup_events;
create or replace view public.competition_cup_rows with (security_invoker = true) as
  select 'pair_scramble'::text as source_type, tournament_id, source_id, display_order, event_name, result_label, blue_points, white_points
  from public.pair_scramble_cup_rows
  union all
  select 'skills'::text, tournament_id, source_id, display_order, event_name, result_label, blue_points, white_points
  from public.skills_cup_rows;
revoke all on public.competition_cup_events, public.competition_cup_rows from public, anon, authenticated, service_role;

-- Keep zero distinct from a broken source contract. A provider may expose confirmed
-- results while other events are pending. It alone determines which are confirmed.
create or replace function public.competition_cup_summary(target_tournament_id uuid)
returns jsonb language plpgsql stable set search_path = pg_catalog, public as $$
declare
  totals jsonb;
  invalid boolean;
begin
  with events as materialized (
    select * from public.competition_cup_events where tournament_id = target_tournament_id
  ), awards as materialized (
    select * from public.competition_cup_rows where tournament_id = target_tournament_id
  )
  select jsonb_build_object('blue', coalesce((select sum(blue_points) from awards), 0),
                            'white', coalesce((select sum(white_points) from awards), 0),
                            'event_count', (select count(*) from events),
                            'pending_count', (select count(*) from events where not finished)),
         exists (select 1 from events group by source_type, event_id
                 having event_id is null or count(*) <> 1 or bool_or(finished is null or no_cup_awards is null or (no_cup_awards and not finished)))
      or exists (select 1 from awards group by source_type, source_id having source_id is null or count(*) <> 1)
      or exists (select 1 from events e join public.competition_cup_events other using (source_type,event_id)
                 where other.tournament_id is distinct from target_tournament_id)
      or exists (select 1 from awards a join public.competition_cup_rows other using (source_type,source_id)
                 where other.tournament_id is distinct from target_tournament_id)
      or exists (select 1 from awards a join public.legacy_results r using (source_type,source_id)
                 join public.legacy_editions e on e.id = r.edition_id
                 where e.source_tournament_id is distinct from target_tournament_id)
      or exists (select 1 from awards a where a.display_order is null
                   or nullif(btrim(a.event_name), '') is null or nullif(btrim(a.result_label), '') is null
                   or a.blue_points is null or a.white_points is null
                   or not (a.blue_points >= 0 and a.blue_points < 'Infinity'::numeric and mod(a.blue_points, 0.5) = 0)
                   or not (a.white_points >= 0 and a.white_points < 'Infinity'::numeric and mod(a.white_points, 0.5) = 0)
                   or not exists (select 1 from events e where e.source_type = a.source_type))
      -- A cancellation or explicitly non-counting podium is finished with no
      -- award rows. Other finished events must still be backed by real results.
      or exists (select 1 from events e where e.finished and not e.no_cup_awards group by e.source_type
                 having count(*) > (select count(*) from awards a where a.source_type = e.source_type))
  into totals, invalid;
  if invalid then raise exception 'Conflicting or incomplete competition result ledger'; end if;
  return totals;
end;
$$;
revoke all on function public.competition_cup_summary(uuid) from public, anon, authenticated, service_role;

create or replace function public.get_competition_totals(target_tournament_id uuid)
returns jsonb language plpgsql stable security definer set search_path = pg_catalog, public as $$
begin
  if auth.uid() is null or not (public.has_tournament_access(target_tournament_id) or public.is_admin())
     or not exists (select 1 from public.tournaments t where t.id = target_tournament_id) then
    raise exception 'Approved tournament access required' using errcode = '42501';
  end if;
  return public.competition_cup_summary(target_tournament_id);
end;
$$;
revoke all on function public.get_competition_totals(uuid) from public, anon, authenticated, service_role;
grant execute on function public.get_competition_totals(uuid) to authenticated;

-- Explicit 027/040 public allowlist: matches and additive scores use the very
-- same selected UUID. Never find a tournament by its public label or edition year.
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
    select match_record.*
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
      ) order by event_record.starts_at, event_record.sort_order, event_record.title)
      from public.tournament_events event_record
      left join public.courses course on course.id = event_record.course_id
      where event_record.tournament_id = selected_tournament.id
        and event_record.status <> 'cancelled'
        and (event_record.starts_at at time zone 'America/New_York')::date
            between selected_tournament.starts_on and selected_tournament.ends_on
    ), '[]'::jsonb),
    'matches', coalesce((
      select jsonb_agg(jsonb_build_object(
        'name', match_record.name,
        'session', match_record.session,
        'startsAt', match_record.starts_at,
        'course', course.name,
        'status', match_record.status,
        'segments', coalesce((
          select jsonb_agg(jsonb_build_object(
            'segmentNumber', segment.segment_number,
            'startHole', segment.start_hole,
            'endHole', segment.end_hole,
            'format', segment.format,
            'pointValue', segment.point_value,
            'status', segment.status,
            'pairings', coalesce((
              select jsonb_agg(jsonb_build_object(
                'team', pairing.side,
                'displayName', pairing.display_name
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
      ) order by match_record.starts_at, match_record.name)
      from public_matches match_record
      left join public.courses course on course.id = match_record.course_id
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

-- Keep 041's real segment/Texas scorecard projection. Award rows do not create
-- matches or personal rounds. The same canonical row set drives publication and replay.
create or replace view public.competition_archive_lines with (security_invoker = true) as
with ranked_matches as (
    select
      match_record.id,
      match_record.tournament_id,
      match_record.name,
      row_number() over (partition by match_record.tournament_id order by match_record.starts_at nulls last, match_record.name, match_record.id) as round_number,
      (
        select string_agg(format_name, ' / ' order by format_order)
        from (
          select distinct
            case segment.format
              when 'singles' then 'Singles'
              when 'fourball' then 'Four-Ball'
              when 'foursomes' then 'Foursomes'
              when 'scramble' then 'Texas Scramble'
            end as format_name,
            case segment.format
              when 'fourball' then 1
              when 'foursomes' then 2
              when 'singles' then 3
              when 'scramble' then 4
            end as format_order
          from public.match_segments segment
          where segment.match_id = match_record.id
        ) formats
      ) as game_style
    from public.matches match_record
  ), all_lines(tournament_id, label, cardinal_entry, silver_entry, result, round_sort, event_group,
             format_label, handicap_allowance, points_available, cardinal_points, silver_points, confidence,
             source_note, public_visible, source_match_id, source_segment_id, source_type, source_id, source_display_order) as (
  select
    ranked_match.tournament_id,
    ranked_match.name || ' - ' || case segment_record.format
      when 'singles' then '1v1'
      when 'fourball' then '2v2 Best Ball'
      when 'foursomes' then '2v2 Foursomes'
      when 'scramble' then (case when segment_squad.squad_size = 2 then '2-player' else '4-player' end) || ' Texas Scramble'
    end,
    (
      select string_agg(trim(profile.display_name), ' & ' order by assignment.playing_order, profile.display_name, profile.id)
      from public.match_segment_players assignment
      join public.profiles profile on profile.id = assignment.user_id
      where assignment.segment_id = segment_record.id and assignment.side = 'cardinal'
    ),
    (
      select string_agg(trim(profile.display_name), ' & ' order by assignment.playing_order, profile.display_name, profile.id)
      from public.match_segment_players assignment
      join public.profiles profile on profile.id = assignment.user_id
      where assignment.segment_id = segment_record.id and assignment.side = 'silver'
    ),
    case
      when segment_record.format = 'scramble' then
        (case when segment_record.differential > 0 then 'Blue' else 'White' end)
        || ' earns ' || regexp_replace(segment_record.point_value::text, '\.?0+$', '')
        || ' point' || case when segment_record.point_value = 1 then '' else 's' end
        || ' at ' || greatest(0, segment_squad.par_total - segment_squad.net_score)::text || ' under net par'
      when segment_record.differential = 0 then 'Match Halved'
      when segment_record.differential > 0 then 'Blue wins ' || case
        when segment_record.holes_played < segment_record.end_hole - segment_record.start_hole + 1
          then abs(segment_record.differential)::text || ' & '
            || (segment_record.end_hole - segment_record.start_hole + 1 - segment_record.holes_played)::text
        when abs(segment_record.differential) = 1 then '1 Up'
        else abs(segment_record.differential)::text || ' Up'
      end
      else 'White wins ' || case
        when segment_record.holes_played < segment_record.end_hole - segment_record.start_hole + 1
          then abs(segment_record.differential)::text || ' & '
            || (segment_record.end_hole - segment_record.start_hole + 1 - segment_record.holes_played)::text
        when abs(segment_record.differential) = 1 then '1 Up'
        else abs(segment_record.differential)::text || ' Up'
      end
    end,
    ranked_match.round_number::integer * 100 + segment_record.segment_number,
    'Round ' || ranked_match.round_number || ' - ' || ranked_match.game_style,
    (case segment_record.format
      when 'singles' then '1v1'
      when 'fourball' then '2v2 Best Ball'
      when 'foursomes' then '2v2 Foursomes'
      when 'scramble' then (case when segment_squad.squad_size = 2 then '2-player' else '4-player' end) || ' Texas Scramble'
    end) || case
      when segment_record.start_hole = 1 and segment_record.end_hole = 18 then ''
      when segment_record.start_hole = 1 then ' - Front 9'
      when segment_record.end_hole = 18 then ' - Back 9'
      else ' - Holes ' || segment_record.start_hole || '-' || segment_record.end_hole
    end,
    case when segment_record.format = 'scramble' then 'WHS team allowance'
      when segment_record.scoring_mode = 'net'
        then regexp_replace(segment_record.handicap_allowance::text, '\.?0+$', '') || '%'
      else null end,
    segment_record.point_value,
    case when segment_record.differential > 0 then segment_record.point_value
         when segment_record.differential = 0 then segment_record.point_value / 2
         else 0 end,
    case when segment_record.differential < 0 then segment_record.point_value
         when segment_record.differential = 0 then segment_record.point_value / 2
         else 0 end,
    'confirmed',
    null,
    true,
    segment_record.match_id,
    segment_record.id,
    null::text, null::uuid, null::integer
  from public.match_segments segment_record
  join ranked_matches ranked_match on ranked_match.id = segment_record.match_id
  left join public.texas_scramble_squads segment_squad on segment_squad.segment_id = segment_record.id
  union all
  select r.tournament_id, r.result_label, null, null,
    case when r.blue_points > r.white_points then 'Blue awarded points'
         when r.white_points > r.blue_points then 'White awarded points'
         when r.blue_points = 0 then 'No points awarded' else 'Points split' end,
    null, r.event_name, r.event_name, null, r.blue_points + r.white_points, r.blue_points, r.white_points,
    'confirmed', null, true, null, null, r.source_type, r.source_id, r.display_order
  from public.competition_cup_rows r
)
select tournament_id, label, cardinal_entry, silver_entry, result,
  coalesce(round_sort, coalesce(max(round_sort) over (partition by tournament_id), 0)
    + row_number() over (partition by tournament_id, (source_type is null)
                         order by source_type, source_display_order, source_id))::integer as sort_order,
  event_group, format_label, handicap_allowance, points_available, cardinal_points, silver_points, confidence,
  source_note, public_visible, source_match_id, source_segment_id, source_type, source_id, source_display_order
from all_lines;
revoke all on public.competition_archive_lines from public, anon, authenticated, service_role;

-- Keep 037's edition/story rules and segment provenance guards. Extend them for
-- real non-segment sources. A client-set GUC alone is not write authority.
create or replace function public.protect_competition_archive() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public as $$
declare
  context_id text := nullif(current_setting('app.completing_tournament_archive', true), '');
  target_edition public.legacy_editions%rowtype;
begin
  -- This INVOKER trigger checks the execution context of the write, not the
  -- member's identity. The completion RPC separately authorizes the JWT's actor.
  if context_id is not null and current_user <> (
    select pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid = 'public.complete_tournament_archive(uuid)'::regprocedure
  ) then raise exception 'Generated Past Trips provenance requires tournament completion'; end if;
  if tg_table_name = 'legacy_results' then
    if tg_op <> 'INSERT' and (old.source_id is not null or old.source_segment_id is not null) then
      raise exception 'Generated Past Trips results cannot be changed or deleted';
    end if;
    if tg_op <> 'DELETE' then
      -- Serialize manual additions/moves with the publisher's edition FOR UPDATE.
      select e.* into target_edition from public.legacy_editions e where e.id = new.edition_id for key share;
      if target_edition.source_tournament_id is not null then
        raise exception 'Generated Past Trips results cannot be added or changed manually';
      end if;
      if new.source_id is not null then
        if tg_op <> 'INSERT' or context_id is null then
          raise exception 'Generated Past Trips provenance requires tournament completion';
        end if;
        if not exists (
          select 1 from public.competition_cup_rows r join public.tournaments t on t.id = r.tournament_id
          where r.source_type = new.source_type and r.source_id = new.source_id and t.id::text = context_id
            and t.edition_year = target_edition.edition_year
        ) then raise exception 'Competition source and archive edition conflict'; end if;
      end if;
    end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;
revoke all on function public.protect_competition_archive() from public, anon, authenticated, service_role;
drop trigger if exists guard_competition_archive_results on public.legacy_results;
create trigger guard_competition_archive_results before insert or update or delete on public.legacy_results
for each row execute function public.protect_competition_archive();
drop trigger if exists guard_competition_archive_edition_context on public.legacy_editions;
create trigger guard_competition_archive_edition_context before insert or update or delete on public.legacy_editions
for each row execute function public.protect_competition_archive();

create or replace function public.complete_tournament_archive(target_tournament_id uuid)
returns public.legacy_editions language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  tournament_record public.tournaments%rowtype;
  edition_record public.legacy_editions%rowtype;
  extra jsonb;
  lines public.competition_archive_lines[];
  expected_points_value numeric;
  cardinal_total_value numeric;
  silver_total_value numeric;
  winner_value text;
  runner_up_value text;
  final_score_value text;
begin
  perform pg_advisory_xact_lock(
    hashtextextended(target_tournament_id::text, 0)
  );

  select tournament.* into tournament_record
  from public.tournaments tournament
  where tournament.id = target_tournament_id
  for update;
  if tournament_record.id is null then raise exception 'Tournament not found'; end if;
  if auth.uid() is null or not public.is_tournament_admin(tournament_record.id) then
    raise exception 'Administrator access required';
  end if;
  if tournament_record.status not in ('open', 'live', 'complete') then
    raise exception 'Only an open or live tournament can be completed';
  end if;

  perform locked_match.id
  from public.matches locked_match
  where locked_match.tournament_id = target_tournament_id
  order by locked_match.starts_at nulls last, locked_match.name, locked_match.id
  for update;

  perform locked_segment.id
  from public.match_segments locked_segment
  join public.matches locked_match on locked_match.id = locked_segment.match_id
  where locked_match.tournament_id = target_tournament_id
  order by locked_segment.match_id, locked_segment.segment_number, locked_segment.id
  for update of locked_segment;

  perform locked_assignment.segment_id
  from public.match_segment_players locked_assignment
  join public.match_segments locked_segment on locked_segment.id = locked_assignment.segment_id
  join public.matches locked_match on locked_match.id = locked_segment.match_id
  where locked_match.tournament_id = target_tournament_id
  order by locked_assignment.segment_id, locked_assignment.playing_order, locked_assignment.user_id
  for update of locked_assignment;

  -- All additive provider writers take this same tournament lock before their
  -- own records and refuse writes after publication. Only started events gate it.
  extra := public.competition_cup_summary(target_tournament_id);
  if (extra ->> 'pending_count')::bigint > 0 then
    raise exception 'Pending competition events must be finished before tournament completion';
  end if;
  if (extra ->> 'event_count')::bigint = 0 and not exists (
    select 1 from public.matches m where m.tournament_id = target_tournament_id
  ) then raise exception 'No tournament matches are available to archive'; end if;

  if exists (
    select 1 from public.matches match_record
    where match_record.tournament_id = target_tournament_id
      and match_record.status <> 'final'
  ) then
    raise exception 'Every tournament match must be finalized';
  end if;

  if exists (
    select 1
    from public.match_segments segment_record
    join public.matches match_record on match_record.id = segment_record.match_id
    where match_record.tournament_id = target_tournament_id
      and segment_record.status <> 'final'
  ) then
    raise exception 'Every tournament segment must be finalized';
  end if;

  if exists (
    select 1
    from public.match_segments segment_record
    join public.matches match_record on match_record.id = segment_record.match_id
    where match_record.tournament_id = target_tournament_id
      and segment_record.format not in ('singles', 'fourball', 'foursomes', 'scramble')
  ) then
    raise exception 'Only Singles, Four-Ball, Foursomes, and Texas Scramble segments can be archived';
  end if;

  if exists (
    select 1
    from public.match_segments segment_record
    join public.matches match_record on match_record.id = segment_record.match_id
    where match_record.tournament_id = target_tournament_id
      and (
        segment_record.holes_played < 1
        or segment_record.holes_played > segment_record.end_hole - segment_record.start_hole + 1
        or abs(segment_record.differential) > segment_record.end_hole - segment_record.start_hole + 1
        or (
          segment_record.holes_played < segment_record.end_hole - segment_record.start_hole + 1
          and abs(segment_record.differential)
            <= segment_record.end_hole - segment_record.start_hole + 1 - segment_record.holes_played
        )
      )
  ) then
    raise exception 'Segment final results are not valid completed match-play results';
  end if;

  if exists (
    select 1
    from public.match_segments segment_record
    join public.matches match_record on match_record.id = segment_record.match_id
    where match_record.tournament_id = target_tournament_id
      and (
        (segment_record.format = 'scramble' and not exists (
          select 1
          from public.match_segment_players assignment
          join public.profiles profile on profile.id = assignment.user_id
          where assignment.segment_id = segment_record.id
            and assignment.side = case when segment_record.differential > 0 then 'cardinal' else 'silver' end
            and nullif(trim(profile.display_name), '') is not null
        ))
        or (segment_record.format <> 'scramble' and (
          not exists (
            select 1
            from public.match_segment_players assignment
            join public.profiles profile on profile.id = assignment.user_id
            where assignment.segment_id = segment_record.id
              and assignment.side = 'cardinal'
              and nullif(trim(profile.display_name), '') is not null
          )
          or not exists (
            select 1
            from public.match_segment_players assignment
            join public.profiles profile on profile.id = assignment.user_id
            where assignment.segment_id = segment_record.id
              and assignment.side = 'silver'
              and nullif(trim(profile.display_name), '') is not null
          )
        ))
      )
  ) then
    raise exception 'Every archived segment requires its named scoring participants';
  end if;

  if exists (select 1 from public.matches m where m.tournament_id = target_tournament_id
             and not exists (select 1 from public.match_segments s where s.match_id = m.id)) then
    raise exception 'No finalized tournament segments are available for a tournament match';
  end if;
  select edition.* into edition_record
  from public.legacy_editions edition
  where edition.source_tournament_id = target_tournament_id
  for update;

  if edition_record.id is null then
    select edition.* into edition_record
    from public.legacy_editions edition
    where edition.edition_year = tournament_record.edition_year
    for update;
  end if;

  if edition_record.id is null then
    raise exception 'A planned Past Trips edition is required before tournament completion';
  end if;
  if edition_record.edition_year <> tournament_record.edition_year
     or (edition_record.source_tournament_id is not null and
         (edition_record.source_tournament_id <> target_tournament_id or tournament_record.status <> 'complete')) then
    raise exception 'Archive edition conflicts with authoritative completion';
  end if;
  if edition_record.source_tournament_id is null and (
    edition_record.status <> 'planned'
    or edition_record.winner_name is not null
    or edition_record.runner_up_name is not null
    or edition_record.final_score is not null
    or edition_record.expected_points is not null
    or edition_record.cardinal_total is not null
    or edition_record.silver_total is not null
    or edition_record.score_confidence <> 'unresolved'
    or exists (select 1 from public.legacy_results result where result.edition_id = edition_record.id)
  ) then
    raise exception 'Archive edition conflicts with authoritative completion';
  end if;

  -- Materialize once under the tournament lock so publication, reconciliation and
  -- replay use exactly the same rows (including the names seen in this snapshot).
  select array_agg(l order by l.sort_order, l.source_segment_id, l.source_id) into lines
  from public.competition_archive_lines l where l.tournament_id = target_tournament_id;
  if coalesce(cardinality(lines), 0) = 0 then raise exception 'No confirmed results are available to archive'; end if;
  select sum(l.points_available), sum(l.cardinal_points), sum(l.silver_points)
    into expected_points_value, cardinal_total_value, silver_total_value from unnest(lines) l;
  if cardinal_total_value + silver_total_value is distinct from expected_points_value then
    raise exception 'Authoritative tournament points do not reconcile';
  end if;
  if cardinal_total_value > silver_total_value then winner_value := 'Blue'; runner_up_value := 'White';
  elsif silver_total_value > cardinal_total_value then winner_value := 'White'; runner_up_value := 'Blue';
  end if;
  final_score_value := 'Blue ' || trim_scale(cardinal_total_value)::text || ' - White ' || trim_scale(silver_total_value)::text;

  if tournament_record.status = 'complete' then
    if edition_record.source_tournament_id is distinct from target_tournament_id
       or (edition_record.status, edition_record.published, edition_record.score_confidence,
           edition_record.expected_points, edition_record.cardinal_total, edition_record.silver_total,
           edition_record.winner_name, edition_record.runner_up_name, edition_record.final_score)
          is distinct from ('completed'::text, true, 'confirmed'::text, expected_points_value, cardinal_total_value,
                            silver_total_value, winner_value, runner_up_value, final_score_value) then
      raise exception 'Completed tournament archive has drifted from authoritative results';
    end if;
  else
    perform set_config('app.completing_tournament_archive', target_tournament_id::text, true);
    insert into public.legacy_results(
      edition_id, label, cardinal_entry, silver_entry, result, sort_order, event_group, format_label,
      handicap_allowance, points_available, cardinal_points, silver_points, confidence, source_note,
      public_visible, source_match_id, source_segment_id, source_type, source_id, source_display_order
    ) select
      edition_record.id, l.label, l.cardinal_entry, l.silver_entry, l.result, l.sort_order,
      l.event_group, l.format_label, l.handicap_allowance, l.points_available, l.cardinal_points,
      l.silver_points, l.confidence, l.source_note, l.public_visible, l.source_match_id,
      l.source_segment_id, l.source_type, l.source_id, l.source_display_order
    from unnest(lines) l;
  end if;

  -- Compare every persisted source in both directions. Counts and edition totals
  -- alone miss exchanged winners, renamed entrants, extra zero-point rows, etc.
  if exists (
    select 1 from unnest(lines) wanted
    full join (
      select target_tournament_id as tournament_id,
        r.label, r.cardinal_entry, r.silver_entry, r.result, r.sort_order, r.event_group, r.format_label,
        r.handicap_allowance, r.points_available, r.cardinal_points, r.silver_points, r.confidence,
        r.source_note, r.public_visible, r.source_match_id, r.source_segment_id, r.source_type,
        r.source_id, r.source_display_order
      from public.legacy_results r where r.edition_id = edition_record.id
    ) saved on coalesce(saved.source_type, 'segment') = coalesce(wanted.source_type, 'segment')
            and coalesce(saved.source_id, saved.source_segment_id) = coalesce(wanted.source_id, wanted.source_segment_id)
    where wanted.tournament_id is null or saved.tournament_id is null
       or case when tournament_record.status = 'complete' and wanted.source_segment_id is not null then
            -- Segment side names came from live profiles at publication. Keep that
            -- snapshot on replay; typed award labels come from confirmed sources.
            (to_jsonb(saved) - array['cardinal_entry','silver_entry'])
              is distinct from (to_jsonb(wanted) - array['cardinal_entry','silver_entry'])
          else to_jsonb(saved) is distinct from to_jsonb(wanted) end
  ) then raise exception 'Tournament archive has drifted from authoritative result rows'; end if;
  if tournament_record.status = 'complete' then return edition_record; end if;

  update public.legacy_editions
  set source_tournament_id = target_tournament_id,
      status = 'completed',
      winner_name = winner_value,
      runner_up_name = runner_up_value,
      final_score = final_score_value,
      published = true,
      expected_points = expected_points_value,
      cardinal_total = cardinal_total_value,
      silver_total = silver_total_value,
      score_confidence = 'confirmed',
      updated_at = now()
  where id = edition_record.id
  returning * into edition_record;

  update public.tournaments
  set status = 'complete', updated_at = now()
  where id = target_tournament_id;

  perform set_config('app.completing_tournament_archive', '', true);
  return edition_record;
end;
$$;
revoke all on function public.complete_tournament_archive(uuid) from public, anon, authenticated;
grant execute on function public.complete_tournament_archive(uuid) to authenticated;

commit;
