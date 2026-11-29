begin;

-- A scheduled itinerary item is not a scoring event. No contests or entrants are seeded.
create table if not exists public.skills_contests (
  id uuid primary key default gen_random_uuid(),
  tournament_id uuid not null references public.tournaments(id) on delete restrict,
  kind text not null check (kind in ('long_drive','cradle')),
  state text not null default 'running' check (state in ('running','confirmed','closed_no_points')),
  revision integer not null default 1 check (revision >= 1),
  counts_for_cup boolean,
  decision_note text,
  unique (tournament_id,kind), unique (tournament_id,id,kind), unique (tournament_id,id),
  check ((state='running' and counts_for_cup is null and decision_note is null)
    or (state='confirmed' and counts_for_cup is not null and decision_note is not null)
    or (state='closed_no_points' and counts_for_cup is false and decision_note is not null))
);
alter table public.skills_contests enable row level security;
drop policy if exists skills_contests_read on public.skills_contests;
create policy skills_contests_read on public.skills_contests for select to authenticated
  using (public.has_tournament_access(tournament_id) or public.is_tournament_admin(tournament_id));
revoke all on public.skills_contests from public, anon, authenticated, service_role;
grant select on public.skills_contests to authenticated;

create or replace view public.skills_cup_events with (security_invoker = true) as
  select c.tournament_id, c.id as event_id, (c.state <> 'running') as finished,
    (c.state <> 'running' and c.counts_for_cup is false) as no_cup_awards from public.skills_contests c;
revoke all on public.skills_cup_events from public, anon, authenticated, service_role;
grant select on public.skills_cup_events to authenticated;

-- Same parent lock, then status/archive guard as 042. Call only from the guarded RPCs.
create or replace function public.skills_lock_tournament(target_tournament_id uuid)
returns void language plpgsql set search_path = pg_catalog, public as $$
declare current_status text;
begin
  if auth.uid() is null or target_tournament_id is null then raise exception 'Authentication and tournament required'; end if;
  perform pg_advisory_xact_lock(hashtextextended(target_tournament_id::text,0));
  select t.status into current_status from public.tournaments t where t.id=target_tournament_id for share;
  if not public.is_tournament_admin(target_tournament_id) then raise exception 'Tournament administrator access required'; end if;
  if current_status is null or current_status not in ('setup','open','live')
     or exists (select from public.legacy_editions e where e.source_tournament_id=target_tournament_id) then
    raise exception 'Skills contests are read-only for a completed or archived tournament';
  end if;
end; $$;
revoke all on function public.skills_lock_tournament(uuid) from public, anon, authenticated, service_role;



-- One score sheet per entrant and stage; no stage row means not entered. A null
-- position in a nonempty drives array is an actual attempt with no valid distance.
create or replace function public.skills_best_drive(yards numeric[]) returns numeric
language sql immutable strict set search_path = pg_catalog as $$ select max(y) from unnest(yards) y $$;
revoke all on function public.skills_best_drive(numeric[]) from public, anon, authenticated, service_role;
create table if not exists public.skills_entries (
  tournament_id uuid not null, event_id uuid not null, kind text not null,
  player_id uuid not null, display_name text not null,
  stage text not null check (stage in ('qualifying','elimination','final','tiebreak')),
  drive_attempts numeric[], best_yards numeric generated always as (public.skills_best_drive(drive_attempts)) stored,
  qualifying_strokes integer, result_note text check (char_length(result_note)<=500),
  primary key (event_id,player_id,stage),
  foreign key (tournament_id,event_id,kind) references public.skills_contests(tournament_id,id,kind),
  check ((kind='long_drive' and qualifying_strokes is null and
      (drive_attempts is not null or (stage<>'qualifying' and result_note is not null))) or
    (kind='cradle' and drive_attempts is null and ((stage='qualifying' and qualifying_strokes is not null and qualifying_strokes between 7 and 999)
      or (stage<>'qualifying' and qualifying_strokes is null and result_note is not null))))
);
create table if not exists public.skills_places (
  source_id uuid primary key default gen_random_uuid(), tournament_id uuid not null, event_id uuid not null,
  place integer not null check (place between 1 and 3), player_id uuid not null, display_name text not null,
  side text check (side in ('cardinal','silver')), half_points integer not null check (half_points between 0 and 2000),
  unique (event_id,place), unique (event_id,player_id) deferrable initially deferred,
  foreign key (tournament_id,event_id) references public.skills_contests(tournament_id,id)
);
create table if not exists public.skills_contest_audit (
  tournament_id uuid not null, event_id uuid not null, revision integer not null,
  action text not null, actor_id uuid not null, changed_at timestamptz not null default clock_timestamp(),
  reason text, before_value jsonb, after_value jsonb,
  primary key(event_id,revision), foreign key (tournament_id,event_id) references public.skills_contests(tournament_id,id)
);
alter table public.skills_entries enable row level security;
alter table public.skills_places enable row level security;
alter table public.skills_contest_audit enable row level security;
drop policy if exists skills_entries_read on public.skills_entries;
create policy skills_entries_read on public.skills_entries for select to authenticated
  using (public.has_tournament_access(tournament_id) or public.is_tournament_admin(tournament_id));
