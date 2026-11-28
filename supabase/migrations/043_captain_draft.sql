begin;

-- Captaincy is a draft assignment, never a profile or membership role.
create table if not exists public.captain_drafts (
  tournament_id uuid primary key references public.tournaments(id) on delete restrict,
  status text not null check (status in ('open','complete','closed')),
  version integer not null check (version >= 1),
  first_side text not null check (first_side in ('cardinal','silver')),
  pick_order text not null check (pick_order in ('alternating','snake')),
  started_by uuid not null,
  started_at timestamptz not null default now(),
  closed_by uuid,
  closed_at timestamptz,
  check ((status='closed') = (closed_by is not null) and (closed_by is null) = (closed_at is null))
);

-- Store the names and identities from this draft; later changes to the roster
-- must not erase the order, attribution, or names of completed selections.
create table if not exists public.captain_draft_entries (
  tournament_id uuid not null references public.captain_drafts(tournament_id) on delete restrict,
  user_id uuid not null,
  player_name text not null,
  is_captain boolean not null,
  side text check (side in ('cardinal','silver')),
  pick_no integer check (pick_no > 0),
  picked_by uuid,
  picked_at timestamptz,
  primary key (tournament_id,user_id),
  unique (tournament_id,pick_no),
  check ((is_captain and side is not null and pick_no is null) or
    (not is_captain and (side is null) = (pick_no is null))),
  check ((pick_no is null) = (picked_by is null) and (pick_no is null) = (picked_at is null))
);
create unique index if not exists captain_draft_one_captain_per_side
  on public.captain_draft_entries (tournament_id,side) where is_captain;
alter table public.captain_drafts enable row level security;
alter table public.captain_draft_entries enable row level security;
revoke all on public.captain_drafts, public.captain_draft_entries from public, anon, authenticated, service_role;
-- Preserve the existing RPC-only roster write path under broad platform defaults.
-- TRUNCATE, unlike DELETE, does not run row-level protections.
revoke insert, update, delete, truncate on public.tournament_memberships from public, anon, authenticated;

-- Same tournament lock and root-first lock order as roster edits and archive publication.
create or replace function public.lock_captain_draft_tournament(target_tournament_id uuid, organizer_only boolean)
returns void language plpgsql set search_path = pg_catalog, public as $$
declare tournament_status text;
begin
  if auth.uid() is null then raise exception 'Authentication required' using errcode = '42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended(target_tournament_id::text,0));
  select t.status into tournament_status from public.tournaments t where t.id=target_tournament_id for update;
  if organizer_only and not public.is_tournament_admin(target_tournament_id) then
    raise exception 'Tournament administrator access required' using errcode = '42501';
  elsif not (public.is_tournament_admin(target_tournament_id) or public.has_tournament_access(target_tournament_id)) then
    raise exception 'Tournament access required' using errcode = '42501';
  end if;
  if tournament_status is null or tournament_status not in ('setup','open','live') or exists (
      select 1 from public.legacy_editions e where e.source_tournament_id=target_tournament_id) then
    raise exception 'Draft changes require a current, unarchived tournament';
  end if;
end;
$$;
revoke all on function public.lock_captain_draft_tournament(uuid,boolean) from public, anon, authenticated, service_role;

-- While open, version doubles as the number of the next pick (1-based).
create or replace function public.captain_draft_turn(d public.captain_drafts)
returns text language sql immutable strict set search_path = pg_catalog, public as $$
  select case when (d.pick_order='alternating' and d.version % 2 = 1)
    or (d.pick_order='snake' and d.version % 4 in (0,1)) then d.first_side
    when d.first_side='cardinal' then 'silver' else 'cardinal' end;
$$;
revoke all on function public.captain_draft_turn(public.captain_drafts) from public, anon, authenticated, service_role;

create or replace function public.captain_draft_roster_conflict(target_tournament_id uuid)
returns boolean language sql stable set search_path = pg_catalog, public as $$
  select exists (select 1 from public.captain_draft_entries e left join public.tournament_memberships m
    using(tournament_id,user_id) where e.tournament_id=target_tournament_id
    and (m.status is distinct from 'active' or m.team is distinct from e.side));
$$;
revoke all on function public.captain_draft_roster_conflict(uuid) from public, anon, authenticated, service_role;

create or replace function public.get_captain_draft(target_tournament_id uuid)
returns jsonb language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare
  organizer boolean := public.is_tournament_admin(target_tournament_id);
  writable boolean;
  roster jsonb;
  d public.captain_drafts%rowtype;
  entries jsonb;
  turn_side text;
  my_turn boolean := false;
  conflict boolean := false;
