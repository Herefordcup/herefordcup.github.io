begin;

-- Only this overload opts into the reviewed preset teams. Keep 043's six-argument
-- RPC unchanged for clients that did not send a snapshot.
create or replace function public.start_captain_draft(
  target_tournament_id uuid, blue_captain_id uuid, white_captain_id uuid,
  pool_ids uuid[], first_side text, pick_order text, expected_teams jsonb
) returns jsonb language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  participants uuid[];
  active_count bigint;
  observed_teams jsonb;
begin
  perform public.lock_captain_draft_tournament(target_tournament_id, true);
  if exists (select from public.captain_drafts d where d.tournament_id = target_tournament_id) then
    raise exception 'A draft already exists for this tournament';
  end if;
  if coalesce(cardinality(pool_ids), 0) = 0 or array_ndims(pool_ids) <> 1 then
    raise exception 'Choose a nonempty participating pool';
  end if;
  if first_side is null or first_side not in ('cardinal', 'silver') or
     pick_order is null or pick_order not in ('alternating', 'snake') then
    raise exception 'Choose a valid first side and pick order';
  end if;

  participants := array[blue_captain_id, white_captain_id] || pool_ids;
  select count(*), jsonb_object_agg(m.user_id, m.team) into active_count, observed_teams
  from (select tm.user_id, tm.team from public.tournament_memberships tm
    where tm.tournament_id = target_tournament_id and tm.user_id = any(participants) and tm.status = 'active'
    order by tm.user_id for update) m;
  -- There is exactly one membership per edition/person. A duplicate (including
  -- a captain in the pool), a NULL, or a missing/inactive member leaves a short count.
  if active_count <> cardinality(participants) then
    raise exception 'Choose distinct active captains and pool players in this tournament';
  end if;
  -- Compare the whole typed object: JSON null is a value, not an absent key.
  if expected_teams is distinct from observed_teams then
    raise exception 'The team snapshot changed or is incomplete. Refresh the roster before starting the draft.';
  end if;

  -- The native planners share the edition lock. Ordinary and Texas cards save
  -- match/segment assignments; paired Scramble saves its own four-player roster.
  -- Refuse a conflicting slot rather than changing a lineup or stranding its scorecard.
  if exists (
    select from (
      select p.user_id, p.team from public.matches m join public.match_players p on p.match_id = m.id
      where m.tournament_id = target_tournament_id
      union all
      select p.user_id, p.team from public.matches m join public.match_segments s on s.match_id = m.id
      join public.match_segment_players p on p.segment_id = s.id where m.tournament_id = target_tournament_id
      union all
      select p.user_id, p.side from public.pair_scramble_matches m
      cross join lateral jsonb_to_recordset(m.roster) as p(user_id uuid, side text)
      where m.tournament_id = target_tournament_id
    ) slot where slot.user_id = any(participants) and slot.team is distinct from
      case slot.user_id when blue_captain_id then 'cardinal' when white_captain_id then 'silver' end
  ) then
    raise exception 'The proposed draft teams conflict with a saved lineup. Review the existing scorecard before starting the draft.';
  end if;

  -- Write each changed membership directly to its starting side. Captaincy is
  -- a draft entry, not a role; an unpicked pool member has no team or pick yet.
  with starting_sides(user_id, team) as (
    values (blue_captain_id, 'cardinal'), (white_captain_id, 'silver')
    union all select id, null from unnest(pool_ids) as pool(id)
  )
  update public.tournament_memberships m set team = s.team, updated_at = now()
    from starting_sides s where m.tournament_id = target_tournament_id and m.user_id = s.user_id
    and m.status = 'active' and m.team is distinct from s.team;

  -- 043 reuses the same transaction locks and creates the draft, its entries,
  -- and the returned snapshot. Any failure also rolls back the team changes.
  return public.start_captain_draft(target_tournament_id, blue_captain_id, white_captain_id, pool_ids, first_side, pick_order);
end;
$$;
-- The overload must run as the owner of the verified writer and its private
-- lock helper, not as whichever release role happened to apply this migration.
do $$
declare draft_owner name;
begin
  select pg_get_userbyid(core.proowner) into draft_owner from pg_proc core, pg_proc added
  where core.oid = 'public.start_captain_draft(uuid,uuid,uuid,uuid[],text,text)'::regprocedure
    and added.oid = 'public.start_captain_draft(uuid,uuid,uuid,uuid[],text,text,jsonb)'::regprocedure
    and added.proowner <> core.proowner;
  if found then
    execute format('alter function public.start_captain_draft(uuid,uuid,uuid,uuid[],text,text,jsonb) owner to %I', draft_owner);
  end if;
end;
$$;
revoke all on function public.start_captain_draft(uuid,uuid,uuid,uuid[],text,text,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.start_captain_draft(uuid,uuid,uuid,uuid[],text,text,jsonb) to authenticated;

commit;