drop policy if exists skills_places_read on public.skills_places;
create policy skills_places_read on public.skills_places for select to authenticated
  using (exists (select from public.skills_contests c where c.id=event_id and c.state='confirmed'));
drop policy if exists skills_audit_read on public.skills_contest_audit;
create policy skills_audit_read on public.skills_contest_audit for select to authenticated using (public.is_tournament_admin(tournament_id));
revoke all on public.skills_entries,public.skills_places,public.skills_contest_audit from public, anon, authenticated, service_role;
grant select on public.skills_entries,public.skills_places,public.skills_contest_audit to authenticated;

create or replace view public.skills_cup_rows with (security_invoker = true) as
  select c.tournament_id,p.source_id,(case c.kind when 'long_drive' then 0 else 3 end + p.place) as display_order,
    (case c.kind when 'long_drive' then 'Long Drive' else 'The Cradle' end) as event_name,
    (case p.place when 1 then '1st' when 2 then '2nd' else '3rd' end || ' · ' || p.display_name || ' · ' ||
      case p.side when 'cardinal' then 'Blue' when 'silver' then 'White' end) as result_label,
    (case when p.side='cardinal' then p.half_points * 0.5 else 0 end)::numeric(7,1) as blue_points,
    (case when p.side='silver' then p.half_points * 0.5 else 0 end)::numeric(7,1) as white_points
  from public.skills_contests c join public.skills_places p on p.event_id=c.id and p.tournament_id=c.tournament_id
  where c.state='confirmed' and c.counts_for_cup;
revoke all on public.skills_cup_rows from public, anon, authenticated, service_role;
grant select on public.skills_cup_rows to authenticated;

create or replace function public.start_skills_contest(target_tournament_id uuid, contest_kind text)
returns uuid language plpgsql security definer set search_path = pg_catalog, public as $$
declare event_key uuid;
begin
  perform public.skills_lock_tournament(target_tournament_id);
  if contest_kind is null or contest_kind not in ('long_drive','cradle') then raise exception 'Unknown skills contest kind'; end if;
  insert into public.skills_contests(tournament_id,kind) values (target_tournament_id,contest_kind)
    on conflict (tournament_id,kind) do nothing returning id into event_key;
  if event_key is null then
    select c.id into strict event_key from public.skills_contests c where c.tournament_id=target_tournament_id and c.kind=contest_kind;
  else
    insert into public.skills_contest_audit(tournament_id,event_id,revision,action,actor_id,after_value)
      values(target_tournament_id,event_key,1,'start',auth.uid(),jsonb_build_object('kind',contest_kind,'state','running'));
  end if;
  return event_key;
end; $$;
revoke all on function public.start_skills_contest(uuid,text) from public, anon, authenticated, service_role;
grant execute on function public.start_skills_contest(uuid,text) to authenticated;

