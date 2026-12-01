-- Only newly tee-bound 2027 individual-score cards use per-side entry.
begin;

-- Do not infer provenance for a historical round or score. The extra UUID is
-- attribution, not a second profile FK/ambiguous PostgREST relationship.
alter table public.rounds add column if not exists cup_handicap_index numeric(4,1);
alter table public.scores add column if not exists submitted_by uuid;
comment on column public.rounds.cup_handicap_index is 'Official index used when opening this bound Cup round. NULL on legacy rounds.';
comment on column public.scores.submitted_by is 'Actual Cup hole submitter. The native user_id remains the golfer who played the strokes.';

-- PostgreSQL checks restrictive INSERT policies *after* BEFORE ROW triggers.
-- A bound insert necessarily has server-stamped provenance; a direct API
-- insert may only have NULL. These checks also apply to a global admin using
-- the raw tables. No widened read policy, impersonation or session bypass flag.
drop policy if exists "direct rounds have no Cup snapshot" on public.rounds;
create policy "direct rounds have no Cup snapshot" on public.rounds as restrictive
  for insert to authenticated with check (cup_handicap_index is null);
drop policy if exists "direct scores have no Cup attribution" on public.scores;
create policy "direct scores have no Cup attribution" on public.scores as restrictive
  for insert to authenticated with check (submitted_by is null);

create or replace function public.cup_side_stamp_round()
returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  card public.matches%rowtype;
  player_index numeric;
  tee public.tees%rowtype;
begin
  -- Lock by ID, not by cup_tee_id IS NOT NULL: if binding races a legacy
  -- insert, whichever gets the parent lock first decides its correct path.
  select m.* into card from public.matches m where m.id=new.match_id for share;
  if card.cup_tee_id is null then return new; end if;
  -- BEFORE triggers also run on raw API attempts. Do not look up another
  -- golfer's index until their actual playing side and caller are established.
  if auth.uid() is null or not exists (
    select 1 from public.match_segment_players mine
    join public.match_segments s on s.id=mine.segment_id and s.match_id=card.id and s.entry_mode='individual_scores'
    join public.match_segment_players owner on owner.segment_id=s.id and owner.side=mine.side and owner.user_id=new.user_id
    join public.tournament_memberships tm on tm.user_id=mine.user_id and tm.tournament_id=card.tournament_id and tm.status='active'
    where mine.user_id=auth.uid()
  ) then raise exception using errcode='42501', message='Active assignment to this Cup playing side required.'; end if;
  if new.course_id is distinct from card.course_id or new.tee_id is distinct from card.cup_tee_id then
    raise exception 'Round does not match the official Cup course and tee.';
  end if;
  select t.* into strict tee from public.tees t where t.id=card.cup_tee_id and t.course_id=card.course_id
    and t.rating_category in ('M','U') and t.rating is not null and t.slope is not null for share;
  select p.handicap_index into player_index from public.profiles p
    join public.tournament_memberships tm on tm.user_id=p.id and tm.tournament_id=card.tournament_id and tm.status='active'
    where p.id=new.user_id and not p.handicap_needs_entry for share of p,tm;
  if player_index is null then raise exception 'A confirmed handicap index is required for each golfer.'; end if;
  new.cup_handicap_index := player_index;
  new.course_handicap := floor(player_index*tee.slope/113 + tee.rating-coalesce(tee.rating_par,tee.par) + 0.5)::integer;
  return new;
end;
$$;
revoke all on function public.cup_side_stamp_round() from public, anon, authenticated, service_role;
drop trigger if exists cup_side_stamp_round on public.rounds;
create trigger cup_side_stamp_round before insert on public.rounds for each row when (new.match_id is not null)
  execute function public.cup_side_stamp_round();

