begin;

-- 002 allowed even a browser UPDATE to skip the status checks for global
-- administrators. Preserve global-only edition creation and metadata editing
-- under the existing RLS, not status changes or replacing the row outright.
revoke update, delete, truncate on public.tournaments from public, anon, authenticated;
grant update (name, slug, edition_year, starts_on, ends_on) on public.tournaments to authenticated;

-- Install the control, not a change of season. Each confirmation names both
-- ends of one transition; a late Publish can never be interpreted as Go live.
create or replace function public.advance_tournament_status(
  target_tournament_id uuid, expected_status text, confirmed_status text,
  expected_updated_at timestamptz, expected_actor_id uuid, expected_edition jsonb
) returns jsonb language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  actor uuid := auth.uid();
  trip public.tournaments%rowtype;
  changed boolean;
begin
  if actor is null or actor is distinct from expected_actor_id or target_tournament_id is null then
    raise exception 'Confirm as the current organizer.' using errcode = '42501';
  end if;
  if expected_updated_at is null or ((expected_status = 'setup' and confirmed_status = 'open')
    or (expected_status = 'open' and confirmed_status = 'live')) is not true then
    raise exception 'Confirm one step: publish pairings first, then mark the tournament live.';
  end if;

  -- Share the edition fence with role changes and tournament completion. Hold
  -- the caller's membership and profile through the write, including revocation.
  perform pg_advisory_xact_lock(hashtextextended(target_tournament_id::text, 0));
  select t.* into trip from public.tournaments t where t.id = target_tournament_id for update;
  if not found then raise exception 'Tournament not found.'; end if;
  perform from public.tournament_memberships m where m.tournament_id = trip.id and m.user_id = actor for share;
  perform from public.profiles p where p.id = actor for share;
  -- 018 includes global administrators and active administrators of this UUID only.
  if public.is_tournament_admin(trip.id) is not true then
    raise exception 'Organizer access is required for this tournament.' using errcode = '42501';
  end if;
  if trip.status not in ('setup','open','live') or exists (
    select from public.legacy_editions e where e.source_tournament_id = trip.id
  ) then raise exception 'Completed or archived tournaments cannot be activated.'; end if;

  -- A global metadata edit need not stamp updated_at. Bind the confirmation
  -- to this label and public date range as well as the row ID and revision.
  if expected_edition is distinct from jsonb_build_object('name', trip.name, 'slug', trip.slug,
    'edition_year', trip.edition_year, 'starts_on', trip.starts_on, 'ends_on', trip.ends_on) then
    raise exception 'Tournament details changed. Review this edition again.';
  end if;

  -- An already reached destination is a read, not evidence that this caller changed it.
  changed := trip.status <> confirmed_status;
  if changed then
    -- Two different UUIDs can compete for the same place in a member's
    -- live/open/setup order. Serialize those decisions by the locked year,
    -- then read afresh without taking row locks on one another's editions.
    perform pg_advisory_xact_lock(hashtext('public.advance_tournament_status'), trip.edition_year);
    if trip.status = expected_status and trip.updated_at = expected_updated_at and exists (
      select from public.tournament_memberships target_member
      join public.tournament_memberships other_member on other_member.user_id = target_member.user_id
      join public.tournaments other on other.id = other_member.tournament_id
      where target_member.tournament_id = trip.id and other.id <> trip.id
        and target_member.status = 'active' and other_member.status = 'active'
        and other.edition_year = trip.edition_year and other.status = confirmed_status
    ) then
      raise exception 'This change could block player access. Ask a site administrator to resolve the status conflict.'
        using errcode = 'HC070';
    end if;
    update public.tournaments t set status = confirmed_status, updated_at = clock_timestamp()
      where t.id = target_tournament_id and t.status = expected_status and t.updated_at = expected_updated_at
      returning t.* into trip;
    if not found then raise exception 'Tournament changed. Review its status again.'; end if;
  end if;
  return jsonb_build_object('tournament_id', trip.id, 'edition_year', trip.edition_year, 'status', trip.status, 'changed', changed);
end;
$$;

-- Use the same durable writer as Finish, not a temporary migration account.
do $$
declare writer name;
begin
  select pg_get_userbyid(proowner) into strict writer from pg_proc
    where oid = 'public.complete_tournament_archive(uuid)'::regprocedure;
  execute format('alter function public.advance_tournament_status(uuid,text,text,timestamptz,uuid,jsonb) owner to %I', writer);
end;
$$;
revoke all on function public.advance_tournament_status(uuid,text,text,timestamptz,uuid,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.advance_tournament_status(uuid,text,text,timestamptz,uuid,jsonb) to authenticated;

commit;