create or replace function public.skills_lock_event(target_tournament_id uuid,target_event_id uuid)
returns public.skills_contests language plpgsql set search_path = pg_catalog, public as $$
declare c public.skills_contests;
begin
  perform public.skills_lock_tournament(target_tournament_id);
  select e.* into c from public.skills_contests e where e.tournament_id=target_tournament_id and e.id=target_event_id for update;
  if not found then raise exception 'Contest not found in this tournament'; end if;
  return c;
end; $$;
revoke all on function public.skills_lock_event(uuid,uuid) from public, anon, authenticated, service_role;

create or replace function public.skills_note(value text) returns text language sql immutable strict set search_path = pg_catalog as $$
  select nullif(regexp_replace(value,'^[[:space:]]+|[[:space:]]+$','','g'),'')
$$;
revoke all on function public.skills_note(text) from public, anon, authenticated, service_role;

-- The event row/advisory locks are already held. Advance the CAS token and
-- commit the before/after record in the same transaction, never from browser data.
create or replace function public.skills_record_change(c public.skills_contests, operation text, reason text, prior jsonb, saved jsonb)
returns integer language plpgsql set search_path = pg_catalog, public as $$
declare next_rev integer;
begin
  update public.skills_contests e set revision=e.revision+1 where e.id=c.id and e.revision=c.revision returning e.revision into strict next_rev;
  insert into public.skills_contest_audit(tournament_id,event_id,revision,action,actor_id,reason,before_value,after_value)
    values(c.tournament_id,c.id,next_rev,operation,auth.uid(),reason,prior,saved);
  return next_rev;
end; $$;
revoke all on function public.skills_record_change(public.skills_contests,text,text,jsonb,jsonb) from public, anon, authenticated, service_role;

create or replace function public.save_skills_entry(target_tournament_id uuid,target_event_id uuid,expected_revision integer,
  target_player_id uuid,target_stage text,drive_attempts numeric[],qualifying_strokes integer,result_note text,change_reason text)
returns integer language plpgsql security definer set search_path = pg_catalog, public as $$
declare c public.skills_contests; prior public.skills_entries; saved public.skills_entries; member_name text;
  note text := public.skills_note(result_note); why text := public.skills_note(change_reason);
begin
  c := public.skills_lock_event(target_tournament_id,target_event_id);
  if c.revision is distinct from expected_revision then raise exception 'Contest revision changed. Refresh first.'; end if;
  if c.state<>'running' then raise exception 'Reopen this contest for correction first'; end if;
  if target_stage is null or target_stage not in ('qualifying','elimination','final','tiebreak') then raise exception 'Unknown stage'; end if;
  if length(note)>500 or length(why)>500 then raise exception 'Keep the note and reason to 500 characters each'; end if;
  select coalesce(nullif(btrim(p.display_name),''),'Name unavailable') into member_name
    from public.tournament_memberships m join public.profiles p on p.id=m.user_id
    where m.tournament_id=c.tournament_id and m.user_id=target_player_id and m.status='active' for share of m,p;
  if not found then raise exception 'Select an active member of this tournament'; end if;
  if c.kind='long_drive' then
    if qualifying_strokes is not null or (drive_attempts is null and (target_stage='qualifying' or note is null)) then
      raise exception 'Enter drive attempts in yards (or misses); a later stage may instead have a result note';
    end if;
    if target_stage<>'tiebreak' and cardinality(drive_attempts)>3 then
      raise exception 'Record no more than three attempts per qualifying or knockout round';
    end if;
    if drive_attempts is not null and (cardinality(drive_attempts) not between 1 and 32 or array_ndims(drive_attempts)<>1 or array_lower(drive_attempts,1)<>1
      or exists(select from unnest(drive_attempts) d where d<=0 or d>9999.99 or d<>trunc(d,2))) then
      raise exception 'Enter 1–32 attempts: a miss or positive yards up to 9999.99 with at most two decimals';
    end if;
  elsif drive_attempts is not null or (target_stage='qualifying' and (qualifying_strokes is null or qualifying_strokes not between 7 and 999))
     or (target_stage<>'qualifying' and (qualifying_strokes is not null or note is null)) then
    raise exception 'Cradle requires a seven-hole total of 7–999 strokes, or a later-stage result note';
  end if;
  if target_stage<>'qualifying' and not exists(select from public.skills_entries e where e.event_id=c.id and e.player_id=target_player_id
      and e.stage='qualifying' and coalesce(e.qualifying_strokes,e.best_yards) is not null) then
    raise exception 'Record a valid qualifying result for this entrant first';
  end if;
  if c.kind='long_drive' and target_stage='qualifying' and public.skills_best_drive(drive_attempts) is null
      and exists(select from public.skills_entries e where e.event_id=c.id and e.player_id=target_player_id and e.stage<>'qualifying') then
    raise exception 'Withdraw later stage results first';
  end if;

  select e.* into prior from public.skills_entries e where e.event_id=c.id and e.player_id=target_player_id and e.stage=target_stage;
  if found and why is null then raise exception 'Enter a correction reason to replace a recorded result'; end if;
  insert into public.skills_entries(tournament_id,event_id,kind,player_id,display_name,stage,drive_attempts,qualifying_strokes,result_note)
    values(c.tournament_id,c.id,c.kind,target_player_id,member_name,target_stage,drive_attempts,qualifying_strokes,note)
    on conflict (event_id,player_id,stage) do update set display_name=excluded.display_name,drive_attempts=excluded.drive_attempts,
      qualifying_strokes=excluded.qualifying_strokes,result_note=excluded.result_note returning * into saved;
  return public.skills_record_change(c,case when prior.event_id is null then 'entry' else 'correct_entry' end,why,case when prior.event_id is not null then to_jsonb(prior) end,to_jsonb(saved));
