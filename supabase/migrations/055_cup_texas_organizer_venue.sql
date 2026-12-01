begin;

-- Old player pages can still submit a first-tee choice. Keep the existing RPC
-- and its read-only same-tee reply, but reserve the first actual Cup binding for Admin.
create or replace function public.cup_texas_require_organizer()
returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if public.is_hereford_cup_2027(new.tournament_id) then
    if public.is_tournament_admin(new.tournament_id) is not true then
      raise exception using errcode='42501',message='The organizer sets the course and tee for this Cup matchup.';
    end if;
    if not exists (select from public.tournaments t where t.id=new.tournament_id and t.status in ('setup','open','live'))
       or exists (select from public.legacy_editions e where e.source_tournament_id=new.tournament_id) then
      raise exception 'An archived or closed Cup keeps its original scorecard.';
    end if;
    -- This first binding freezes the native squad handicaps. Lock and verify
    -- those profiles first; a signup's placeholder zero is not confirmed scratch.
    if (select bool_and(not golfer.handicap_needs_entry and golfer.handicap_index is not null) from (
      select p.handicap_needs_entry,p.handicap_index from public.texas_scramble_squads q
      join public.texas_scramble_squad_players a on a.squad_id=q.id
      join public.profiles p on p.id=a.user_id where q.session_id=new.id order by p.id for share of p
    ) golfer) is not true then
      raise exception 'A confirmed handicap index is required for every golfer before setting the Cup venue.';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function public.cup_texas_require_organizer() from public, anon, authenticated, service_role;
drop trigger if exists cup_texas_organizer_first_venue on public.texas_scramble_sessions;
create trigger cup_texas_organizer_first_venue before update of course_id,tee_id on public.texas_scramble_sessions
  for each row when (old.tee_id is null and new.tee_id is not null) execute function public.cup_texas_require_organizer();

-- The native planner creates squads before binding the tee in the same transaction.
-- Check its final row, not that intermediate NULL. An untouched old lineup is not replanned.
create or replace function public.check_planned_cup_texas_venue()
returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if public.is_hereford_cup_2027(new.tournament_id) and exists (select from public.texas_scramble_sessions s
      where s.id=new.id and (s.course_id is null or s.tee_id is null)) then
    raise exception 'Choose the course and tee before saving the Cup lineup.';
  end if;
  return null;
end;
$$;
revoke all on function public.check_planned_cup_texas_venue() from public, anon, authenticated, service_role;
drop trigger if exists cup_texas_planned_venue on public.texas_scramble_sessions;
create constraint trigger cup_texas_planned_venue after insert or update of required_tee_shots on public.texas_scramble_sessions
  deferrable initially deferred for each row when (new.tee_id is null) execute function public.check_planned_cup_texas_venue();

-- An old Texas lineup may still need a course and tee. Attaching its first
-- venue must not run the lineup rebuilder or apply today's drive minimum.
create or replace function public.set_cup_texas_venue(
  p_tournament_id uuid, p_session_id uuid, p_expected_updated_at timestamptz, p_course_id uuid, p_tee_id uuid
) returns jsonb language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  session_row public.texas_scramble_sessions%rowtype;
begin
  perform public.lock_editable_plan_tournament(p_tournament_id, true);
  if public.is_hereford_cup_2027(p_tournament_id) is not true then
    raise exception 'Choose the active 2027 Cup for this setup.';
  end if;
  select * into session_row from public.texas_scramble_sessions
    where tournament_id=p_tournament_id and id=p_session_id for update;
  if not found or p_expected_updated_at is null or session_row.updated_at is distinct from p_expected_updated_at
     or session_row.status <> 'scheduled' or session_row.course_id is not null or session_row.tee_id is not null then
    raise exception 'The lineup changed. Refresh before setting the course and tee.';
  end if;
  if p_course_id is null or p_tee_id is null then raise exception 'Select a course and tee for this lineup.'; end if;
  -- Native submitters take the same session lock before they record play.
  if not exists (select 1 from public.texas_scramble_squads where session_id=p_session_id)
    or exists (select 1 from public.texas_scramble_squads q join public.matches m on m.id=q.match_id
      where q.session_id=p_session_id and (m.tournament_id is distinct from p_tournament_id or q.status='final'
        or m.status not in ('scheduled','live') or public.match_plan_has_recorded_play(m.id))) then
    raise exception 'Only an unplayed, assigned lineup can be configured.';
  end if;
  -- Same rated-tee validation and handicap calculation as the published Friday card.
  return public.select_texas_scramble_course_tee(p_session_id,p_course_id,p_tee_id);
end;
$$;
revoke all on function public.set_cup_texas_venue(uuid,uuid,timestamptz,uuid,uuid) from public, anon, authenticated, service_role;
grant execute on function public.set_cup_texas_venue(uuid,uuid,timestamptz,uuid,uuid) to authenticated;
commit;
