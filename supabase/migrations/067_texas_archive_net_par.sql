begin;

-- 046 takes the edition FOR UPDATE before projecting any rows. Finish in-flight
-- publications before the snapshot and hold new ones until the view is ready.
lock table public.legacy_editions in exclusive mode;

-- Only already published even/over-par cards used the old zero-margin wording.
-- Capture their exact sources and scores once, never the archived prose. IF NOT
-- EXISTS keeps even an empty cutover set closed on subsequent migration runs.
create table if not exists private.texas_archive_legacy_zero_margins as
  select m.tournament_id, q.match_id, q.segment_id, q.net_score, q.par_total
  from public.legacy_editions e
  join public.legacy_results r on r.edition_id = e.id
  join public.matches m on m.id = r.source_match_id and m.tournament_id = e.source_tournament_id
  join public.texas_scramble_squads q on q.match_id = m.id and q.segment_id = r.source_segment_id
  where e.status = 'completed' and e.published and q.status = 'final' and q.net_score >= q.par_total;
revoke all on private.texas_archive_legacy_zero_margins from public, anon, authenticated, service_role;

-- The invoker view runs as the completion RPC's owner, not a temporary installer.
do $$
declare archive_owner name;
begin
  select pg_get_userbyid(proowner) into strict archive_owner from pg_catalog.pg_proc
  where oid = 'public.complete_tournament_archive(uuid)'::regprocedure;
  if current_user <> archive_owner then
    execute format('alter table private.texas_archive_legacy_zero_margins owner to %I', archive_owner);
  end if;
end;
$$;

-- Keep 046's projection, including the awarded points and original source keys.
-- Only the Texas description needs the signed net margin, not the points floor.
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
        || ' at ' || case
          when exists (
            select 1 from private.texas_archive_legacy_zero_margins prior
            where prior.tournament_id = ranked_match.tournament_id
              and prior.match_id = segment_record.match_id and prior.segment_id = segment_record.id
              and prior.net_score = segment_squad.net_score and prior.par_total = segment_squad.par_total
          ) then '0 under net par'
          when segment_squad.net_score = segment_squad.par_total then 'net par'
          when segment_squad.net_score > segment_squad.par_total
            then (segment_squad.net_score - segment_squad.par_total)::text || ' over net par'
          else (segment_squad.par_total - segment_squad.net_score)::text || ' under net par'
        end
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

commit;