end; $$;
revoke all on function public.save_skills_entry(uuid,uuid,integer,uuid,text,numeric[],integer,text,text) from public, anon, authenticated, service_role;
grant execute on function public.save_skills_entry(uuid,uuid,integer,uuid,text,numeric[],integer,text,text) to authenticated;

-- One MVCC snapshot for revision + entries + official decisions. No profile or
-- roster list is exposed. Members never receive the private correction history.
create or replace function public.get_skills_contests(target_tournament_id uuid)
returns jsonb language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare organizer boolean := public.is_tournament_admin(target_tournament_id);
begin
  if auth.uid() is null or not (organizer or public.has_tournament_access(target_tournament_id)) then raise exception 'Active tournament access required'; end if;
  return jsonb_build_object('tournament_id',target_tournament_id,'editable',organizer and exists(select from public.tournaments t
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
revoke all on function public.get_skills_contests(uuid) from public, anon, authenticated, service_role;
grant execute on function public.get_skills_contests(uuid) to authenticated;
create or replace function public.remove_skills_entry(target_tournament_id uuid,target_event_id uuid,expected_revision integer,
  target_player_id uuid,target_stage text,change_reason text)
returns integer language plpgsql security definer set search_path = pg_catalog, public as $$
declare c public.skills_contests; prior public.skills_entries; why text := public.skills_note(change_reason);
begin
  c := public.skills_lock_event(target_tournament_id,target_event_id);
  if c.revision is distinct from expected_revision then raise exception 'Contest revision changed. Refresh first.'; end if;
  if c.state<>'running' then raise exception 'Reopen this contest for correction first'; end if;
  if why is null or length(why)>500 then raise exception 'Enter a correction reason (up to 500 characters)'; end if;
  if target_stage='qualifying' and exists(select from public.skills_entries e where e.event_id=c.id and e.player_id=target_player_id and e.stage<>'qualifying') then
    raise exception 'Withdraw later stage results first'; end if;
  delete from public.skills_entries e where e.event_id=c.id and e.player_id=target_player_id and e.stage=target_stage returning e.* into prior;
  if not found then raise exception 'Recorded entry not found'; end if;
  return public.skills_record_change(c,'remove_entry',why,to_jsonb(prior),null);
end; $$;
revoke all on function public.remove_skills_entry(uuid,uuid,integer,uuid,text,text) from public, anon, authenticated, service_role;
grant execute on function public.remove_skills_entry(uuid,uuid,integer,uuid,text,text) to authenticated;

create or replace function public.skills_decision_snapshot(c public.skills_contests)
returns jsonb language sql stable set search_path = pg_catalog, public as $$
  select jsonb_build_object('state',c.state,'counts_for_cup',c.counts_for_cup,'decision_note',c.decision_note,
    'podium',coalesce((select jsonb_agg(to_jsonb(p) - 'half_points' || jsonb_build_object('points',p.half_points*0.5) order by p.place)
      from public.skills_places p where p.event_id=c.id and c.state='confirmed'),'[]'::jsonb))
$$;
revoke all on function public.skills_decision_snapshot(public.skills_contests) from public, anon, authenticated, service_role;

create or replace function public.confirm_skills_podium(target_tournament_id uuid,target_event_id uuid,expected_revision integer,
  podium_players uuid[],counts_for_cup boolean,place_points numeric[],decision_note text)
returns integer language plpgsql security definer set search_path = pg_catalog, public as $$
declare c public.skills_contests; saved public.skills_contests; why text := public.skills_note(decision_note); affected integer;
begin
  c := public.skills_lock_event(target_tournament_id,target_event_id);
  if counts_for_cup is null then raise exception 'Choose whether this podium counts for the Cup'; end if;
  if array_ndims(place_points) is distinct from 1 or array_lower(place_points,1)<>1 or cardinality(place_points)<>3
     or exists(select from unnest(place_points) n where n is null or n<0 or n>1000 or n*2<>trunc(n*2)) then
    raise exception 'Choose three explicit points values, 0–1000 in half-point steps'; end if;
  if not counts_for_cup and place_points<>array[0,0,0]::numeric[] then raise exception 'Non-counting podium requires three zero point values'; end if;
  if array_ndims(podium_players) is distinct from 1 or array_lower(podium_players,1)<>1 or cardinality(podium_players)<>3
    or (select count(distinct p) from unnest(podium_players) p)<>3 then raise exception 'Choose three distinct entrants, in place order'; end if;
  if why is null or length(why)>500 then raise exception 'Record the placing decision, including how any ties were settled (up to 500 characters)'; end if;

  -- A retransmission of exactly the decision just committed is a read, not a
  -- second transition. Every changed or older payload fails compare-and-swap.
  if c.state='confirmed' and expected_revision=c.revision-1 and c.counts_for_cup=counts_for_cup and c.decision_note=why
    and (select array_agg(p.player_id order by p.place)=podium_players and array_agg(p.half_points*0.5 order by p.place)=place_points
         from public.skills_places p where p.event_id=c.id) then return c.revision; end if;
  if c.revision is distinct from expected_revision then raise exception 'Contest revision changed. Refresh first.'; end if;
  if c.state<>'running' then raise exception 'Reopen this contest for correction first'; end if;

  -- Snapshot from the locked *current* memberships and profiles, not browser
  -- labels or the side/name at qualifying time. No outsider or miss-only podium.
  perform m.user_id from public.tournament_memberships m join public.profiles p on p.id=m.user_id
    where m.tournament_id=c.tournament_id and m.user_id=any(podium_players) and m.status='active' order by m.user_id for share of m,p;
  get diagnostics affected = row_count;
  if affected<>3 then raise exception 'Every place needs an active entrant in this tournament'; end if;
  if exists(select from public.profiles p where p.id=any(podium_players) and coalesce(length(public.skills_note(p.display_name)),0) not between 1 and 120) then
    raise exception 'Each placed entrant needs a display name of 1–120 characters before confirmation'; end if;

  insert into public.skills_places(tournament_id,event_id,place,player_id,display_name,side,half_points)
    select c.tournament_id,c.id,s.place_no,s.player_id,public.skills_note(p.display_name),m.team,(place_points[s.place_no]*2)::integer
    from unnest(podium_players) with ordinality as s(player_id,place_no)
    join public.skills_entries e on e.event_id=c.id and e.player_id=s.player_id and e.stage='qualifying' and coalesce(e.best_yards,e.qualifying_strokes) is not null
    join public.tournament_memberships m on m.tournament_id=c.tournament_id and m.user_id=s.player_id and m.status='active'
    join public.profiles p on p.id=m.user_id where not counts_for_cup or m.team in ('cardinal','silver')
    on conflict (event_id,place) do update set player_id=excluded.player_id,display_name=excluded.display_name,side=excluded.side,half_points=excluded.half_points;
  get diagnostics affected = row_count;
  if affected<>3 then raise exception 'Every place needs a valid qualifying result and active entrant; counting entrants need a Cup side'; end if;
  update public.skills_contests e set state='confirmed',counts_for_cup=confirm_skills_podium.counts_for_cup,decision_note=why where e.id=c.id returning e.* into saved;
  return public.skills_record_change(c,'confirm',why,public.skills_decision_snapshot(c),public.skills_decision_snapshot(saved));
end; $$;
revoke all on function public.confirm_skills_podium(uuid,uuid,integer,uuid[],boolean,numeric[],text) from public, anon, authenticated, service_role;
grant execute on function public.confirm_skills_podium(uuid,uuid,integer,uuid[],boolean,numeric[],text) to authenticated;

create or replace function public.end_skills_without_points(target_tournament_id uuid,target_event_id uuid,expected_revision integer,place_points numeric[],decision_note text)
returns integer language plpgsql security definer set search_path = pg_catalog, public as $$
declare c public.skills_contests; saved public.skills_contests; why text := public.skills_note(decision_note);
begin
  c := public.skills_lock_event(target_tournament_id,target_event_id);
  if place_points is distinct from array[0,0,0]::numeric[] then raise exception 'Explicitly confirm three zero values to end without a podium'; end if;
  if why is null or length(why)>500 then raise exception 'Enter a reason for ending without a podium (up to 500 characters)'; end if;
  if c.state='closed_no_points' and c.revision-1=expected_revision and c.decision_note=why then return c.revision; end if;
  if c.revision is distinct from expected_revision then raise exception 'Contest revision changed. Refresh first.'; end if;
  if c.state<>'running' then raise exception 'Reopen this contest for correction first'; end if;
  update public.skills_contests e set state='closed_no_points',counts_for_cup=false,decision_note=why where e.id=c.id returning e.* into saved;
  return public.skills_record_change(c,'end_no_points',why,public.skills_decision_snapshot(c),public.skills_decision_snapshot(saved));
end; $$;
revoke all on function public.end_skills_without_points(uuid,uuid,integer,numeric[],text) from public, anon, authenticated, service_role;
grant execute on function public.end_skills_without_points(uuid,uuid,integer,numeric[],text) to authenticated;

-- Keep slot IDs across review, but both the RLS policy and read contracts
-- withhold the withdrawn decision until a new explicit confirmation commits.
create or replace function public.reopen_skills_contest(target_tournament_id uuid,target_event_id uuid,expected_revision integer,change_reason text)
returns integer language plpgsql security definer set search_path = pg_catalog, public as $$
declare c public.skills_contests; saved public.skills_contests; why text := public.skills_note(change_reason);
begin
  c := public.skills_lock_event(target_tournament_id,target_event_id);
  if c.revision is distinct from expected_revision then raise exception 'Contest revision changed. Refresh first.'; end if;
  if c.state='running' then raise exception 'Contest is already running'; end if;
  if why is null or length(why)>500 then raise exception 'Enter a reason for reopening (up to 500 characters)'; end if;
  update public.skills_contests e set state='running',counts_for_cup=null,decision_note=null where e.id=c.id returning e.* into saved;
  return public.skills_record_change(c,'reopen',why,public.skills_decision_snapshot(c),public.skills_decision_snapshot(saved));
end; $$;
revoke all on function public.reopen_skills_contest(uuid,uuid,integer,text) from public, anon, authenticated, service_role;
grant execute on function public.reopen_skills_contest(uuid,uuid,integer,text) to authenticated;


commit;
