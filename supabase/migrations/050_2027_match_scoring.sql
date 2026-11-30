-- Ordinary match play only. Do not recalculate existing plans, scores, recaps or archives.
begin;

alter table public.match_segments add column if not exists match_stroke_cap smallint
  check (match_stroke_cap is null or (match_stroke_cap = 1 and scoring_mode = 'net'));
comment on column public.match_segments.match_stroke_cap is
  'Received relative strokes per hole for this match plan; NULL keeps the original allocation. Not a personal handicap.';

-- A cap is a rule of the original segment, not a live tournament setting.
-- An explicit change of plan replaces unplayed segments; corrections never re-stamp them.
create or replace function public.protect_match_stroke_cap_snapshot()
returns trigger language plpgsql set search_path = pg_catalog as $$
begin
  raise exception 'The match stroke cap is a planning snapshot and cannot be changed in place';
end;
$$;
revoke all on function public.protect_match_stroke_cap_snapshot() from public, anon, authenticated, service_role;
drop trigger if exists protect_match_stroke_cap_snapshot on public.match_segments;
create trigger protect_match_stroke_cap_snapshot before update of match_stroke_cap on public.match_segments
  for each row when (old.match_stroke_cap is distinct from new.match_stroke_cap)
  execute function public.protect_match_stroke_cap_snapshot();

