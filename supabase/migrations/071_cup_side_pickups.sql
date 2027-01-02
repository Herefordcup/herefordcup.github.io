-- A mathematical win is an offer, not an automatic end to anyone's round.
-- Keep the group's explicit decision separate from gross scores and awards.
begin;

create table if not exists private.cup_side_pickups (
  segment_id uuid primary key,
  match_id uuid not null,
  through_hole integer not null check (through_hole between 5 and 8 or through_hole between 14 and 17),
  holes_played integer not null check (holes_played between 5 and 8),
  differential integer not null check (abs(differential) > 9 - holes_played and abs(differential) <= holes_played),
  confirmed_by uuid not null,
  confirmed_at timestamptz not null default clock_timestamp(),
  foreign key (segment_id,match_id) references public.match_segments(id,match_id) on delete cascade
);
revoke all on private.cup_side_pickups from public, anon, authenticated, service_role;

-- Members can distinguish an omitted round after a pickup from missing data.
-- Publish only the decision on the existing read-only nine, not its reporter.
alter table public.match_segments add column if not exists cup_pickup_confirmed boolean not null default false;

-- This read never opens a round or returns opponents' gross entries. Recompute
-- from the assigned sides and frozen handicaps, even for a confirmed pickup.
-- The native finalizer still computes the actual result under its own locks.
create or replace function private.cup_pickup_fields(s public.match_segments, confirmed_only boolean default false)
returns jsonb language plpgsql stable security invoker set search_path = pg_catalog, pg_temp as $$
declare
  picked private.cup_side_pickups%rowtype;
  side_size integer := case s.format when 'singles' then 1 when 'fourball' then 2 end;
  tee_key uuid;
  course_key uuid;
  baseline integer;
  proof jsonb;