create or replace function public.cup_side_stamp_score()
returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare card record;
begin
  select m.id,m.tournament_id,m.course_id,m.cup_tee_id,r.course_id as round_course,r.tee_id,r.user_id,r.cup_handicap_index into card
    from public.rounds r join public.matches m on m.id=r.match_id where r.id=new.round_id for share of m;
  if not found or card.cup_tee_id is null then return new; end if;
  if auth.uid() is null or card.cup_handicap_index is null or card.course_id is distinct from card.round_course
     or card.cup_tee_id is distinct from card.tee_id or card.user_id is distinct from new.user_id or not exists (
    select 1 from public.match_segments s join public.match_segment_players p on p.segment_id=s.id and p.user_id=card.user_id
    where s.match_id=card.id and new.hole_number between s.start_hole and s.end_hole
      and s.entry_mode='individual_scores' and s.format in ('singles','fourball')
      and (public.is_tournament_admin(card.tournament_id) or exists (
        select 1 from public.match_segment_players mine join public.tournament_memberships tm on tm.user_id=mine.user_id
          and tm.tournament_id=card.tournament_id and tm.status='active'
        where mine.segment_id=s.id and mine.side=p.side and mine.user_id=auth.uid()))
  ) then raise exception using errcode='42501', message='Score does not match an assigned Cup round and hole.'; end if;
  -- This also attributes an audited organizer's insert of a genuinely missing
  -- live score. A correction UPDATE never changes the original submitter.
  new.submitted_by := auth.uid();
  return new;
end;
$$;
revoke all on function public.cup_side_stamp_score() from public, anon, authenticated, service_role;
drop trigger if exists cup_side_stamp_score on public.scores;
create trigger cup_side_stamp_score before insert on public.scores for each row execute function public.cup_side_stamp_score();

create or replace function public.get_cup_side_card(p_tournament_id uuid, p_match_id uuid)
returns jsonb language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  actor uuid := auth.uid();
  card jsonb;
begin
  -- A single read snapshot: never open a round, including on final/archived cards.
  select jsonb_build_object('actor_id',actor, 'tournament_id',m.tournament_id, 'match_id',m.id,
    'course_id',m.course_id, 'tee_id',t.id, 'match_status',m.status, 'segments',lineup.segments)
  into card from public.matches m
  join public.tees t on t.id=m.cup_tee_id and t.course_id=m.course_id
  join public.tournament_memberships member on member.tournament_id=m.tournament_id and member.user_id=actor and member.status='active'
  cross join lateral (
    select jsonb_agg(jsonb_build_object('id',s.id, 'start_hole',s.start_hole, 'end_hole',s.end_hole,
      'format',s.format, 'status',s.status, 'side',mine.side, 'differential',s.differential, 'holes_played',s.holes_played,
      'players',(select jsonb_agg(jsonb_build_object('user_id',p.user_id, 'name',coalesce(nullif(btrim(profile.display_name),''),'Player'),
                        'side',p.side) order by p.playing_order)
                 from public.match_segment_players p join public.profiles profile on profile.id=p.user_id where p.segment_id=s.id),
      'scores',coalesce((select jsonb_agg(jsonb_build_object('id',h.id, 'user_id',h.user_id, 'hole_number',h.hole_number,
                                      'gross_score',h.gross_score) order by h.hole_number,p.playing_order)
                        from public.match_segment_players p
                        join public.rounds r on r.match_id=m.id and r.user_id=p.user_id and r.tee_id=t.id and r.course_id=m.course_id
                        join public.scores h on h.round_id=r.id and h.user_id=p.user_id and h.hole_number between s.start_hole and s.end_hole
                        where p.segment_id=s.id and p.side=mine.side),'[]'::jsonb)) order by s.start_hole) as segments
    from public.match_segments s join public.match_segment_players mine on mine.segment_id=s.id and mine.user_id=actor
    where s.match_id=m.id and s.entry_mode='individual_scores' and s.format in ('singles','fourball')
  ) lineup
  where m.tournament_id=p_tournament_id and m.id=p_match_id and public.is_hereford_cup_2027(m.tournament_id) and lineup.segments is not null;
  if card is null then raise exception using errcode='42501', message='Active assignment to this Cup scorecard required.'; end if;
  return card;
