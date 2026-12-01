-- Only an explicitly planned Cup side card gets a tee. No backfill or new player rounds.
begin;

create unique index if not exists tees_id_course_id_key on public.tees(id, course_id);
alter table public.matches add column if not exists cup_tee_id uuid;
comment on column public.matches.cup_tee_id is
  'Official shared tee for a planned Cup individual-score match. NULL preserves the original card.';
do $$ begin
  if not exists (select from pg_constraint where conrelid='public.matches'::regclass and conname='matches_cup_tee_course_fkey') then
    alter table public.matches add constraint matches_cup_tee_course_fkey foreign key (cup_tee_id, course_id)
      references public.tees(id, course_id), add constraint matches_cup_tee_has_course check (cup_tee_id is null or course_id is not null);
  end if;
end; $$;

-- Keep 050's deployed native writer (including all nine, points, rotation, lineup
-- and cap checks). Give the private implementation a typed tee argument, not a
-- caller-settable flag in the JSON or session. Persist course + tee in the same
-- INSERT/UPDATE so a replan never produces an incompatible intermediate row.
do $migration$
declare
  body text;
  installed_body text;
  native_owner name;
  anchor text;
  revised text;
begin
  select replace(prosrc,E'\r\n',E'\n'),pg_get_userbyid(proowner) into strict body,native_owner from pg_proc
    where oid='public.rebuild_unplayed_match_plan(jsonb,jsonb)'::regprocedure;
  select replace(p.prosrc,E'\r\n',E'\n') into installed_body from pg_proc p
    where p.oid=to_regprocedure('public.rebuild_unplayed_match_plan(jsonb,jsonb,uuid)') and not p.prosecdef
      and p.proowner=(select proowner from pg_proc where oid='public.rebuild_unplayed_match_plan(jsonb,jsonb)'::regprocedure);
  -- Only our installed delegation is an ordinary replay. A full scoring-chain
  -- replay can instead reinstall 050's original two-argument body first.
  if btrim(body,E' \t\n')='select public.rebuild_unplayed_match_plan(match_payload,segment_payload,null::uuid);' then
    if installed_body is null then raise exception 'Missing native match-plan writer'; end if;
    return;
  end if;
  for anchor,revised in select * from (values
    ('if not public.is_admin() then', $part$if not (public.is_admin() or (selected_cup_tee is not null
    and public.is_hereford_cup_2027((match_payload ->> 'tournament_id')::uuid)
    and public.is_tournament_admin((match_payload ->> 'tournament_id')::uuid))) then$part$),
    ('course_id, tournament_id, status)', 'course_id, tournament_id, cup_tee_id, status)'),
    ($part$      'scheduled'
    ) returning id into saved_match_id;$part$, $part$      selected_cup_tee, 'scheduled'
    ) returning id into saved_match_id;$part$),
    ('update public.matches set', 'update public.matches set cup_tee_id = selected_cup_tee,')
  ) changes(old_text,new_text) loop
    anchor := replace(anchor,E'\r\n',E'\n');
    if strpos(body,anchor)=0 or length(body)-length(replace(body,anchor,''))<>length(anchor) then
      raise exception 'Unexpected native match-plan writer; refusing to replace it';
    end if;
    body := replace(body,anchor,replace(revised,E'\r\n',E'\n'));
  end loop;
  if body=installed_body then return; end if;
  -- Any other pre-existing signature must fail rather than being trusted.
  execute format('create function public.rebuild_unplayed_match_plan(match_payload jsonb,segment_payload jsonb,selected_cup_tee uuid)
    returns uuid language plpgsql security invoker set search_path = pg_catalog, pg_temp as %L',body);
  if current_user<>native_owner then
    execute format('alter function public.rebuild_unplayed_match_plan(jsonb,jsonb,uuid) owner to %I',native_owner);
  end if;
end;
$migration$;
revoke all on function public.rebuild_unplayed_match_plan(jsonb,jsonb,uuid) from public, anon, authenticated, service_role;
-- Retain the old private signature without maintaining a second implementation.
create or replace function public.rebuild_unplayed_match_plan(match_payload jsonb,segment_payload jsonb)
returns uuid language sql security definer set search_path = pg_catalog, pg_temp as $$
  select public.rebuild_unplayed_match_plan(match_payload,segment_payload,null::uuid);
$$;
revoke all on function public.rebuild_unplayed_match_plan(jsonb,jsonb) from public, anon, authenticated, service_role;

-- An individual-score nine uses the full course's SI scale. Lock the same catalog
-- rows we validate; Friday's White-only scramble restriction does not apply here.
create or replace function public.check_cup_side_plan_tee(course_key uuid, tee_key uuid, play_day date)
returns void language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare tee_name text;
begin
  perform from public.courses c where c.id=course_key and c.active
    and (c.available_from is null or c.available_from<=play_day)
    and (c.unavailable_until is null or c.unavailable_until<play_day) for share;
  if not found then raise exception 'Choose an active course available for the playing date'; end if;
  select t.name into tee_name from public.tees t where t.id=tee_key and t.course_id=course_key
    and t.rating_category in ('M','U') and t.rating is not null and t.slope is not null for share;
  if not found then raise exception 'Choose a rated men''s or unisex tee on the selected course'; end if;
  perform public.cup_2027_require_tee_name(tee_name, false);
  if not exists (select from (
      select h.hole_number,h.stroke_index from public.holes h where h.tee_id=tee_key order by h.hole_number for share
    ) holes having count(*)=18 and count(distinct hole_number)=18 and min(hole_number)=1 and max(hole_number)=18
      and count(distinct stroke_index)=18 and min(stroke_index)=1 and max(stroke_index)=18) then
    raise exception 'The tee needs holes 1–18 with 18 distinct stroke indexes';
  end if;
end;
$$;
revoke all on function public.check_cup_side_plan_tee(uuid,uuid,date) from public, anon, authenticated, service_role;

-- All three organizer RPCs enter the same 041 guard. NULL is private legacy
-- mode, never inferred from caller JSON. Only the new RPC passes an actual tee.
create or replace function public.save_guarded_ordinary_match_plan(match_payload jsonb,segment_payload jsonb,selected_cup_tee uuid)
returns uuid language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare
  edition uuid := (match_payload->>'tournament_id')::uuid;
  saved_match_id uuid := nullif(match_payload->>'id','')::uuid;
  existing_match public.matches%rowtype;
  same_plan boolean;
  first_setup boolean := match_payload->'enable_side_scoring' = 'true'::jsonb;
begin
  perform public.lock_editable_plan_tournament(edition,
    allow_tournament_admin => selected_cup_tee is not null and public.is_hereford_cup_2027(edition));
  -- Check again against the locked edition; the preliminary predicate grants no writes.
  if selected_cup_tee is not null and not public.is_hereford_cup_2027(edition) then
    raise exception 'Choose the canonical 2027 Cup edition';
  end if;
  if jsonb_typeof(segment_payload) is distinct from 'array' or jsonb_array_length(segment_payload)=0 then
    raise exception 'At least one segment is required';
  end if;

  if saved_match_id is not null then
    select * into existing_match from public.matches where id=saved_match_id and tournament_id=edition for update;
    if not found then raise exception 'Match not found in this tournament'; end if;
    if existing_match.status='final' then raise exception 'Finalized matches cannot be edited'; end if;
    if exists (select from public.texas_scramble_squads where match_id=saved_match_id) then
      raise exception 'Use the Texas Scramble session planner for a shared scorecard';
    end if;
    if selected_cup_tee is not null and existing_match.cup_tee_id is null then
      if first_setup is not true then
        raise exception 'An unbound match keeps its original scorecard unless an organizer explicitly enables side scoring';
      end if;
      if exists (select from public.match_segments s where s.match_id=saved_match_id
          and (s.entry_mode<>'individual_scores' or s.format not in ('singles','fourball'))) then
        raise exception 'Only an unplayed individual Singles or Best Ball card can be set up for side scoring';
      end if;
    end if;
    if (existing_match.cup_tee_id is not null or selected_cup_tee is not null) and existing_match.status='cancelled' then
      raise exception 'Cancelled Cup side matches cannot be edited';
    end if;

    -- Preserve 041's typed, full comparison, including optional segment IDs,
    -- assignment sides/orders and the scoring-owned live status on a rename.
    select jsonb_array_length(segment_payload) = (select count(*) from public.match_segments where match_id=saved_match_id)
      and not exists (
        select from (select * from public.match_segments where match_id=saved_match_id) s
        full join jsonb_to_recordset(segment_payload) as p(id uuid, segment_number int, start_hole int, end_hole int,
          format text, scoring_mode text, handicap_allowance text, point_value numeric, entry_mode text, players jsonb)
          on p.segment_number=s.segment_number
        where s.id is null or p.segment_number is null or (p.id is not null and p.id<>s.id)
          or (s.start_hole,s.end_hole,s.format,s.scoring_mode,s.handicap_allowance,s.point_value,s.entry_mode)
             is distinct from (p.start_hole,p.end_hole,p.format,p.scoring_mode,nullif(p.handicap_allowance,'')::numeric,
                               p.point_value,coalesce(p.entry_mode,'individual_scores'))
          or (select jsonb_agg(jsonb_build_array(a.user_id,a.team,a.side,a.playing_order) order by a.playing_order)
              from public.match_segment_players a where a.segment_id=s.id)
             is distinct from
             (select jsonb_agg(jsonb_build_array(a.user_id,a.team,a.side,a.playing_order) order by a.playing_order)
              from jsonb_to_recordset(p.players) as a(user_id uuid,team text,side text,playing_order int))
      ) and (existing_match.session,existing_match.starts_at,existing_match.course_id)
            is not distinct from (btrim(match_payload->>'session'),nullif(match_payload->>'starts_at','')::timestamptz,
                                  nullif(match_payload->>'course_id','')::uuid)
        and coalesce(match_payload->>'format',existing_match.format)=existing_match.format
        and coalesce(match_payload->>'scoring_mode',existing_match.scoring_mode)=existing_match.scoring_mode
        and coalesce(match_payload->>'status','scheduled') in ('scheduled',existing_match.status) into same_plan;
    if selected_cup_tee is not null and first_setup and existing_match.cup_tee_id is not null
       and (selected_cup_tee<>existing_match.cup_tee_id or not same_plan) then
      raise exception 'This match already has a configured tee. Refresh the plan before changing it';
    end if;
    if same_plan and (selected_cup_tee is null or selected_cup_tee=existing_match.cup_tee_id) then
      update public.matches set name=btrim(match_payload->>'name')
        where id=saved_match_id and name is distinct from btrim(match_payload->>'name');
      return saved_match_id;
    end if;
    if existing_match.cup_tee_id is not null and selected_cup_tee is null then
      raise exception 'Change a bound match only in the Cup side planner with its official tee';
    end if;
    if public.match_plan_has_recorded_play(saved_match_id) or (selected_cup_tee is not null and exists (
        select from public.rounds r where r.match_id=saved_match_id)) then
      raise exception 'Only the match name can be changed after a round is opened or play is recorded';
    end if;
  end if;

  if selected_cup_tee is not null then
    -- These fields are normally omitted or echoed by a current organizer UI.
    -- Refuse stale posted settings rather than silently making a different plan.
    if coalesce(match_payload->>'status','scheduled') not in ('scheduled',coalesce(existing_match.status,'scheduled')) then
      raise exception 'Choose a scheduled match; status changes are not a planning operation';
    end if;
    if match_payload ? 'format' and (match_payload->>'format') is distinct from (segment_payload->0->>'format') then
      raise exception 'Match format must agree with the first nine';
    end if;
    if match_payload ? 'scoring_mode' and (match_payload->>'scoring_mode') is distinct from 'net' then
      raise exception 'Cup side matches require net scoring';
    end if;
    if exists (select from jsonb_array_elements(segment_payload) s where s ? 'match_stroke_cap'
        and (s->>'match_stroke_cap')::numeric is distinct from 1) then
      raise exception 'The current Cup match stroke cap is one per hole';
    end if;
    if exists (select from jsonb_array_elements(segment_payload) s where (s->>'format' in ('singles','fourball')) is not true
        or coalesce(s->>'entry_mode','individual_scores')<>'individual_scores') then
      raise exception 'Choose individual scores for Singles or Best Ball';
    end if;
    perform public.check_cup_side_plan_tee(nullif(match_payload->>'course_id','')::uuid, selected_cup_tee,
      coalesce((nullif(match_payload->>'starts_at','')::timestamptz at time zone 'America/New_York')::date,
               (select t.starts_on from public.tournaments t where t.id=edition)));
    -- Older nines without the current one-stroke cap must go through the native
    -- planner on explicit, unplayed conversion. Do not edit the old cap in place.
    if same_plan and (existing_match.cup_tee_id is not null or not exists (
        select from public.match_segments s where s.match_id=saved_match_id and s.match_stroke_cap is distinct from 1)) then
      -- Just a tee change: keep the nines and their IDs, but as on a full native
      -- rebuild the saved lineups must still match this edition's active roster.
      if exists (select from public.match_segment_players p join public.match_segments s on s.id=p.segment_id
          where s.match_id=saved_match_id and not exists (select from public.tournament_memberships tm
            where tm.tournament_id=edition and tm.user_id=p.user_id and tm.status='active' and tm.team=p.team)) then
        raise exception 'The active tournament roster or team changed; review the lineup before changing tee';
      end if;
      update public.matches set cup_tee_id=selected_cup_tee,name=btrim(match_payload->>'name') where id=saved_match_id;
      return saved_match_id;
    end if;
  end if;
  saved_match_id := public.rebuild_unplayed_match_plan(match_payload,segment_payload,selected_cup_tee);
  update public.match_segments s set entry_mode=coalesce(p.entry_mode,'individual_scores')
    from jsonb_to_recordset(segment_payload) as p(segment_number int,entry_mode text)
    where s.match_id=saved_match_id and s.segment_number=p.segment_number
      and s.entry_mode is distinct from coalesce(p.entry_mode,'individual_scores');
  return saved_match_id;
end;
$$;
revoke all on function public.save_guarded_ordinary_match_plan(jsonb,jsonb,uuid) from public, anon, authenticated, service_role;

create or replace function public.save_match_plan_with_entry_modes(match_payload jsonb,segment_payload jsonb)
returns uuid language sql security definer set search_path = pg_catalog, pg_temp as $$
  select public.save_guarded_ordinary_match_plan(match_payload,segment_payload,null::uuid);
$$;
-- CREATE OR REPLACE keeps 041's existing grants; save_match_plan still delegates here.

create or replace function public.save_cup_side_match_plan(match_payload jsonb,segment_payload jsonb,p_tee_id uuid)
returns uuid language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  edition uuid;
  target_id uuid;
  new_name text;
begin
  -- A rename carries no plan to replay. It cannot reach the tee-change, rebuild or create paths.
  if match_payload ? 'intent' then
    if match_payload->>'intent' is distinct from 'rename' or p_tee_id is not null
       or segment_payload is distinct from '[]'::jsonb
       or match_payload - array['intent','id','tournament_id','name'] <> '{}'::jsonb then
      raise exception 'A name-only save accepts only the existing match and its new name. Reopen the match plan.';
    end if;
    new_name := btrim(match_payload->>'name');
    if jsonb_typeof(match_payload->'name') is distinct from 'string' or new_name='' then
      raise exception 'Enter a match name';
    end if;
    edition := (match_payload->>'tournament_id')::uuid;
    perform public.lock_editable_plan_tournament(edition, allow_tournament_admin => public.is_hereford_cup_2027(edition));
    if not public.is_hereford_cup_2027(edition) then raise exception 'Choose the canonical 2027 Cup edition'; end if;
    select m.id into target_id from public.matches m
      where m.tournament_id=edition and m.id=(match_payload->>'id')::uuid and m.cup_tee_id is not null
        and m.status in ('scheduled','live') and m.format in ('singles','fourball')
        and not exists (select from public.texas_scramble_squads q where q.match_id=m.id) for update;
    if not found then raise exception 'The bound match is no longer available for renaming. Reload and reopen the match plan.'; end if;
    update public.matches set name=new_name where id=target_id and name is distinct from new_name;
    return target_id;
  end if;
  if p_tee_id is null then raise exception 'Choose the official tee on the selected course'; end if;
  return public.save_guarded_ordinary_match_plan(match_payload,segment_payload,p_tee_id);
end;
$$;
-- The migration caller may be a temporary login. Keep the definer/worker chain
-- owned by the native planner's role; don't grant private workers to app roles.
do $$
declare planner_owner name; routine regprocedure;
begin
  select pg_get_userbyid(proowner) into strict planner_owner from pg_proc
    where oid='public.save_match_plan_with_entry_modes(jsonb,jsonb)'::regprocedure;
  if current_user<>planner_owner then
    foreach routine in array array['public.save_guarded_ordinary_match_plan(jsonb,jsonb,uuid)'::regprocedure,
      'public.check_cup_side_plan_tee(uuid,uuid,date)'::regprocedure,'public.save_cup_side_match_plan(jsonb,jsonb,uuid)'::regprocedure] loop
      execute format('alter function %s owner to %I',routine,planner_owner);
    end loop;
  end if;
end; $$;
revoke all on function public.save_cup_side_match_plan(jsonb,jsonb,uuid) from public, anon, authenticated, service_role;
grant execute on function public.save_cup_side_match_plan(jsonb,jsonb,uuid) to authenticated;

commit;