begin
  select * into picked from private.cup_side_pickups where segment_id=s.id;
  if not found and (confirmed_only or s.status not in ('scheduled','live')) then return '{}'; end if;

  select m.cup_tee_id,m.course_id into tee_key,course_key
  from public.matches m join public.tournaments t on t.id=m.tournament_id
  join public.tees tee on tee.id=m.cup_tee_id and tee.course_id=m.course_id
  where m.id=s.match_id and public.is_hereford_cup_2027(t.id)
    and (picked.segment_id is not null or (m.status in ('scheduled','live') and t.status in ('setup','open','live')
      and not exists (select from public.legacy_editions e where e.source_tournament_id=t.id)
      and not exists (select from public.match_segment_players p where p.segment_id=s.id and not exists (
        select from public.tournament_memberships tm where tm.tournament_id=t.id and tm.user_id=p.user_id and tm.status='active'))))
    -- Like 054, never let the native finalizer consume an unverified round
    -- from the other nine just because the last input was on this one.
    and not exists (select from public.rounds r where r.match_id=m.id and
      (r.course_id is distinct from m.course_id or r.tee_id is distinct from m.cup_tee_id
       or r.cup_handicap_index is null or r.course_handicap is null))
    and s.entry_mode='individual_scores' and s.scoring_mode='net' and s.match_stroke_cap=1 and s.point_value=1
    and (s.start_hole,s.end_hole) in ((1,9),(10,18)) and side_size is not null
    and s.handicap_allowance=case when side_size=1 then 100 else 90 end
    and tee.rating is not null and tee.slope is not null and tee.rating_category in ('M','U')
    and exists (select from public.holes h where h.tee_id=tee.id having count(*)=18
      and count(distinct h.stroke_index)=18 and min(h.stroke_index)=1 and max(h.stroke_index)=18);

  -- One official round per participant, including both Best Ball partners.
  -- The baseline belongs to this nine, not the opponent before the turn.
  select min(floor(r.course_handicap * s.handicap_allowance / 100.0 + 0.5)::integer) into baseline
  from public.match_segment_players a left join public.rounds r on r.match_id=s.match_id and r.user_id=a.user_id
    and r.course_id=course_key and r.tee_id=tee_key and r.cup_handicap_index is not null
  where a.segment_id=s.id
  having count(*) filter (where a.side='cardinal')=side_size and count(*) filter (where a.side='silver')=side_size
    and count(r.course_handicap)=2*side_size;

  if baseline is not null then
    with strokes as (
      select h.hole_number,a.side,h.submitted_by,
        h.gross_score - public.relative_match_hole_strokes(r.course_handicap,s.handicap_allowance,baseline,
          g.stroke_index,s.match_stroke_cap) as net,
        jsonb_build_array(a.user_id,a.side,r.course_handicap,g.stroke_index,h.id,h.gross_score,extract(epoch from h.updated_at)) as evidence
      from public.match_segment_players a join public.rounds r on r.match_id=s.match_id and r.user_id=a.user_id
      join public.scores h on h.round_id=r.id and h.user_id=a.user_id and h.hole_number between s.start_hole and s.end_hole
      join public.holes g on g.tee_id=tee_key and g.hole_number=h.hole_number
      where a.segment_id=s.id
    ), holes as (
      select hole_number,count(submitted_by) as posted,
        min(net) filter (where side='cardinal') as blue,min(net) filter (where side='silver') as white,
        jsonb_agg(evidence order by evidence) as evidence
      from strokes group by hole_number
    ), prefix as (
      -- No gap, no half-entered side, and no scores anywhere in the tail.
      select max(hole_number) as last_hole,jsonb_agg(evidence order by hole_number) as evidence from holes
      having count(*)=max(hole_number)-s.start_hole+1 and max(hole_number)<s.end_hole and min(posted)=2*side_size
    ), leads as (
      select hole_number,sum(sign(white-blue)) over (order by hole_number)::integer as lead from holes
    )
    select jsonb_build_object('through_hole',last_hole,'holes_played',hole_number-s.start_hole+1,'differential',lead,
      'confirmed',picked.segment_id is not null,
      -- Bind confirmation to this reader and every stroke (including an
      -- opponent's correction), without sending the underlying rows.
      'revision',encode(extensions.digest(jsonb_build_array(auth.uid(),s.match_id,s.id,tee_key,prefix.evidence)::text,'sha256'),'hex'))
    into proof from leads cross join prefix where abs(lead)>s.end_hole-hole_number order by hole_number limit 1;
  end if;
  if picked.segment_id is not null and (proof is null or (proof->>'through_hole')::integer<>picked.through_hole
      or sign((proof->>'differential')::integer)<>sign(picked.differential)) then
    raise exception 'This change would invalidate a confirmed pickup. The saved holes must still prove the win.';
  end if;
  if proof is null then return '{}'; end if;
  return jsonb_build_object('pickup',proof);
end;
$$;
revoke all on function private.cup_pickup_fields(public.match_segments,boolean) from public, anon, authenticated, service_role;

-- On two-nine cards the match can still be open after this decision. Fence
-- stale submissions and the live correction path as well as finalized edits.
-- Use AFTER so a replacement is tested against its actual new net result.
create or replace function private.protect_cup_pickup()
returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare s public.match_segments%rowtype;
begin
  for s in
    select seg.* from private.cup_side_pickups picked
    join public.match_segments seg on seg.id=picked.segment_id
    join public.rounds r on r.match_id=picked.match_id
    where (r.id=new.round_id and new.hole_number between seg.start_hole and seg.end_hole)
       or (r.id=old.round_id and old.hole_number between seg.start_hole and seg.end_hole)
  loop
    if tg_op<>'UPDATE' or (new.id,new.round_id,new.user_id,new.hole_number,new.submitted_by)
        is distinct from (old.id,old.round_id,old.user_id,old.hole_number,old.submitted_by) then
      raise exception 'This nine is closed after a confirmed pickup. Only existing strokes can be corrected.';
    end if;
    perform private.cup_pickup_fields(s,true);
  end loop;
  return null;
end;
$$;
revoke all on function private.protect_cup_pickup() from public, anon, authenticated, service_role;
drop trigger if exists protect_cup_pickup on public.scores;
create trigger protect_cup_pickup after insert or update or delete on public.scores
  for each row execute function private.protect_cup_pickup();

-- The only mutation is a single, attributable decision for the exact nine.
-- Do not accept a hole count, winner, score, handicap or result from the phone.
create or replace function public.finish_cup_side_nine(
  p_tournament_id uuid, p_match_id uuid, p_segment_id uuid, p_tee_id uuid, p_revision text
) returns jsonb language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  actor uuid := auth.uid();
  m public.matches%rowtype;
  s public.match_segments%rowtype;
  play_day date;
  offer jsonb;
  completion jsonb;
begin
  if actor is null or not exists (
    select from public.matches card join public.match_segments seg on seg.match_id=card.id
    join public.match_segment_players a on a.segment_id=seg.id and a.user_id=actor
    join public.tournament_memberships tm on tm.tournament_id=card.tournament_id and tm.user_id=actor and tm.status='active'
    where card.id=p_match_id and card.tournament_id=p_tournament_id and card.cup_tee_id is not null and seg.id=p_segment_id
      and public.is_hereford_cup_2027(card.tournament_id)
  ) then raise exception using errcode='42501', message='Active assignment to this Cup segment required.'; end if;

  -- Same publication/roster fence and root-to-leaf order as 054 and 041.
  perform pg_advisory_xact_lock_shared(hashtextextended(p_tournament_id::text,0));
  select t.starts_on into play_day from public.tournaments t where t.id=p_tournament_id
    and public.is_hereford_cup_2027(t.id) and t.status in ('setup','open','live') for share;
  if not found or exists (select from public.legacy_editions e where e.source_tournament_id=p_tournament_id) then
    raise exception 'Completed or archived Cup scorecards are read-only.';
  end if;
  select * into m from public.matches where id=p_match_id and tournament_id=p_tournament_id for update;
  if not found or m.cup_tee_id is null or m.cup_tee_id is distinct from p_tee_id or m.status not in ('scheduled','live') then
    raise exception 'This matchup or tee changed, or the card is closed.';
  end if;
  perform from public.match_segments where match_id=m.id order by id for update;
  perform from public.match_segment_players a join public.match_segments seg on seg.id=a.segment_id
    where seg.match_id=m.id order by a.segment_id,a.user_id for update of a;
  select * into s from public.match_segments where match_id=m.id and id=p_segment_id and status in ('scheduled','live');
  if not found or not exists (
    select from public.match_segment_players a join public.tournament_memberships tm on tm.user_id=a.user_id
    where a.segment_id=s.id and tm.tournament_id=p_tournament_id and tm.status='active' and a.user_id=actor for share of tm
  ) then raise exception using errcode='42501', message='Active assignment to this Cup segment required.'; end if;
  perform public.check_cup_side_plan_tee(m.course_id,m.cup_tee_id,coalesce((m.starts_at at time zone 'America/New_York')::date,play_day));
  perform from public.rounds where match_id=m.id order by id for update;
  perform from public.scores h join public.rounds r on r.id=h.round_id
    where r.match_id=m.id order by h.round_id,h.hole_number for update of h;
  offer := private.cup_pickup_fields(s)->'pickup';
  if offer is null or (offer->>'confirmed')::boolean or offer->>'revision' is distinct from p_revision then
    raise exception 'No current pickup available. Refresh scores and check this nine.';
  end if;
  insert into private.cup_side_pickups(segment_id,match_id,through_hole,holes_played,differential,confirmed_by)
    values(s.id,m.id,(offer->>'through_hole')::integer,(offer->>'holes_played')::integer,(offer->>'differential')::integer,actor);
  update public.match_segments set cup_pickup_confirmed=true where id=s.id and match_id=m.id;
  completion := public.complete_match_if_ready(m.id);
  return jsonb_build_object('actor_id',actor,'tournament_id',m.tournament_id,'match_id',m.id,'segment_id',s.id,
    'tee_id',m.cup_tee_id,'revision',p_revision,'completion',completion);
end;
$$;
revoke all on function public.finish_cup_side_nine(uuid,uuid,uuid,uuid,text) from public, anon, authenticated, service_role;
grant execute on function public.finish_cup_side_nine(uuid,uuid,uuid,uuid,text) to authenticated;

-- Keep the installed routines and their privileges. Add the same optional
-- pickup to the side-only read and hole receipt. For readiness and commentary,
-- shorten only the required *scores* range for a confirmed pickup, never the
-- nine's length, tee-index checks, first-clinch calculation or statistics view.
do $migration$
declare
  routine regprocedure;
  definition text;
  anchor text;
  replacement text;
  all_holes constant text := 'cross join lateral generate_series(segment_record.start_hole, segment_record.end_hole) expected_hole(hole_number)';
  required_holes constant text := 'cross join lateral generate_series(segment_record.start_hole, '
    || $sql$coalesce((private.cup_pickup_fields(segment_record,true)#>>'{pickup,through_hole}')::integer,$sql$
    || 'segment_record.end_hole)) expected_hole(hole_number)';
  writer name;
begin
  select pg_get_userbyid(proowner) into strict writer from pg_proc
    where oid='public.submit_cup_side_hole(uuid,uuid,uuid,uuid,integer,jsonb)'::regprocedure;
  if current_user<>writer then
    execute format('alter table private.cup_side_pickups owner to %I',writer);
    execute format('alter function private.protect_cup_pickup() owner to %I',writer);
    execute format('alter function private.cup_pickup_fields(public.match_segments,boolean) owner to %I',writer);
    execute format('alter function public.finish_cup_side_nine(uuid,uuid,uuid,uuid,text) owner to %I',writer);
  end if;
  for routine,anchor,replacement in select * from (values
    ('public.individual_scorecard_gap(public.match_segments,uuid)'::regprocedure,all_holes,required_holes),
    ('public.create_commentary_draft(uuid,uuid,text,text,text,boolean)'::regprocedure,all_holes,required_holes),
    ('public.submit_cup_side_hole(uuid,uuid,uuid,uuid,integer,jsonb)'::regprocedure,
      $sql$'scores',saved, 'completion',completion);$sql$,
      $sql$'scores',saved, 'completion',completion) || private.cup_pickup_fields(s);$sql$),
    ('public.get_cup_side_card(uuid,uuid)'::regprocedure,
      $sql$'[]'::jsonb)) order by s.start_hole) as segments$sql$,
      $sql$'[]'::jsonb)) || private.cup_pickup_fields(s) order by s.start_hole) as segments$sql$)
  ) edits(fn,old_sql,new_sql) loop
    definition := pg_get_functiondef(routine);
    if length(definition)-length(replace(definition,anchor,''))=length(anchor) and strpos(definition,replacement)=0 then
      execute replace(definition,anchor,replacement);
    elsif strpos(definition,anchor)>0 or length(definition)-length(replace(definition,replacement,''))<>length(replacement) then
      raise exception 'Unexpected scoring routine: %',routine;
    end if;
  end loop;
end;
$migration$;

commit;
