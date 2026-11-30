begin;

-- A tee designation, not a Cup side. Match an entire White designation or a
-- Blue token (including Blue/White); a name such as Bluegrass is not Blue.
create or replace function public.cup_2027_require_tee_name(tee_name text, white_only boolean)
returns void language plpgsql immutable security invoker set search_path = pg_catalog, pg_temp as $$
begin
  if white_only then
    if (tee_name collate "C" ~* '^[[:space:]]*white( tees?)?[[:space:]]*$') is not true then
      raise exception 'Select the White tee for the 2027 Friday scramble.';
    end if;
  elsif (tee_name ~ '[^[:space:]]' and tee_name collate "C" !~* '(^|[^a-z0-9])blue([^a-z0-9]|$)') is not true then
    raise exception 'Choose a non-Blue tee for the 2027 Cup.';
  end if;
end;
$$;
revoke all on function public.cup_2027_require_tee_name(text,boolean) from public, anon, authenticated, service_role;

-- Use the scheduled Eastern day if known; only an undated native format
-- falls back to its canonical Friday venue. Never consult a card's free text.
create or replace function public.cup_2027_check_native_tee(course_key uuid, tee_key uuid, play_day date, undated_friday_course text)
returns void language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare choice record;
begin
  select c.name as venue,c.active,c.available_from,c.unavailable_until,t.name as tee_name,t.rating_category,t.rating,t.slope
    into choice from public.courses c join public.tees t on t.course_id=c.id
    where c.id=course_key and t.id=tee_key for share of c,t;
  if not found then raise exception 'Choose a tee on the selected course.'; end if;
  if play_day is null and choice.venue=undated_friday_course then play_day := date '2027-03-19'; end if;
  if not choice.active or play_day<choice.available_from or play_day<=choice.unavailable_until then
    raise exception 'Choose an active course available for the playing date.';
  end if;
  -- 004 enforces the rating and slope domains; an unrated catalog row remains
  -- valid for personal gross play, not a new shared net scorecard.
  if choice.rating_category not in ('M','U') or choice.rating is null or choice.slope is null then
    raise exception 'Choose a rated men''s or unisex tee on the selected course.';
  end if;
  perform public.cup_2027_require_tee_name(choice.tee_name, coalesce(play_day=date '2027-03-19', false));
end;
$$;
revoke all on function public.cup_2027_check_native_tee(uuid,uuid,date,text) from public, anon, authenticated, service_role;

-- Enforce at new bindings, not in can_create_round: existing score submissions
-- also use that predicate and must retain the identity they originally saved.
create or replace function public.cup_2027_check_assigned_tee()
returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare tee_name text; texas_session uuid; texas_day date;
begin
  if tg_op = 'UPDATE' and (new.user_id,new.match_id,new.course_id,new.tee_id) is not distinct from
                          (old.user_id,old.match_id,old.course_id,old.tee_id) then return null; end if;
  select x.id,(x.starts_at at time zone 'America/New_York')::date into texas_session,texas_day from public.matches m
    left join public.texas_scramble_squads q on q.match_id=m.id
    left join public.texas_scramble_sessions x on x.id=q.session_id and x.tournament_id=m.tournament_id
    where m.id=new.match_id and public.is_hereford_cup_2027(m.tournament_id) for share of m;
  if not found then return null; end if;
  if texas_session is not null then
    perform public.cup_2027_check_native_tee(new.course_id,new.tee_id,texas_day,'Pinehurst No. 3');
  else
    select t.name into strict tee_name from public.tees t where t.id=new.tee_id and t.course_id=new.course_id for share;
    perform public.cup_2027_require_tee_name(tee_name, false);
  end if;
  return null;
end;
$$;
revoke all on function public.cup_2027_check_assigned_tee() from public, anon, authenticated, service_role;
-- AFTER sees only bindings admitted by the existing round RLS and integrity
-- checks. Standalone rounds take no tournament locks or catalog policy checks.
drop trigger if exists cup_2027_assigned_tee on public.rounds;
create trigger cup_2027_assigned_tee after insert or update of user_id,match_id,course_id,tee_id on public.rounds
  for each row when (new.match_id is not null) execute function public.cup_2027_check_assigned_tee();

-- 047 assigns required_tee_shots on creation and every full rebuild, even if
-- the number is unchanged. 041's first shared tee lock does not assign it.
create or replace function public.cup_2027_check_texas_minimum()
returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if new.required_tee_shots is distinct from 4 and public.is_hereford_cup_2027(new.tournament_id) then
    raise exception 'Set the Texas Scramble minimum to four selected drives per player for the 2027 Cup.';
  end if;
  return new;
end;
$$;
revoke all on function public.cup_2027_check_texas_minimum() from public, anon, authenticated, service_role;
drop trigger if exists cup_2027_texas_minimum on public.texas_scramble_sessions;
create trigger cup_2027_texas_minimum before insert or update of tournament_id,required_tee_shots on public.texas_scramble_sessions
  for each row execute function public.cup_2027_check_texas_minimum();

-- A first binding uses the current tee policy even on an older plan. Already
-- locked retries return the saved card without writing these columns.
create or replace function public.cup_2027_check_texas_setup()
returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if public.is_hereford_cup_2027(new.tournament_id) then
    perform public.cup_2027_check_native_tee(new.course_id,new.tee_id,(new.starts_at at time zone 'America/New_York')::date,'Pinehurst No. 3');
  end if;
  return new;
end;
$$;
revoke all on function public.cup_2027_check_texas_setup() from public, anon, authenticated, service_role;
drop trigger if exists cup_2027_texas_setup on public.texas_scramble_sessions;
create trigger cup_2027_texas_setup before insert or update of tournament_id,starts_at,course_id,tee_id on public.texas_scramble_sessions
  for each row when (new.tee_id is not null) execute function public.cup_2027_check_texas_setup();

-- Paired cards have no scheduled instant (started_at is the first score, not
-- the playing date). At creation/replan only, No. 4 identifies the Friday role.
create or replace function public.cup_2027_check_pair_setup()
returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if public.is_hereford_cup_2027(new.tournament_id) then
    if new.tie_rule is distinct from 'split' then
      raise exception '2027 paired Scramble splits a tied nine: half a point to each side.';
    end if;
    perform public.cup_2027_check_native_tee(new.course_id,new.tee_id,null,'Pinehurst No. 4');
  end if;
  return new;
end;
$$;
revoke all on function public.cup_2027_check_pair_setup() from public, anon, authenticated, service_role;
drop trigger if exists cup_2027_pair_setup on public.pair_scramble_matches;
create trigger cup_2027_pair_setup before insert or update of tournament_id,course_id,tee_id,tie_rule on public.pair_scramble_matches
  for each row execute function public.cup_2027_check_pair_setup();

-- Carry forward 047's private, invoker-rights preflight; the sole addition is
-- the edition-specific policy after the existing roster and venue checks. The
-- original publication RPC handles exact saved replay before invoking this.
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
  if public.is_hereford_cup_2027(edition) then
    if shots <> 4 then raise exception 'Set the Texas Scramble minimum to four selected drives per player for the 2027 Cup.'; end if;
    if payload#>>'{pairs,tie_rule}' <> 'split' then raise exception '2027 paired Scramble splits a tied nine: half a point to each side.'; end if;
    -- Both tee IDs were validated and locked above. This is a Friday sheet, not a generic weekend plan.
    perform public.cup_2027_require_tee_name(t.name,true) from public.tees t
      where t.id in ((payload#>>'{texas,tee_id}')::uuid,(payload#>>'{pairs,tee_id}')::uuid);
  end if;
end;
$$;

commit;
