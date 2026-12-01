begin;

-- Take the same publication fence as 045/046 before the contest table's DDL lock.
select pg_advisory_xact_lock(hashtextextended(t.id::text, 0))
from public.tournaments t where public.is_hereford_cup_2027(t.id);

-- The outcome RPC has no note input. Store that absence as NULL, not as prose
-- attributed to the organizer. Running events and no-points closures are unchanged.
alter table public.skills_contests drop constraint skills_contests_check;
alter table public.skills_contests add constraint skills_contests_check check (
  (state='running' and counts_for_cup is null and decision_note is null) or
  (state='confirmed' and counts_for_cup is not null and (decision_note is not null or counts_for_cup)) or
  (state='closed_no_points' and counts_for_cup is false and decision_note is not null)
);

-- A note-free decision can only be made by record_skills_outcome. The released
-- confirm_skills_podium still requires a real note and qualifying entrants;
-- retain its 052 fixed awards and its exact, read-only historical retries.
create or replace function public.check_2027_skills_podium()
returns trigger language plpgsql set search_path = pg_catalog, public as $$
begin
  if new.decision_note is null then
    if not public.is_hereford_cup_2027(new.tournament_id) or new.counts_for_cup is not true or array(
      select p.place from public.skills_places p where p.event_id=new.id order by p.place
    ) not in (array[1],array[1,2],array[1,2,3]) then
      raise exception 'An outcome needs one to three consecutive places in the 2027 Cup.';
    end if;
  elsif tg_op='UPDATE' and old.state='running' and public.is_hereford_cup_2027(new.tournament_id) and (new.counts_for_cup is not true or array(
    select p.half_points from public.skills_places p where p.event_id=new.id order by p.place
  ) is distinct from array[2,1,1]) then
    raise exception 'A confirmed 2027 skills podium must count for the Cup: 1st 1 point, 2nd 0.5, 3rd 0.5.';
  end if;
  return new;
end; $$;
-- Preserve the 045 note requirement outside this edition even on a trusted
-- import. Check 052's fixed amounts only on its original settlement transition.
create or replace trigger check_2027_skills_podium before insert or update of state,decision_note,counts_for_cup,tournament_id,id
  on public.skills_contests for each row when (new.state='confirmed') execute function public.check_2027_skills_podium();

-- Omitted ranks have no live row. If either confirmation RPC later restores
-- one, recover just its stable source ID (never the old golfer, team or points).
create or replace function public.restore_skills_place_source()
returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$
declare previous_id uuid;
begin
  select (a.after_value->'podium'->(new.place-1)->>'source_id')::uuid into previous_id
    from public.skills_contest_audit a where a.event_id=new.event_id and a.action='confirm'
      and jsonb_array_length(a.after_value->'podium') >= new.place
    order by a.revision desc limit 1;
  new.source_id := coalesce(previous_id,new.source_id);
  return new;
end; $$;
revoke all on function public.restore_skills_place_source() from public,anon,authenticated,service_role;
create or replace trigger restore_skills_place_source before insert on public.skills_places
  for each row when (new.place>1 and public.is_hereford_cup_2027(new.tournament_id))
  execute function public.restore_skills_place_source();

-- The 045 member/organizer projection is unchanged apart from the capability
-- bit. Determine it from this tournament at read time, even on a fresh install.
create or replace function public.get_skills_contests(target_tournament_id uuid)
returns jsonb language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare organizer boolean := public.is_tournament_admin(target_tournament_id);
begin
  if auth.uid() is null or not (organizer or public.has_tournament_access(target_tournament_id)) then raise exception 'Active tournament access required'; end if;
  return jsonb_build_object('tournament_id',target_tournament_id,'outcome_entry',public.is_hereford_cup_2027(target_tournament_id),
    'editable',organizer and exists(select from public.tournaments t
    where t.id=target_tournament_id and t.status in ('setup','open','live') and not exists(select from public.legacy_editions l where l.source_tournament_id=t.id)),
    'contests',coalesce((select jsonb_agg(to_jsonb(c) || jsonb_build_object(
      'entries',coalesce((select jsonb_agg(to_jsonb(e) order by array_position(array['qualifying','elimination','final','tiebreak'],e.stage),
        e.best_yards desc nulls last,e.qualifying_strokes nulls last,e.display_name,e.player_id) from public.skills_entries e where e.event_id=c.id),'[]'::jsonb),
      'podium',coalesce((select jsonb_agg(to_jsonb(p) - 'half_points' || jsonb_build_object('points',p.half_points*0.5) order by p.place)
        from public.skills_places p where p.event_id=c.id and c.state='confirmed'),'[]'::jsonb)
    ) || case when organizer then jsonb_build_object('previous_decision',(select a.after_value from public.skills_contest_audit a
      where c.state='running' and a.event_id=c.id and a.action in ('confirm','end_no_points') order by a.revision desc limit 1), 'history',coalesce((select jsonb_agg(to_jsonb(h) order by h.revision desc)
      from (select a.revision,a.action,a.reason,a.changed_at from public.skills_contest_audit a where a.event_id=c.id order by a.revision desc limit 12) h),'[]'::jsonb))
      else '{}'::jsonb end order by case c.kind when 'long_drive' then 1 else 2 end) from public.skills_contests c where c.tournament_id=target_tournament_id),'[]'::jsonb));
end; $$;