end;
$$;
revoke all on function public.get_cup_side_card(uuid,uuid) from public, anon, authenticated, service_role;
grant execute on function public.get_cup_side_card(uuid,uuid) to authenticated;

create or replace function public.submit_cup_side_hole(
  p_tournament_id uuid, p_match_id uuid, p_segment_id uuid, p_tee_id uuid, p_hole integer, p_scores jsonb
) returns jsonb language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  actor uuid := auth.uid();
  m public.matches%rowtype;
  s public.match_segments%rowtype;
  r public.rounds%rowtype;
  h public.scores%rowtype;
  golfer record;
  own_side text;
  edition_status text;
  play_day date;
  roster uuid[];
  supplied uuid[];
  side_size integer;
  saved jsonb := '[]'::jsonb;
  completion jsonb;
begin
  -- Only take locks for an actual assignment; recheck it under the plan lock.
  if actor is null or not exists (
    select 1 from public.matches card join public.match_segments seg on seg.match_id=card.id
    join public.match_segment_players a on a.segment_id=seg.id and a.user_id=actor
    join public.tournament_memberships tm on tm.tournament_id=card.tournament_id and tm.user_id=actor and tm.status='active'
    where card.id=p_match_id and card.tournament_id=p_tournament_id and card.cup_tee_id is not null and seg.id=p_segment_id
      and public.is_hereford_cup_2027(card.tournament_id)
  ) then raise exception using errcode='42501', message='Active assignment to this Cup segment required.'; end if;

  -- Publication, corrections, membership changes and replans use the exclusive
  -- edition key. Independent matches may play concurrently; one match serializes
  -- both sides, duplicate posts and native completion on its own row lock.
  perform pg_advisory_xact_lock_shared(hashtextextended(p_tournament_id::text,0));
  select t.status,t.starts_on into edition_status,play_day from public.tournaments t
    where t.id=p_tournament_id and public.is_hereford_cup_2027(t.id) for share;
  if not found or edition_status not in ('setup','open','live') or exists (
    select 1 from public.legacy_editions e where e.source_tournament_id=p_tournament_id
  ) then raise exception 'Completed or archived Cup scorecards are read-only.'; end if;
  select card.* into m from public.matches card where card.id=p_match_id and card.tournament_id=p_tournament_id
    and card.cup_tee_id is not null for update;
  if not found then raise exception 'The Cup scorecard changed; reopen the match.'; end if;
  select seg.* into s from public.match_segments seg where seg.id=p_segment_id and seg.match_id=m.id
    and seg.entry_mode='individual_scores' and seg.format in ('singles','fourball') and seg.match_stroke_cap=1 for update;
  if not found then raise exception 'The selected segment is not a bound individual-score nine.'; end if;
  select a.side into own_side from public.match_segment_players a join public.tournament_memberships tm on tm.user_id=a.user_id
    and tm.tournament_id=m.tournament_id and tm.status='active' where a.segment_id=s.id and a.user_id=actor for share of a,tm;
  if not found then raise exception using errcode='42501', message='Active assignment to this Cup segment required.'; end if;
  if m.status not in ('scheduled','live') or s.status not in ('scheduled','live') then raise exception 'This Cup scorecard is final or cancelled.'; end if;
  if p_tee_id is distinct from m.cup_tee_id then raise exception 'The assigned tee changed; reopen the match.'; end if;
  if p_hole is null or p_hole not between s.start_hole and s.end_hole then raise exception 'Hole is outside this segment.'; end if;
  side_size := case when s.format='singles' then 1 else 2 end;
  if jsonb_typeof(p_scores) is distinct from 'array' or jsonb_array_length(p_scores) is distinct from side_size then
    raise exception 'Enter one gross score for each golfer on your side of this segment.';
  end if;
  if exists (select 1 from jsonb_array_elements(p_scores) a(v) where jsonb_typeof(v) is distinct from 'object'
    or v-array['user_id','gross_score']<>'{}'::jsonb or jsonb_typeof(v->'user_id') is distinct from 'string'
    or v->>'user_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    or jsonb_typeof(v->'gross_score') is distinct from 'number' or v->>'gross_score' !~ '^([1-9]|1[0-5])$') then
    raise exception 'Each entry needs a golfer and a whole gross score from 1 to 15 only.';
  end if;
  select array_agg(a.user_id order by a.playing_order) into roster from (
    select p.user_id,p.playing_order from public.match_segment_players p where p.segment_id=s.id and p.side=own_side
    order by p.user_id for share) a;
  select array_agg((v->>'user_id')::uuid) into supplied from jsonb_array_elements(p_scores) a(v);
  if cardinality(roster) is distinct from side_size or not supplied @> roster then
    raise exception 'Enter each assigned golfer on your side exactly once.';
  end if;

  play_day := coalesce((m.starts_at at time zone 'America/New_York')::date,play_day);
  -- Reuse the organizer's locked course/tee/18-hole validation, not a second
  -- implementation that might accept a stale or partially configured tee.
  perform public.check_cup_side_plan_tee(m.course_id,m.cup_tee_id,play_day);

  -- The native finalizer consumes both sides. Never finish a different side
  -- against an unverified pre-cutover round, nor try to repair/rebind that row.
  if exists (select 1 from public.rounds prior where prior.match_id=m.id and
    (prior.course_id is distinct from m.course_id or prior.tee_id is distinct from m.cup_tee_id
     or prior.cup_handicap_index is null or prior.course_handicap is null)) then
    raise exception 'An existing round lacks the official Cup tee or handicap snapshot. Organizer review required.';
  end if;

  for golfer in
    select tm.user_id as id,entry.gross_score
    from unnest(roster) with ordinality a(user_id,pos)
    join public.tournament_memberships tm on tm.tournament_id=m.tournament_id and tm.user_id=a.user_id and tm.status='active'
    join jsonb_to_recordset(p_scores) entry(user_id uuid,gross_score integer) on entry.user_id=a.user_id
    order by a.pos for share of tm
  loop
    select existing.* into r from public.rounds existing where existing.match_id=m.id and existing.user_id=golfer.id for update;
    if not found then
      insert into public.rounds(user_id,match_id,course_id,tee_id) values(golfer.id,m.id,m.course_id,m.cup_tee_id) returning * into r;
    end if;
    -- No upsert: one existing hole rejects the entire statement, including any
    -- earlier round or partner score. The native unique keys are the final fence.
    if exists (select 1 from public.scores old where old.round_id=r.id and old.hole_number=p_hole) then
      raise exception using errcode='23505', message='This side already has a submitted score for this hole; refresh the card.';
    end if;
    insert into public.scores(round_id,user_id,hole_number,gross_score)
      values(r.id,golfer.id,p_hole,golfer.gross_score) returning * into h;
    saved := saved || jsonb_build_object('id',h.id, 'user_id',h.user_id, 'hole_number',h.hole_number, 'gross_score',h.gross_score);
  end loop;
  if jsonb_array_length(saved)<>side_size then raise exception 'Every golfer on this side must be an active tournament member.'; end if;
  completion := public.complete_match_if_ready(m.id);
  return jsonb_build_object('actor_id',actor, 'tournament_id',m.tournament_id, 'match_id',m.id, 'segment_id',s.id,
    'tee_id',m.cup_tee_id, 'hole_number',p_hole, 'side',own_side, 'scores',saved, 'completion',completion);
end;
$$;
revoke all on function public.submit_cup_side_hole(uuid,uuid,uuid,uuid,integer,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.submit_cup_side_hole(uuid,uuid,uuid,uuid,integer,jsonb) to authenticated;

commit;