-- Only the guarded ordinary planner calls this private writer. Its name-only replay
-- and recorded-play/archive checks run before any segment can be replaced (041).
-- The separate Texas squad planner never enters here and keeps its own handicap.
create or replace function public.rebuild_unplayed_match_plan(match_payload jsonb, segment_payload jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  saved_match_id uuid;
  saved_segment_id uuid;
  segment_record jsonb;
  player_record jsonb;
  cup_2027 boolean;
  required_allowance integer;
  expected_start integer := 1;
  expected_end integer := 18;
  start_value integer;
  end_value integer;
  member_team text;
  expected_players_per_side integer;
  cardinal_player_count integer;
  silver_player_count integer;
  player_count integer;
  unique_player_count integer;
  unique_order_count integer;
begin
  if not public.is_admin() then
    raise exception 'Administrator access required';
  end if;

  if jsonb_array_length(segment_payload) = 0 then
    raise exception 'At least one segment is required';
  end if;

  cup_2027 := public.is_hereford_cup_2027((match_payload ->> 'tournament_id')::uuid);
  -- A single 2027 card may represent either regulation nine. All other
  -- editions keep the original ordered 1..18 coverage requirement.
  if cup_2027 and jsonb_array_length(segment_payload) = 1 then
    expected_start := (segment_payload -> 0 ->> 'start_hole')::integer;
    expected_end := expected_start + 8;
  end if;

  if nullif(match_payload ->> 'id', '') is null then
    insert into public.matches(name, session, format, scoring_mode, starts_at, course_id, tournament_id, status)
    values (
      trim(match_payload ->> 'name'),
      trim(match_payload ->> 'session'),
      segment_payload -> 0 ->> 'format',
      segment_payload -> 0 ->> 'scoring_mode',
      nullif(match_payload ->> 'starts_at', '')::timestamptz,
      nullif(match_payload ->> 'course_id', '')::uuid,
      (match_payload ->> 'tournament_id')::uuid,
      'scheduled'
    ) returning id into saved_match_id;
  else
    saved_match_id := (match_payload ->> 'id')::uuid;
    -- 041 already checked remaining scores, outcomes and result history under
    -- the match/round locks. A withdrawn last individual score still has a receipt.
    if cup_2027 and exists (
      select 1 from public.rounds r join public.score_correction_audit a on a.round_id = r.id
      where r.match_id = saved_match_id
    ) then
      raise exception 'Only the match name can be changed after play is recorded';
    end if;
    update public.matches set
      name = trim(match_payload ->> 'name'),
      session = trim(match_payload ->> 'session'),
      format = segment_payload -> 0 ->> 'format',
      scoring_mode = segment_payload -> 0 ->> 'scoring_mode',
      starts_at = nullif(match_payload ->> 'starts_at', '')::timestamptz,
      course_id = nullif(match_payload ->> 'course_id', '')::uuid,
      tournament_id = (match_payload ->> 'tournament_id')::uuid,
      status = 'scheduled'
    where id = saved_match_id;
    if not found then raise exception 'Match not found'; end if;
  end if;

  delete from public.match_players where match_id = saved_match_id;
  delete from public.match_segments where match_id = saved_match_id;

  for segment_record in
    select value from jsonb_array_elements(segment_payload) with ordinality ordered(value, position)
    order by position
  loop
    start_value := (segment_record ->> 'start_hole')::integer;
    end_value := (segment_record ->> 'end_hole')::integer;
    if cup_2027 then
      if (start_value, end_value) is distinct from (1, 9) and (start_value, end_value) is distinct from (10, 18) then
        raise exception '2027 head-to-head matches use regulation nines: holes 1–9 or 10–18';
      end if;
      if (segment_record ->> 'point_value')::numeric is distinct from 1 then
        raise exception 'Each 2027 head-to-head nine is worth one Cup point';
      end if;
      required_allowance := case segment_record ->> 'format' when 'singles' then 100 when 'fourball' then 90 end;
      if required_allowance is not null and (
        (segment_record ->> 'scoring_mode') is distinct from 'net'
        or nullif(segment_record ->> 'handicap_allowance', '')::numeric is distinct from required_allowance
      ) then
        raise exception '2027 % requires net scoring at % percent allowance',
          case when segment_record ->> 'format' = 'singles' then 'Singles' else 'Best Ball' end, required_allowance;
      end if;
    end if;
    if start_value <> expected_start then
      raise exception 'Segments must cover holes 1 through 18 without gaps or overlaps';
    end if;
    expected_start := end_value + 1;

    expected_players_per_side := case segment_record ->> 'format'
      when 'singles' then 1
      when 'fourball' then 2
      when 'foursomes' then 2
      when 'scramble' then 2
      when 'shamble' then 2
      when 'chapman' then 2
      else null
    end;
    if expected_players_per_side is null then
      raise exception 'Unsupported segment format';
    end if;

    if exists (
      select 1
      from jsonb_array_elements(coalesce(segment_record -> 'players', '[]'::jsonb)) as invalid_players(player)
      where invalid_players.player ->> 'side' not in ('cardinal', 'silver')
        or coalesce(invalid_players.player ->> 'playing_order', '') !~ '^[1-4]$'
        or coalesce(invalid_players.player ->> 'user_id', '') = ''
    ) then
      raise exception 'Every segment player requires a valid side, user, and playing order';
    end if;

    select
      count(*),
      count(*) filter (where player ->> 'side' = 'cardinal'),
      count(*) filter (where player ->> 'side' = 'silver'),
      count(distinct player ->> 'user_id'),
      count(distinct (player ->> 'playing_order')::integer)
    into player_count, cardinal_player_count, silver_player_count, unique_player_count, unique_order_count
    from jsonb_array_elements(coalesce(segment_record -> 'players', '[]'::jsonb)) as players(player);

    if cardinal_player_count <> expected_players_per_side
       or silver_player_count <> expected_players_per_side
       or player_count <> expected_players_per_side * 2 then
      raise exception 'Segment format requires exactly % player(s) per side', expected_players_per_side;
    end if;
    if unique_player_count <> player_count then
      raise exception 'Segment players must be unique';
    end if;
    if unique_order_count <> player_count then
      raise exception 'Segment playing orders must be unique';
    end if;

    insert into public.match_segments(
      match_id, segment_number, start_hole, end_hole, format, scoring_mode,
      handicap_allowance, point_value, match_stroke_cap
    ) values (
      saved_match_id,
      (segment_record ->> 'segment_number')::integer,
      start_value,
      end_value,
      segment_record ->> 'format',
      segment_record ->> 'scoring_mode',
      nullif(segment_record ->> 'handicap_allowance', '')::numeric,
      (segment_record ->> 'point_value')::numeric,
      case when cup_2027 and segment_record ->> 'scoring_mode' = 'net' then 1 end
    ) returning id into saved_segment_id;

    for player_record in select value from jsonb_array_elements(coalesce(segment_record -> 'players', '[]'::jsonb))
    loop
      member_team := null;
      select membership.team into member_team
      from public.tournament_memberships membership
      where membership.tournament_id = (match_payload ->> 'tournament_id')::uuid
        and membership.user_id = (player_record ->> 'user_id')::uuid
        and membership.status = 'active';

      if member_team is null then
        raise exception 'Every segment player must be an active tournament member with a team';
      end if;
      if (player_record ->> 'team') is distinct from member_team then
        raise exception 'Segment player team must match tournament membership';
      end if;

      insert into public.match_segment_players(segment_id, user_id, team, side, playing_order)
      values (
        saved_segment_id,
        (player_record ->> 'user_id')::uuid,
        member_team,
        player_record ->> 'side',
        coalesce((player_record ->> 'playing_order')::integer, 1)
      );
      insert into public.match_players(match_id, user_id, team)
      values (saved_match_id, (player_record ->> 'user_id')::uuid, member_team)
      on conflict (match_id, user_id) do update set team = excluded.team;
    end loop;
  end loop;

  if expected_start <> expected_end + 1 then
    raise exception 'Segments must cover holes 1 through 18 without gaps or overlaps';
  end if;

  -- A two-nine Singles card follows one golfer into a new match-up. Either
  -- side may stay; reordering a pair or swapping both side labels is no rotation.
  if cup_2027 and exists (
    select 1 from public.match_segments front
    join public.match_segments back on back.match_id = front.match_id and back.start_hole = 10 and back.format = 'singles'
    where front.match_id = saved_match_id and front.start_hole = 1 and front.format = 'singles'
      and not (select count(*) = 1 and bool_and(a.side = b.side)
               from public.match_segment_players a join public.match_segment_players b on b.user_id = a.user_id
               where a.segment_id = front.id and b.segment_id = back.id)
  ) then
    raise exception '2027 Singles requires a returning player on the same side and a different opponent at the turn';
  end if;

  return saved_match_id;
end;
$$;

-- Both the finalizer and the recap replay start from the lowest *playing* handicap
-- among the participants in THIS segment. Allocate the difference on the tee's
-- full 18-hole SI scale, even when this particular match only plays nine holes.
create or replace function public.relative_match_hole_strokes(
  course_handicap integer, allowance numeric, baseline integer, stroke_index integer, stroke_cap smallint
) returns integer language sql immutable parallel safe set search_path = pg_catalog as $$
  -- PostgreSQL LEAST ignores NULL: a legacy snapshot retains every allocated stroke.
  select least(stroke_cap, spread / 18 + case when stroke_index <= mod(spread, 18) then 1 else 0 end)
  from (select greatest(0, floor(course_handicap * allowance / 100.0 + 0.5)::integer - baseline) as spread) h;
$$;
revoke all on function public.relative_match_hole_strokes(integer,numeric,integer,integer,smallint)
  from public, anon, authenticated, service_role;

-- Carry forward the installed routines rather than cloning their authorization,
-- locks, completeness checks and audit logic. Replace just the exact two score
-- expressions (Blue and White) in each body. Refuse an unexpected layout.
do $migration$
declare
  fn regprocedure;
  previous text;
  definition text;
  revised constant text := 'public.relative_match_hole_strokes(round_record.course_handicap, segment_record.handicap_allowance, baseline_handicap, hole_record.stroke_index, segment_record.match_stroke_cap)';
  old_count integer;
  new_count integer;
begin
  for fn, previous in select * from (values
    ('public.finalize_match_results(uuid,jsonb)'::regprocedure, $old$floor(greatest(
                0,
                floor(round_record.course_handicap * segment_record.handicap_allowance / 100.0 + 0.5)::integer - baseline_handicap
              ) / 18.0)::integer
              + case when hole_record.stroke_index <= mod(greatest(
                  0,
                  floor(round_record.course_handicap * segment_record.handicap_allowance / 100.0 + 0.5)::integer - baseline_handicap
                ), 18) then 1 else 0 end$old$),
    ('public.create_commentary_draft(uuid,uuid,text,text,text,boolean)'::regprocedure, $old$floor(greatest(0, floor(round_record.course_handicap * segment_record.handicap_allowance / 100.0 + 0.5)::integer - baseline_handicap) / 18.0)::integer
          + case when hole_record.stroke_index <= mod(greatest(0, floor(round_record.course_handicap * segment_record.handicap_allowance / 100.0 + 0.5)::integer - baseline_handicap), 18) then 1 else 0 end$old$)
  ) as expressions(fn, previous) loop
    definition := replace(pg_get_functiondef(fn), E'\r\n', E'\n');
    previous := replace(previous, E'\r\n', E'\n');
    old_count := (length(definition) - length(replace(definition, previous, ''))) / length(previous);
    new_count := (length(definition) - length(replace(definition, revised, ''))) / length(revised);
    if old_count = 2 and new_count = 0 then
      execute replace(definition, previous, revised);
    elsif old_count <> 0 or new_count <> 2 then
      raise exception 'Unexpected match stroke calculation in %', fn;
    end if;
  end loop;
end;
$migration$;

commit;