create or replace function public.record_skills_outcome(target_tournament_id uuid, contest_kind text,
  target_event_id uuid, expected_revision integer, podium_players uuid[], place_points numeric[])
returns jsonb language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  c public.skills_contests;
  saved public.skills_contests;
  event_key uuid;
  next_revision integer;
  placed integer;
  observed jsonb := jsonb_build_object('event_id',target_event_id,'revision',expected_revision);
begin
  perform public.skills_lock_tournament(target_tournament_id);
  if not public.is_hereford_cup_2027(target_tournament_id) then raise exception 'Choose the active 2027 Cup.'; end if;
  if contest_kind is null or contest_kind not in ('long_drive','cradle') then raise exception 'Unknown skills contest kind.'; end if;
  if array_ndims(podium_players) is distinct from 1 or array_lower(podium_players,1) <> 1
    or cardinality(podium_players) not between 1 and 3
    or (select count(distinct p) from unnest(podium_players) p) <> cardinality(podium_players) then
    raise exception 'Choose one to three distinct players, in place order.';
  end if;
  if array_ndims(place_points) is distinct from 1 or array_lower(place_points,1) <> 1
    or cardinality(place_points) <> cardinality(podium_players)
    or exists (select from unnest(place_points) n where n is null or n not between 0 and 1000 or mod(n,0.5)<>0) then
    raise exception 'Choose explicit points for each place: 0–1000 in half-point steps.';
  end if;

  select e.* into c from public.skills_contests e
    where e.tournament_id=target_tournament_id and e.kind=contest_kind for update;
  if not found then
    if target_event_id is not null or expected_revision is not null then raise exception 'Contest changed. Refresh first.'; end if;
    event_key := public.start_skills_contest(target_tournament_id,contest_kind);
    select e.* into strict c from public.skills_contests e where e.id=event_key for update;
  -- Retry a committed Save as a read, not a second confirmation. A blank form
  -- must not claim a result entered against a pre-existing or reopened event.
  elsif c.state='confirmed' and exists (
    select from public.skills_contest_audit a where a.event_id=c.id and a.revision=c.revision and a.action='confirm'
      and a.actor_id=auth.uid() and a.before_value->'outcome_target'=observed
  ) and (select array_agg(p.player_id order by p.place)=podium_players
            and array_agg(p.half_points * 0.5 order by p.place)=place_points
         from public.skills_places p where p.event_id=c.id) then
    return jsonb_build_object('event_id',c.id,'revision',c.revision);
  elsif c.id is distinct from target_event_id or c.revision is distinct from expected_revision then
    raise exception 'Contest or revision changed. Refresh first.';
  end if;
  if c.state <> 'running' then raise exception 'Reopen this contest for correction first.'; end if;

  -- Withdrawn slots survive Reopen for review. Only this confirmed Save may
  -- discard omitted places; the preceding audit still contains their full rows.
  delete from public.skills_places p where p.event_id=c.id and p.place>cardinality(podium_players);
  with roster as materialized (
    select m.user_id,m.team,public.skills_note(p.display_name) as display_name
    from public.tournament_memberships m join public.profiles p on p.id=m.user_id
    where m.tournament_id=c.tournament_id and m.user_id=any(podium_players) and m.status='active'
      and m.team in ('cardinal','silver') and length(public.skills_note(p.display_name)) between 1 and 120
    order by m.user_id for share of m,p
  )
  insert into public.skills_places(tournament_id,event_id,place,player_id,display_name,side,half_points)
    select c.tournament_id,c.id,s.n,r.user_id,r.display_name,r.team,(place_points[s.n]*2)::integer
    from unnest(podium_players) with ordinality s(player,n) join roster r on r.user_id=s.player
    on conflict (event_id,place) do update set player_id=excluded.player_id, display_name=excluded.display_name,
      side=excluded.side, half_points=excluded.half_points;
  get diagnostics placed = row_count;
  if placed <> cardinality(podium_players) then raise exception 'Each place needs a named, active player assigned to a team in this tournament.'; end if;

  update public.skills_contests e set state='confirmed',counts_for_cup=true,decision_note=null
    where e.id=c.id returning e.* into saved;
  next_revision := public.skills_record_change(c,'confirm',null,
    public.skills_decision_snapshot(c) || jsonb_build_object('outcome_target',observed), public.skills_decision_snapshot(saved));
  return jsonb_build_object('event_id',c.id,'revision',next_revision);
end; $$;
-- Keep these functions with the owner of 045's private lock/audit helpers, not
-- a transient deployment login. CREATE OR REPLACE retains the other routines' owners.
do $$ declare skills_owner name;
begin
  select pg_get_userbyid(proowner) into strict skills_owner from pg_proc
    where oid='public.confirm_skills_podium(uuid,uuid,integer,uuid[],boolean,numeric[],text)'::regprocedure;
  if current_user <> skills_owner then
    execute format('alter function public.record_skills_outcome(uuid,text,uuid,integer,uuid[],numeric[]) owner to %I',skills_owner);
    execute format('alter function public.restore_skills_place_source() owner to %I',skills_owner);
  end if;
end; $$;
revoke all on function public.record_skills_outcome(uuid,text,uuid,integer,uuid[],numeric[]) from public,anon,authenticated,service_role;
grant execute on function public.record_skills_outcome(uuid,text,uuid,integer,uuid[],numeric[]) to authenticated;

commit;
