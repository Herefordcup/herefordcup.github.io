begin;

-- A receipt and a schedule, not a third scoring format. No backfill: existing
-- manual cards, scores, standings and archived editions retain their identities.
create table if not exists public.friday_tee_sheets (
  id uuid primary key, -- the confirmation's request_id
  tournament_id uuid not null unique references public.tournaments(id) on delete restrict,
  play_date date not null check (extract(isodow from play_date)=5),
  draft_version integer not null check (draft_version>0),
  confirmed_payload jsonb not null,
  published_by uuid not null,
  published_at timestamptz not null default clock_timestamp()
);
create table if not exists public.friday_tee_groups (
  sheet_id uuid not null references public.friday_tee_sheets(id) on delete restrict,
  starts_at timestamptz not null,
  -- 041's public playing-card key is matches.id, NOT its squad or session ID.
  texas_match_id uuid unique references public.texas_scramble_squads(match_id) on delete restrict,
  pair_match_id uuid unique references public.pair_scramble_matches(id) on delete restrict,
  course_name text not null, tee_name text not null, -- display labels as confirmed
  primary key (sheet_id,starts_at), check (num_nonnulls(texas_match_id,pair_match_id)=1)
);
alter table public.friday_tee_sheets enable row level security;
alter table public.friday_tee_groups enable row level security;
revoke all on public.friday_tee_sheets,public.friday_tee_groups from public,anon,authenticated,service_role;