begin
  if auth.uid() is null or not (organizer or public.has_tournament_access(target_tournament_id)) then
    raise exception 'Tournament access required' using errcode = '42501';
  end if;
  select t.status in ('setup','open','live') and not exists (
    select 1 from public.legacy_editions e where e.source_tournament_id=t.id)
    into writable from public.tournaments t where t.id=target_tournament_id;
  if not found then raise exception 'Tournament not found'; end if;

  select coalesce(jsonb_agg(jsonb_build_object('id',p.id,'name',coalesce(nullif(btrim(p.display_name),''),'Player'),
    'team',m.team) order by p.display_name,p.id),'[]') into roster
  from public.tournament_memberships m join public.profiles p on p.id=m.user_id
  where m.tournament_id=target_tournament_id and m.status='active';
  select s.* into d from public.captain_drafts s where s.tournament_id=target_tournament_id;
  if d.status='open' and writable then
    conflict := public.captain_draft_roster_conflict(target_tournament_id);
  end if;
  if d.status='open' and writable and not conflict then
    turn_side := public.captain_draft_turn(d);
    select exists (select 1 from public.captain_draft_entries e join public.tournament_memberships m
      using (tournament_id,user_id) where e.tournament_id=target_tournament_id and e.is_captain
      and e.side=turn_side and e.user_id=auth.uid() and m.status='active' and m.team=e.side) into my_turn;
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('id',e.user_id,'name',e.player_name,'side',e.side,
    'is_captain',e.is_captain,'pick_no',e.pick_no) order by e.is_captain desc,e.pick_no,e.player_name,e.user_id),'[]')
    into entries from public.captain_draft_entries e where e.tournament_id=target_tournament_id;
  return jsonb_build_object('tournament_id',target_tournament_id,'status',coalesce(d.status,'not_started'),
    'version',coalesce(d.version,0),'writable',writable,'can_start',organizer and writable and d.status is null,
    'can_pick',my_turn,'can_close',organizer and writable and d.status is not distinct from 'open',
    'roster_conflict',conflict,'next_side',turn_side,'pick_order',d.pick_order,'first_side',d.first_side,'entries',entries,'roster',roster);
end;
$$;
revoke all on function public.get_captain_draft(uuid) from public, anon, authenticated, service_role;
grant execute on function public.get_captain_draft(uuid) to authenticated;

create or replace function public.start_captain_draft(target_tournament_id uuid, blue_captain_id uuid,
  white_captain_id uuid, pool_ids uuid[], first_side text, pick_order text)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare participants uuid[]; eligible integer;
begin
  perform public.lock_captain_draft_tournament(target_tournament_id,true);
  if exists (select 1 from public.captain_drafts d where d.tournament_id=target_tournament_id) then
    raise exception 'A draft already exists for this tournament';
  end if;
  if blue_captain_id is null or white_captain_id is null or blue_captain_id=white_captain_id then
    raise exception 'Choose two different active captains';
  end if;
  if first_side is null or first_side not in ('cardinal','silver') or pick_order is null or pick_order not in ('alternating','snake') then
    raise exception 'Choose a valid first side and pick order';
  end if;
  if coalesce(cardinality(pool_ids),0)=0 or array_ndims(pool_ids)<>1 then raise exception 'Choose a participating pool'; end if;
  participants := array[blue_captain_id,white_captain_id] || pool_ids;
  if (select count(distinct id) from unnest(participants) id)<>cardinality(participants) then
    raise exception 'Pool players must be distinct and cannot include the captains';
  end if;
  perform 1 from public.tournament_memberships m where m.tournament_id=target_tournament_id
    and m.user_id=any(participants) order by m.user_id for update;
  select count(*) into eligible from public.tournament_memberships m where m.tournament_id=target_tournament_id
    and m.user_id=any(participants) and m.status='active' and (m.team is null or
      (m.user_id=blue_captain_id and m.team='cardinal') or (m.user_id=white_captain_id and m.team='silver'));
  if eligible<>cardinality(participants) then
    raise exception 'Every pool player must be active and unassigned; captains must be active and compatible with their side';
  end if;

  insert into public.captain_drafts(tournament_id,status,version,first_side,pick_order,started_by)
    values(target_tournament_id,'open',1,first_side,pick_order,auth.uid());
  insert into public.captain_draft_entries(tournament_id,user_id,player_name,is_captain,side)
    select target_tournament_id,p.id,coalesce(nullif(btrim(p.display_name),''),'Player'),p.id in (blue_captain_id,white_captain_id),
      case p.id when blue_captain_id then 'cardinal' when white_captain_id then 'silver' end
    from public.profiles p where p.id=any(participants);
  update public.tournament_memberships m set team=e.side,updated_at=now()
    from public.captain_draft_entries e where m.tournament_id=target_tournament_id and e.tournament_id=m.tournament_id
    and e.user_id=m.user_id and e.is_captain and m.status='active' and m.team is null;
  return public.get_captain_draft(target_tournament_id);