create or replace function public.get_friday_tee_sheet(target_tournament_id uuid)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public set timezone='UTC' as $$
declare sheet jsonb;
begin
  if auth.uid() is null or not (public.has_tournament_access(target_tournament_id) or public.is_tournament_admin(target_tournament_id)) then
    raise exception 'Tournament access required' using errcode='42501';
  end if;
  if not exists (select 1 from public.tournaments where id=target_tournament_id) then raise exception 'Tournament not found'; end if;
  select jsonb_build_object('id',s.id,'date',s.play_date,'draft_version',s.draft_version,
    'texas',s.confirmed_payload->'texas','pairs',s.confirmed_payload->'pairs','groups',(
      select coalesce(jsonb_agg(jsonb_build_object('kind',case when q.id is not null then 'texas' else 'pairs' end,
        'starts_at',g.starts_at,'card_id',coalesce(g.texas_match_id,g.pair_match_id),
        'course_id',coalesce(x.course_id,p.course_id),'tee_id',coalesce(x.tee_id,p.tee_id),
        'course_name',g.course_name,'tee_name',g.tee_name,'blue',lineup.blue,'white',lineup.white) order by g.starts_at),'[]')
      from public.friday_tee_groups g
      left join public.matches m on m.id=g.texas_match_id and m.tournament_id=s.tournament_id and m.starts_at=g.starts_at
      left join public.texas_scramble_squads q on q.match_id=m.id
      left join public.texas_scramble_sessions x on x.id=q.session_id and x.tournament_id=s.tournament_id
        and x.starts_at=m.starts_at and x.course_id=m.course_id and x.required_tee_shots=(s.confirmed_payload#>>'{texas,required_tee_shots}')::int
      left join public.pair_scramble_matches p on p.id=g.pair_match_id and p.tournament_id=s.tournament_id and p.tie_rule=(s.confirmed_payload#>>'{pairs,tie_rule}')
      cross join lateral (select coalesce(jsonb_agg(id order by pos) filter(where side='cardinal'),'[]') blue,
        coalesce(jsonb_agg(id order by pos) filter(where side='silver'),'[]') white from (
          select a.user_id id,q.side,a.playing_order pos from public.texas_scramble_squad_players a where a.squad_id=q.id
          union all select (a.player->>'user_id')::uuid,a.player->>'side',a.pos from jsonb_array_elements(p.roster) with ordinality a(player,pos)
        ) actual) lineup
      where g.sheet_id=s.id and (x.id is not null or p.id is not null))) into sheet from public.friday_tee_sheets s where s.tournament_id=target_tournament_id;
  return jsonb_build_object('tournament_id',target_tournament_id,'sheet',sheet);
end;
$$;
revoke all on function public.get_friday_tee_sheet(uuid) from public,anon,authenticated,service_role;
grant execute on function public.get_friday_tee_sheet(uuid) to authenticated;

-- Lock the catalog used by both native planners before creating the first card.
create or replace function public.friday_validate_venue(required_name text, rules jsonb, play_date date)
returns void language plpgsql set search_path=pg_catalog,public as $$
declare tee uuid;
begin
  perform 1 from public.courses c where c.id=(rules->>'course_id')::uuid and c.name=required_name and c.active
    and (c.available_from is null or c.available_from<=play_date) and (c.unavailable_until is null or c.unavailable_until<play_date) for share;
  if not found then raise exception 'Choose the active, available % course',required_name; end if;
  select t.id into tee from public.tees t where t.id=(rules->>'tee_id')::uuid and t.course_id=(rules->>'course_id')::uuid
    and t.rating_category in ('M','U') and t.rating is not null and t.slope is not null for share;
  if not found then raise exception 'Select a rated men''s or unisex tee on %',required_name; end if;
  if not exists (select 1 from (select h.hole_number,h.stroke_index from public.holes h where h.tee_id=tee order by h.hole_number for share) h
    having count(*)=18 and count(distinct h.hole_number)=18 and count(distinct h.stroke_index)=18
      and min(h.hole_number)=1 and max(h.hole_number)=18 and min(h.stroke_index)=1 and max(h.stroke_index)=18) then
    raise exception '% tee needs holes 1–18 with 18 distinct stroke indexes',required_name;
  end if;
end;
$$;
revoke all on function public.friday_validate_venue(text,jsonb,date) from public,anon,authenticated,service_role;

create or replace function public.friday_validate_sheet(edition uuid, expected_version integer, payload jsonb)
returns void language plpgsql set search_path=pg_catalog,public as $$
declare
  d public.captain_drafts%rowtype; play_date date; g jsonb; shots integer; cap integer; active_count integer;
  blue uuid[]; white uuid[]; field_ids uuid[]; group_blue uuid[]; group_white uuid[]; group_ids uuid[];
  texas_seen uuid[]:='{}'; pairs_seen uuid[]:='{}'; prev_time timestamptz; tee_time timestamptz; local_time timestamp;
  uuid_pattern constant text:='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
begin
  if jsonb_typeof(payload) is distinct from 'object' or payload-array['date','texas','pairs','groups']<>'{}'::jsonb then
    raise exception 'Invalid Friday sheet confirmation fields';
  end if;
  if jsonb_typeof(payload->'groups') is distinct from 'array' or jsonb_array_length(payload->'groups') not between 1 and 64 then
    raise exception 'Supply 1 to 64 Friday tee times';
  end if;
  if (payload->>'date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$') is not true then raise exception 'Supply a YYYY-MM-DD Friday date'; end if;
  play_date:=(payload->>'date')::date;
  if extract(isodow from play_date)<>5 then raise exception 'The sheet date must be a Friday'; end if;
  if not exists(select 1 from public.tournaments t where t.id=edition and play_date between t.starts_on and t.ends_on) then
    raise exception 'Friday must be within the confirmed tournament dates';
  end if;
  if jsonb_typeof(payload->'texas') is distinct from 'object' or (payload->'texas')-array['course_id','tee_id','required_tee_shots']<>'{}'::jsonb
    or jsonb_typeof(payload#>'{texas,required_tee_shots}') is distinct from 'number' or (payload#>>'{texas,required_tee_shots}') !~ '^[0-9]$' then
    raise exception 'Confirm the Texas tee-shot minimum (a whole number from 0 to 9)';
  end if;
  shots:=(payload#>>'{texas,required_tee_shots}')::int;
  if jsonb_typeof(payload->'pairs') is distinct from 'object' or (payload->'pairs')-array['course_id','tee_id','tie_rule']<>'{}'::jsonb
    or ((payload#>>'{pairs,tie_rule}') in ('split','no_award')) is not true then raise exception 'Confirm the paired tie rule'; end if;
  if exists(select 1 from (values(payload->'texas'),(payload->'pairs')) r(rules)
    where (rules->>'course_id' ~ uuid_pattern and rules->>'tee_id' ~ uuid_pattern) is not true) then
    raise exception 'Confirm both course and tee IDs for each round';
  end if;

  select * into d from public.captain_drafts where tournament_id=edition for share;
  if d.status is null or d.status not in ('complete','closed') then raise exception 'Finish or explicitly close the captain draft first'; end if;
  if d.version is distinct from expected_version then raise exception 'Draft version changed; review the Friday sheet again'; end if;
  if d.status='complete' and exists(select 1 from public.captain_draft_entries e where e.tournament_id=edition and e.side is null) then
    raise exception 'The completed draft contains an unassigned player';
  end if;
  -- 043 keeps an early-closed draft's unpicked pool as history. Only confirmed
  -- picks and captains play; a later manual team assignment is not a draft pick.
  cap:=2*jsonb_array_length(payload->'groups'); -- at most four slots, two rounds per player
  select coalesce(array_agg(user_id) filter(where side='cardinal'),'{}'),coalesce(array_agg(user_id) filter(where side='silver'),'{}')
    into blue,white from (select e.user_id,e.side from public.captain_draft_entries e where e.tournament_id=edition and e.side is not null limit cap+1) assigned;
  field_ids:=blue||white;
  if cardinality(field_ids) not between 4 and cap then raise exception 'Both rounds must include every confirmed draft player exactly once'; end if;
  perform m.user_id from public.tournament_memberships m join public.profiles p on p.id=m.user_id where m.tournament_id=edition
    and m.status='active' and p.handicap_index is not null
    -- Standalone 047 supports the released schema; 048 distinguishes a new
    -- signup's placeholder from an explicitly saved index of zero.
    and (to_jsonb(p)->>'handicap_needs_entry') is distinct from 'true'
    and ((m.team='cardinal' and m.user_id=any(blue)) or (m.team='silver' and m.user_id=any(white)))
    order by m.user_id for share of m,p;
  get diagnostics active_count=row_count;
  if active_count<>cardinality(field_ids) then raise exception 'Draft roster changed: each confirmed player needs an active membership, matching side and handicap index'; end if;

  for g in select value from jsonb_array_elements(payload->'groups') with ordinality slots(value,pos) order by pos loop
    if jsonb_typeof(g) is distinct from 'object' or g-array['kind','starts_at','blue','white']<>'{}'::jsonb
      or ((g->>'kind') in ('texas','pairs')) is not true then raise exception 'Group kind must be Texas or pairs with reviewed fields only'; end if;
    if (g->>'starts_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9]([.][0-9]{1,6})?)?(Z|[+-][0-9]{2}:[0-5][0-9])$') is not true then
      raise exception 'Each tee time needs an ISO instant with an explicit UTC offset'; end if;
    tee_time:=(g->>'starts_at')::timestamptz; local_time:=tee_time at time zone 'America/New_York';
    if local_time::date<>play_date then raise exception 'Each tee time must fall on the reviewed Friday in America/New_York'; end if;
    if tee_time<=prev_time then raise exception 'Tee times must be distinct and in chronological order'; end if;
    prev_time:=tee_time;
    if (g->>'kind'='texas')<>(local_time::time<time '12:00') then raise exception 'Schedule Texas in the morning and pairs in the afternoon (Eastern time)'; end if;
    if jsonb_typeof(g->'blue') is distinct from 'array' or jsonb_typeof(g->'white') is distinct from 'array'
      or jsonb_array_length(g->'blue')>4 or jsonb_array_length(g->'white')>4 then raise exception 'Supply Blue and White player arrays (0 to 4 slots)'; end if;
    if exists(select 1 from jsonb_array_elements_text((g->'blue')||(g->'white')) a(id) where (a.id ~ uuid_pattern) is not true) then
      raise exception 'Each player slot needs one UUID'; end if;
    select r.blue,r.white into group_blue,group_white from jsonb_to_record(g) r(blue uuid[],white uuid[]);
    group_ids:=group_blue||group_white;
    if g->>'kind'='texas' and (cardinality(group_ids) not in (2,4) or (cardinality(group_blue)>0 and cardinality(group_white)>0)) then
      raise exception 'Texas needs 2 or 4 players from one Cup side per tee time';
    elsif g->>'kind'='pairs' and (cardinality(group_blue)<>2 or cardinality(group_white)<>2) then
      raise exception 'Paired Scramble needs two Blue and two White players at each tee time';
    end if;
    if not (group_blue<@blue and group_white<@white) then raise exception 'Choose confirmed draft players on their assigned side'; end if;
    if g->>'kind'='texas' then
      if cardinality(group_ids)*shots>18 then raise exception 'Texas tee-shot minimum is impossible for this squad size'; end if;
      texas_seen:=texas_seen||group_ids;
    else pairs_seen:=pairs_seen||group_ids; end if;
  end loop;
  if cardinality(texas_seen)<>cardinality(field_ids) or not texas_seen@>field_ids or
     cardinality(pairs_seen)<>cardinality(field_ids) or not pairs_seen@>field_ids then
    raise exception 'Both rounds must include every confirmed draft player exactly once';
  end if;
  perform public.friday_validate_venue('Pinehurst No. 3',payload->'texas',play_date);
  perform public.friday_validate_venue('Pinehurst No. 4',payload->'pairs',play_date);
end;
$$;
revoke all on function public.friday_validate_sheet(uuid,integer,jsonb) from public,anon,authenticated,service_role;

-- Never infer a slot from a name, confirmation timestamp or score. 044 manual
-- pairs have no scheduled time. An undated card at either venue or involving
-- this field is ambiguous, not an invitation to adopt or recreate it.
create or replace function public.friday_assert_no_overlap(edition uuid, play_date date, venues uuid[], candidate uuid default null)
returns void language plpgsql set search_path=pg_catalog,public as $$
declare day_start timestamptz:=play_date::timestamp at time zone 'America/New_York';
        day_end timestamptz:=(play_date+1)::timestamp at time zone 'America/New_York';
begin
  if exists(select 1 from public.pair_scramble_matches p where p.tournament_id=edition and (candidate is null or p.id=candidate)
    and not exists(select 1 from public.friday_tee_groups g where g.pair_match_id=p.id)
    and (p.course_id=any(venues) or exists(select 1 from jsonb_to_recordset(p.roster) a(user_id uuid)
      join public.captain_draft_entries e on e.tournament_id=edition and e.user_id=a.user_id and e.side is not null))) then
    raise exception 'An existing manual paired card has no scheduled date and may overlap Friday. Keep its scorecard; the sheet cannot be published alongside it.';
  end if;
  if exists(select 1 from public.matches m where m.tournament_id=edition and (candidate is null or m.id=candidate)
    and (m.starts_at is null or (m.starts_at>=day_start and m.starts_at<day_end))
    and not exists(select 1 from public.friday_tee_groups g where g.texas_match_id=m.id)
    and (m.course_id is null or m.course_id=any(venues) or exists(select 1 from public.match_players a
      join public.captain_draft_entries e on e.tournament_id=edition and e.user_id=a.user_id and e.side is not null where a.match_id=m.id)))
    or exists(select 1 from public.texas_scramble_sessions x where x.tournament_id=edition and (candidate is null or x.id=candidate)
      and x.starts_at>=day_start and x.starts_at<day_end and (x.course_id is null or x.course_id=any(venues))
      and not exists(select 1 from public.texas_scramble_squads q join public.friday_tee_groups g on g.texas_match_id=q.match_id where q.session_id=x.id)) then
    raise exception 'An existing manual scorecard or Texas session may overlap Friday. Review the existing plan; nothing was replaced.';
  end if;
end;
$$;
revoke all on function public.friday_assert_no_overlap(uuid,date,uuid[],uuid) from public,anon,authenticated,service_role;

-- Carry 041's native planner forward with the preselected course on the first
-- scheduled match INSERT. Otherwise 017 treats tee setup as a course change
-- and cancels that match's reminder. With no preselection the course remains
-- NULL until a player actually chooses it. The shared tee/handicap setup and
-- the planner's existing RPC identity, checks and grants stay in place.
create or replace function public.save_texas_scramble_plan(
  session_payload jsonb,
  squad_payload jsonb
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  saved_session_id uuid;
  tournament_id_value uuid := (session_payload ->> 'tournament_id')::uuid;
  existing_session_id uuid := nullif(session_payload ->> 'id', '')::uuid;
  existing_session public.texas_scramble_sessions%rowtype;
  course_id_value uuid := nullif(session_payload ->> 'course_id', '')::uuid;
  tee_id_value uuid := nullif(session_payload ->> 'tee_id', '')::uuid;
  squad_record jsonb;
  saved_match_id uuid;
  saved_segment_id uuid;
  saved_squad_id uuid;
  player_record record;
  squad_size_value integer;
  side_value text;
  expected_players integer := 0;
  assigned_players integer;
begin
  perform public.lock_editable_plan_tournament(tournament_id_value, allow_tournament_admin => true);
  if jsonb_typeof(squad_payload) is distinct from 'array' or jsonb_array_length(squad_payload) < 1 then
    raise exception 'Add at least one Texas Scramble squad';
  end if;
  if coalesce((session_payload ->> 'required_tee_shots')::integer, 0) < 0 then
    raise exception 'Required tee shots cannot be negative';
  end if;

  if existing_session_id is null then
    insert into public.texas_scramble_sessions(
      tournament_id, name, session_label, starts_at, start_hole, end_hole,
      required_tee_shots, created_by
    ) values (
      tournament_id_value, btrim(session_payload ->> 'name'), btrim(session_payload ->> 'session_label'),
      (session_payload ->> 'starts_at')::timestamptz,
      coalesce((session_payload ->> 'start_hole')::integer, 1),
      coalesce((session_payload ->> 'end_hole')::integer, 18),
      coalesce((session_payload ->> 'required_tee_shots')::integer, 3), auth.uid()
    ) returning id into saved_session_id;
  else
    -- Course selection alone marks a session live. The first submitted hole,
    -- not that label, freezes every lineup. Use the submitter's session ->
    -- match -> squad lock order and read play only after acquiring the locks.
    select * into existing_session from public.texas_scramble_sessions
    where id = existing_session_id and tournament_id = tournament_id_value for update;
    if not found then raise exception 'Texas Scramble session not found in this tournament'; end if;
    saved_session_id := existing_session.id;
    perform m.id from public.matches m join public.texas_scramble_squads q on q.match_id = m.id
    where q.session_id = saved_session_id order by m.id for update of m;
    perform id from public.texas_scramble_squads where session_id = saved_session_id order by id for update;
    if existing_session.status = 'final' or exists (
      select 1 from public.texas_scramble_squads q join public.matches m on m.id = q.match_id
      where q.session_id = saved_session_id and (m.tournament_id is distinct from tournament_id_value
        or q.status = 'final' or m.status not in ('scheduled', 'live') or public.match_plan_has_recorded_play(m.id))
    ) then raise exception 'Only an unplayed, nonfinal Texas Scramble lineup can be replaced'; end if;
    if not (session_payload ? 'course_id' or session_payload ? 'tee_id') then
      course_id_value := existing_session.course_id;
      tee_id_value := existing_session.tee_id;
    end if;
    -- Delete the old match roots, not just their squads: the FK cascades
    -- retire their unscored segments and both sets of assignments together.
    delete from public.matches where id in (
      select match_id from public.texas_scramble_squads where session_id = saved_session_id
    );
    update public.texas_scramble_sessions set
      name = btrim(session_payload ->> 'name'),
      session_label = btrim(session_payload ->> 'session_label'),
      starts_at = (session_payload ->> 'starts_at')::timestamptz,
      start_hole = coalesce((session_payload ->> 'start_hole')::integer, 1),
      end_hole = coalesce((session_payload ->> 'end_hole')::integer, 18),
      required_tee_shots = coalesce((session_payload ->> 'required_tee_shots')::integer, 3),
      course_id = null, tee_id = null, status = 'scheduled', updated_at = now()
    where id = saved_session_id;
  end if;

  for squad_record in select value from jsonb_array_elements(squad_payload)
  loop
    squad_size_value := jsonb_array_length(squad_record -> 'player_ids');
    side_value := squad_record ->> 'side';
    if squad_size_value not in (2, 4) then raise exception 'Each Texas Scramble squad must contain exactly two or four players'; end if;
    if side_value not in ('cardinal', 'silver') then raise exception 'Each Texas Scramble squad must belong to Blue or White'; end if;
    if (select required_tee_shots from public.texas_scramble_sessions where id = saved_session_id) * squad_size_value
       > (select end_hole - start_hole + 1 from public.texas_scramble_sessions where id = saved_session_id) then
      raise exception 'The selected tee-shot minimum is impossible for this squad size';
    end if;
    expected_players := expected_players + squad_size_value;

    insert into public.matches(name, session, format, scoring_mode, starts_at, course_id, status, tournament_id)
    select btrim(squad_record ->> 'label'), session_label, 'scramble', 'net', starts_at, course_id_value, 'scheduled', tournament_id
    from public.texas_scramble_sessions where id = saved_session_id
    returning id into saved_match_id;

    insert into public.match_segments(match_id, segment_number, start_hole, end_hole, format, scoring_mode,
      handicap_allowance, point_value, status, entry_mode)
    select saved_match_id, 1, start_hole, end_hole, 'scramble', 'net', 100, 0, 'scheduled', 'individual_scores'
    from public.texas_scramble_sessions where id = saved_session_id
    returning id into saved_segment_id;

    insert into public.texas_scramble_squads(session_id, match_id, segment_id, label, side, squad_number, squad_size)
    values (saved_session_id, saved_match_id, saved_segment_id, btrim(squad_record ->> 'label'), side_value,
      (squad_record ->> 'squad_number')::integer, squad_size_value)
    returning id into saved_squad_id;

    for player_record in
      select value::uuid as user_id, ordinality::integer as playing_order
      from jsonb_array_elements_text(squad_record -> 'player_ids') with ordinality
    loop
      if not exists (
        select 1 from public.tournament_memberships membership
        where membership.tournament_id = tournament_id_value
          and membership.user_id = player_record.user_id
          and membership.status = 'active'
          and membership.team = side_value
      ) then raise exception 'Every squad player must be an active member of the matching Cup side'; end if;
      if exists (
        select 1 from public.texas_scramble_squad_players player
        join public.texas_scramble_squads squad on squad.id = player.squad_id
        where squad.session_id = saved_session_id and player.user_id = player_record.user_id
      ) then raise exception 'A player cannot appear in more than one squad in the same session'; end if;
      insert into public.texas_scramble_squad_players(squad_id, session_id, user_id, playing_order)
      values (saved_squad_id, saved_session_id, player_record.user_id, player_record.playing_order);
      insert into public.match_players(match_id, user_id, team)
      values (saved_match_id, player_record.user_id, side_value);
      insert into public.match_segment_players(segment_id, user_id, team, side, playing_order)
      values (saved_segment_id, player_record.user_id, side_value, side_value, player_record.playing_order);
    end loop;
  end loop;

  select count(*) into assigned_players
  from public.texas_scramble_squad_players player
  join public.texas_scramble_squads squad on squad.id = player.squad_id
  where squad.session_id = saved_session_id;
  if assigned_players <> expected_players then raise exception 'Texas Scramble assignments are incomplete'; end if;

  if course_id_value is not null or tee_id_value is not null then
    if course_id_value is null or tee_id_value is null then
      raise exception 'Choose both course and tee or leave both open for the players';
    end if;
    perform public.select_texas_scramble_course_tee(saved_session_id, course_id_value, tee_id_value);
  end if;
  return saved_session_id;
end;
$$;

create or replace function public.publish_friday_tee_sheet(target_tournament_id uuid, request_id uuid, draft_version integer, sheet_payload jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  slot record; rules jsonb; label text; session_id_value uuid; card uuid; card_ids uuid[]:='{}'; prior public.friday_tee_sheets%rowtype; receipt jsonb;
begin
  -- Same tournament advisory lock, root row, actor and archive fence as 043.
  perform public.lock_captain_draft_tournament(target_tournament_id,true);
  if request_id is null or draft_version is null or pg_column_size(sheet_payload)>65536 then raise exception 'Invalid Friday sheet confirmation'; end if;
  select s.* into prior from public.friday_tee_sheets s where s.tournament_id=target_tournament_id;
  if found then
    if prior.id=request_id and prior.draft_version=draft_version and prior.confirmed_payload=sheet_payload then
      return public.get_friday_tee_sheet(target_tournament_id);
    end if;
    raise exception 'Friday sheet already published under a different confirmation. Refresh the published sheet.';
  end if;
  perform public.friday_validate_sheet(target_tournament_id,draft_version,sheet_payload);
  perform public.friday_assert_no_overlap(target_tournament_id,(sheet_payload->>'date')::date,
    array[(sheet_payload#>>'{texas,course_id}')::uuid,(sheet_payload#>>'{pairs,course_id}')::uuid]);
  for slot in select r.* from jsonb_array_elements(sheet_payload->'groups') with ordinality slots(g,pos)
    cross join lateral jsonb_to_record(g) r(kind text,starts_at timestamptz,blue uuid[],white uuid[]) order by pos
  loop
    rules:=sheet_payload->slot.kind;
    label:=case slot.kind when 'texas' then 'No. 3 Texas Scramble' else 'No. 4 2v2 Scramble' end
      || ' - ' || to_char(slot.starts_at at time zone 'America/New_York','HH12:MI AM');
    if slot.kind='texas' then
      session_id_value:=public.save_texas_scramble_plan(jsonb_build_object('tournament_id',target_tournament_id,
        'name',label,'session_label','Friday morning','starts_at',slot.starts_at,'start_hole',1,'end_hole',18,
        'course_id',rules->'course_id','tee_id',rules->'tee_id','required_tee_shots',rules->'required_tee_shots'),
        jsonb_build_array(jsonb_build_object('label',label,'side',case when cardinality(slot.blue)>0 then 'cardinal' else 'silver' end,
          'squad_number',1,'player_ids',slot.blue||slot.white)));
      select q.match_id into strict card from public.texas_scramble_squads q where q.session_id=session_id_value;
    else
      card:=public.save_pair_scramble_match(target_tournament_id,gen_random_uuid(),0,label,(rules->>'course_id')::uuid,(rules->>'tee_id')::uuid,
        slot.blue,slot.white,rules->>'tie_rule',true);
    end if;
    card_ids:=array_append(card_ids,card);
  end loop;

  insert into public.friday_tee_sheets(id,tournament_id,play_date,draft_version,confirmed_payload,published_by)
    values(request_id,target_tournament_id,(sheet_payload->>'date')::date,draft_version,sheet_payload,auth.uid());
  insert into public.friday_tee_groups(sheet_id,starts_at,texas_match_id,pair_match_id,course_name,tee_name)
    select request_id,(g->>'starts_at')::timestamptz,case when g->>'kind'='texas' then card_ids[pos] end,
      case when g->>'kind'='pairs' then card_ids[pos] end,c.name,t.name
    from jsonb_array_elements(sheet_payload->'groups') with ordinality slots(g,pos)
    join public.tees t on t.id=(sheet_payload->(g->>'kind')->>'tee_id')::uuid join public.courses c on c.id=t.course_id;
  -- The member projection is built from scoped native rows. A future planner
  -- that returns a different card/time/lineup cannot commit a partial receipt.
  receipt:=public.get_friday_tee_sheet(target_tournament_id);
  if exists(select 1 from jsonb_to_recordset(sheet_payload->'groups') e(kind text,starts_at timestamptz,blue uuid[],white uuid[])
    full join jsonb_to_recordset(receipt#>'{sheet,groups}') a(kind text,starts_at timestamptz,blue uuid[],white uuid[],course_id uuid,tee_id uuid) using(starts_at)
    where (e.kind,e.blue,e.white,(sheet_payload->e.kind->>'course_id')::uuid,(sheet_payload->e.kind->>'tee_id')::uuid)
      is distinct from (a.kind,a.blue,a.white,a.course_id,a.tee_id)) then
    raise exception 'Native cards did not match the reviewed Friday sheet; nothing was published.';
  end if;
  return receipt;
end;
$$;
revoke all on function public.publish_friday_tee_sheet(uuid,uuid,integer,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.publish_friday_tee_sheet(uuid,uuid,integer,jsonb) to authenticated;

-- Protect the existing entry points as well as the new RPC. 041 rebuilds an
-- unscored session by deleting match roots; 044 can rewrite a roster in place.
-- Check both parents on a move/insert. Do not trigger on scoring-owned fields
-- (started_at, status, result points, holes played, corrections, etc.).
create or replace function public.friday_guard_native_structure()
returns trigger language plpgsql security definer set search_path=pg_catalog,public as $$
declare keys uuid[]:='{}'; pinned boolean;
begin
  if tg_op<>'INSERT' then keys:=array_append(keys,(to_jsonb(old)->>tg_argv[1])::uuid); end if;
  if tg_op<>'DELETE' then keys:=array_append(keys,(to_jsonb(new)->>tg_argv[1])::uuid); end if;
  case tg_argv[0]
    when 'pair' then select exists(select 1 from public.friday_tee_groups where pair_match_id=any(keys)) into pinned;
    when 'match' then select exists(select 1 from public.friday_tee_groups where texas_match_id=any(keys)) into pinned;
    when 'session' then select exists(select 1 from public.texas_scramble_squads q join public.friday_tee_groups g on g.texas_match_id=q.match_id where q.session_id=any(keys)) into pinned;
    when 'segment' then select exists(select 1 from public.texas_scramble_squads q join public.friday_tee_groups g on g.texas_match_id=q.match_id where q.segment_id=any(keys)) into pinned;
    when 'squad' then select exists(select 1 from public.texas_scramble_squads q join public.friday_tee_groups g on g.texas_match_id=q.match_id where q.id=any(keys)) into pinned;
    else raise exception 'Unrecognized Friday card relation';
  end case;
  if pinned then raise exception 'Published Friday sheet: its playing cards, tee times, settings and lineups cannot be replaced.'; end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$$;
revoke all on function public.friday_guard_native_structure() from public,anon,authenticated,service_role;

drop trigger if exists friday_structure on public.matches;
create trigger friday_structure before delete or update of id,tournament_id,starts_at,course_id,format,scoring_mode,session on public.matches
  for each row execute function public.friday_guard_native_structure('match','id');
drop trigger if exists friday_structure on public.match_players;
create trigger friday_structure before insert or delete or update on public.match_players
  for each row execute function public.friday_guard_native_structure('match','match_id');
drop trigger if exists friday_structure on public.match_segments;
create trigger friday_structure before insert or delete or update of id,match_id,segment_number,start_hole,end_hole,format,scoring_mode,handicap_allowance,entry_mode on public.match_segments
  for each row execute function public.friday_guard_native_structure('match','match_id');
drop trigger if exists friday_structure on public.match_segment_players;
create trigger friday_structure before insert or delete or update on public.match_segment_players
  for each row execute function public.friday_guard_native_structure('segment','segment_id');
drop trigger if exists friday_structure on public.texas_scramble_sessions;
create trigger friday_structure before delete or update of id,tournament_id,starts_at,course_id,tee_id,session_label,start_hole,end_hole,required_tee_shots on public.texas_scramble_sessions
  for each row execute function public.friday_guard_native_structure('session','id');
drop trigger if exists friday_structure on public.texas_scramble_squads;
create trigger friday_structure before insert or delete or update of id,session_id,match_id,segment_id,side,squad_number,squad_size on public.texas_scramble_squads
  for each row execute function public.friday_guard_native_structure('session','session_id');
drop trigger if exists friday_structure on public.texas_scramble_squad_players;
create trigger friday_structure before insert or delete or update of squad_id,session_id,user_id,playing_order on public.texas_scramble_squad_players
  for each row execute function public.friday_guard_native_structure('squad','squad_id');
drop trigger if exists friday_structure on public.pair_scramble_matches;
create trigger friday_structure before delete or update of id,tournament_id,match_no,plan_version,course_id,tee_id,course_name,tee_name,rating,slope,rating_par,
  rating_category,stroke_indexes,hole_pars,roster,blue_handicap,white_handicap,tie_rule on public.pair_scramble_matches
  for each row execute function public.friday_guard_native_structure('pair','id');

-- Legacy planners use the same tournament lock. If the sheet won that lock,
-- a stale *new* manual plan must not create another playing card either. Check
-- the final state: assignments and Friday links are inserted after the match.
create or replace function public.friday_check_manual_card()
returns trigger language plpgsql security definer set search_path=pg_catalog,public as $$
declare s public.friday_tee_sheets%rowtype;
begin
  select * into s from public.friday_tee_sheets where tournament_id=new.tournament_id;
  if found then
    perform public.friday_assert_no_overlap(s.tournament_id,s.play_date,
      array[(s.confirmed_payload#>>'{texas,course_id}')::uuid,(s.confirmed_payload#>>'{pairs,course_id}')::uuid],new.id);
  end if;
  return null;
end;
$$;
revoke all on function public.friday_check_manual_card() from public,anon,authenticated,service_role;
drop trigger if exists friday_manual_overlap on public.matches;
create constraint trigger friday_manual_overlap after insert or update of tournament_id,starts_at,course_id on public.matches
  deferrable initially deferred for each row execute function public.friday_check_manual_card();
drop trigger if exists friday_manual_overlap on public.texas_scramble_sessions;
create constraint trigger friday_manual_overlap after insert or update of tournament_id,starts_at,course_id on public.texas_scramble_sessions
  deferrable initially deferred for each row execute function public.friday_check_manual_card();
drop trigger if exists friday_manual_overlap on public.pair_scramble_matches;
create constraint trigger friday_manual_overlap after insert or update of tournament_id,course_id,roster on public.pair_scramble_matches
  deferrable initially deferred for each row execute function public.friday_check_manual_card();

-- TRUNCATE doesn't run row guards; keep legacy planners as the browser's only
-- structural write path even under Supabase's broader default table grants.
revoke insert,update,delete,truncate on public.matches,public.match_players,public.match_segments,public.match_segment_players,
  public.texas_scramble_sessions,public.texas_scramble_squads,public.texas_scramble_squad_players,public.pair_scramble_matches
  from public,anon,authenticated;

commit;