end;
$$;
revoke all on function public.start_captain_draft(uuid,uuid,uuid,uuid[],text,text) from public, anon, authenticated, service_role;
grant execute on function public.start_captain_draft(uuid,uuid,uuid,uuid[],text,text) to authenticated;

create or replace function public.pick_captain_draft(target_tournament_id uuid, player_id uuid, expected_version integer)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare d public.captain_drafts%rowtype; turn_side text;
begin
  perform public.lock_captain_draft_tournament(target_tournament_id,false);
  select s.* into d from public.captain_drafts s where s.tournament_id=target_tournament_id for update;
  if d.status is distinct from 'open' then raise exception 'Draft is not open'; end if;
  if d.version is distinct from expected_version then raise exception 'Draft changed. Refresh before choosing again.'; end if;
  if public.captain_draft_roster_conflict(target_tournament_id) then
    raise exception 'The draft roster changed. An organizer can close the draft and keep its selections.';
  end if;
  turn_side := public.captain_draft_turn(d);

  perform 1 from public.tournament_memberships m where m.tournament_id=target_tournament_id
    and m.user_id in (auth.uid(),player_id) order by m.user_id for update;
  if not exists (select 1 from public.captain_draft_entries e join public.tournament_memberships m using(tournament_id,user_id)
    where e.tournament_id=target_tournament_id and e.user_id=auth.uid() and e.is_captain and e.side=turn_side
    and m.status='active' and m.team=e.side) then
    raise exception 'Only the captain whose turn it is can pick' using errcode = '42501';
  end if;
  update public.captain_draft_entries e set side=turn_side,pick_no=d.version,picked_by=auth.uid(),picked_at=now()
    where e.tournament_id=target_tournament_id and e.user_id=player_id and not e.is_captain and e.side is null;
  if not found then raise exception 'Choose an available pool player'; end if;
  update public.tournament_memberships m set team=turn_side,updated_at=now()
    where m.tournament_id=target_tournament_id and m.user_id=player_id and m.status='active' and m.team is null;
  if not found then raise exception 'Pool player is no longer active and available'; end if;

  update public.captain_drafts s set version=d.version+1,status=case when exists (
    select 1 from public.captain_draft_entries e where e.tournament_id=target_tournament_id and e.side is null
  ) then 'open' else 'complete' end where s.tournament_id=target_tournament_id;
  return public.get_captain_draft(target_tournament_id);
end;
$$;
revoke all on function public.pick_captain_draft(uuid,uuid,integer) from public, anon, authenticated, service_role;
grant execute on function public.pick_captain_draft(uuid,uuid,integer) to authenticated;

-- End early without a reset, rollback of picks, role change, or a new draft.
create or replace function public.close_captain_draft(target_tournament_id uuid, expected_version integer)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  perform public.lock_captain_draft_tournament(target_tournament_id,true);
  update public.captain_drafts d set status='closed',version=d.version+1,closed_by=auth.uid(),closed_at=now()
    where d.tournament_id=target_tournament_id and d.status='open' and d.version=expected_version;
  if not found then raise exception 'Draft changed or is not open. Refresh before closing.'; end if;
  return public.get_captain_draft(target_tournament_id);
end;
$$;
revoke all on function public.close_captain_draft(uuid,integer) from public, anon, authenticated, service_role;
grant execute on function public.close_captain_draft(uuid,integer) to authenticated;

-- Picks set the entry first, then its actual membership in the same transaction.
-- No caller-controlled bypass flag. Unrelated members and role-only edits pass.
create or replace function public.guard_captain_draft_membership()
returns trigger language plpgsql security definer set search_path = pg_catalog, public as $$
declare expected_side text;
begin
  select e.side into expected_side from public.captain_draft_entries e
    join public.captain_drafts d using(tournament_id) join public.tournaments t on t.id=d.tournament_id
    where e.tournament_id=old.tournament_id and e.user_id=old.user_id and d.status='open'
    and t.status in ('setup','open','live') and not exists (
      select 1 from public.legacy_editions l where l.source_tournament_id=t.id);
  if found then
    if tg_op='DELETE' or new.tournament_id is distinct from old.tournament_id or new.user_id is distinct from old.user_id
      or new.status is distinct from 'active' or new.team is distinct from expected_side then
      raise exception 'This player is in an open draft. Finish or close the draft before changing the roster.';
    end if;
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$$;
revoke all on function public.guard_captain_draft_membership() from public, anon, authenticated, service_role;
drop trigger if exists guard_captain_draft_membership on public.tournament_memberships;
create trigger guard_captain_draft_membership before delete or update of tournament_id,user_id,status,team
  on public.tournament_memberships for each row execute function public.guard_captain_draft_membership();

commit;
