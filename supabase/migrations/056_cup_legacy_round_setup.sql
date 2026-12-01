begin;

-- No backfill or conversion: an organizer supplies a tee for ONLY the missing
-- individual golfers on a started card, or on a saved mixed-entry card.
create or replace function public.finish_cup_legacy_round_setup(
  p_tournament_id uuid, p_match_id uuid, p_tee_id uuid, p_expected_setup jsonb
) returns jsonb language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  card public.matches%rowtype;
  tee public.tees%rowtype;
  nines uuid[];
  missing uuid[];
  indexes jsonb;
  receipt jsonb;
begin
  perform public.lock_editable_plan_tournament(p_tournament_id, true);
  if public.is_hereford_cup_2027(p_tournament_id) is not true then raise exception 'Choose the active 2027 Cup.'; end if;
  select m.* into card from public.matches m where m.id=p_match_id and m.tournament_id=p_tournament_id for update;
  if not found or card.cup_tee_id is not null or card.status not in ('scheduled','live') or card.format='scramble'
     or exists (select from public.texas_scramble_squads where match_id=p_match_id) then
    raise exception 'Choose an unfinished original individual scorecard in this edition.';
  end if;
  if card.course_id is null then raise exception 'This match has no saved course against which to verify its played tees.'; end if;
  select array_agg(s.id order by s.id) into nines from (select id from public.match_segments where match_id=card.id
    and status in ('scheduled','live') and entry_mode='individual_scores' and format in ('singles','fourball') order by id for update) s;
  if nines is null then raise exception 'No unfinished Singles or Best Ball segment needs individual entry.'; end if;
  perform from public.match_segment_players a where a.segment_id=any(nines) order by a.segment_id,a.user_id for share;
  perform from public.match_players p where p.match_id=card.id order by p.user_id for share;
  perform from public.rounds r where r.match_id=card.id order by r.id for share;
  if not found then
    -- A saved outcome leg cannot be converted to side scoring. Its individual
    -- companion still needs a tee, even if nobody has opened a round yet.
    if not exists (select from public.match_segments s where s.match_id=card.id and s.entry_mode='hole_outcomes') then
      raise exception 'No individual round has been opened on this match. Use the match planner.';
    end if;
  elsif exists (select from public.rounds r where r.match_id=card.id and not exists (
    select from public.match_players p where p.match_id=card.id and p.user_id=r.user_id)) or not exists (
    select from public.rounds r join public.match_segment_players a on a.user_id=r.user_id
    join public.match_segments s on s.id=a.segment_id and s.match_id=r.match_id
    where r.match_id=card.id and s.entry_mode='individual_scores' and s.format in ('singles','fourball')) then
    raise exception 'A saved round does not belong to the current individual lineup. Review the original assignments.';
  end if;
  -- The edition lock serializes roster edits; the match lock serializes direct round
  -- opens (054), plan changes, corrections and completion. Do not repair a stale lineup.
  if exists (select from public.match_segment_players a where a.segment_id=any(nines) and not exists (
    select from public.match_players p join public.tournament_memberships tm on tm.user_id=p.user_id and tm.tournament_id=p_tournament_id
    where p.match_id=card.id and p.user_id=a.user_id and p.team=a.team and tm.status='active' and tm.team=a.team)) or exists (
    select from public.match_segments s left join public.match_segment_players a on a.segment_id=s.id where s.id=any(nines)
    group by s.id having count(*) filter(where a.side='cardinal')<>case s.format when 'singles' then 1 else 2 end
                      or count(*) filter(where a.side='silver')<>case s.format when 'singles' then 1 else 2 end) then
    raise exception 'The saved lineup no longer matches the active tournament roster. No rounds were opened.';
  end if;
  select array_agg(distinct a.user_id order by a.user_id) into missing from public.match_segment_players a where a.segment_id=any(nines)
    and not exists (select from public.rounds r where r.match_id=card.id and r.user_id=a.user_id);
  if missing is null then raise exception 'No missing individual rounds. Reopen the match to see its current setup.'; end if;
  perform from public.profiles p where p.id=any(missing) order by p.id for share;
  if exists (select from public.profiles p where p.id=any(missing) and (p.handicap_needs_entry or p.handicap_index is null)) then
    raise exception 'Confirm a handicap index for each missing golfer in Players & teams first.';
  end if;
  select jsonb_object_agg(p.id,p.handicap_index) into indexes from public.profiles p where p.id=any(missing);
  if p_expected_setup->'segments' is distinct from to_jsonb(nines) or p_expected_setup->'indexes' is distinct from indexes then
    raise exception 'The segments, missing golfers or their indexes changed. Reload before confirming.';
  end if;

  perform public.check_cup_side_plan_tee(card.course_id,p_tee_id,coalesce((card.starts_at at time zone 'America/New_York')::date,
    (select t.starts_on from public.tournaments t where t.id=p_tournament_id)));
  select t.* into strict tee from public.tees t where t.id=p_tee_id; -- locked by check_cup_side_plan_tee
  if p_expected_setup->'tee' is distinct from jsonb_build_object('id',tee.id,'name',tee.name,'category',tee.rating_category,
       'rating',tee.rating,'slope',tee.slope,'par',coalesce(tee.rating_par,tee.par)) then
    raise exception 'The selected tee or its rating changed. Reload before confirming.';
  end if;
  perform from public.tees t join public.rounds r on r.tee_id=t.id where r.match_id=card.id order by t.id for share of t;
  if exists (select from public.rounds r join public.tees t on t.id=r.tee_id where r.match_id=card.id
    and (r.course_id<>card.course_id or t.course_id<>card.course_id)) then
    raise exception 'A saved round or its tee belongs to a different course. No existing binding can be changed.';
  end if;
  perform from public.holes h join public.rounds r on r.tee_id=h.tee_id where r.match_id=card.id order by h.tee_id,h.hole_number for share of h;
  -- Compare the effective tees within each actual lineup, only on that segment's
  -- holes. Gross match play needs the hole but does not compare stroke indexes.
  if exists (select from public.match_segments s join public.match_segment_players a on a.segment_id=s.id
    cross join lateral generate_series(s.start_hole,s.end_hole) n(hole)
    left join public.rounds r on r.match_id=card.id and r.user_id=a.user_id
    left join public.holes h on h.tee_id=coalesce(r.tee_id,p_tee_id) and h.hole_number=n.hole
    where s.id=any(nines) group by s.id,n.hole having count(h.id)<>count(*) or
      (s.scoring_mode='net' and (count(h.stroke_index)<>count(*) or min(h.stroke_index)<1 or max(h.stroke_index)>18 or count(distinct h.stroke_index)<>1))) then
    raise exception 'The played and selected tees need matching holes and compatible stroke indexes for net play. No rounds were opened.';
  end if;

  with added as (
    insert into public.rounds(user_id,match_id,course_id,tee_id,course_handicap)
      select p.id,card.id,card.course_id,tee.id,floor(p.handicap_index*tee.slope/113+tee.rating-coalesce(tee.rating_par,tee.par)+0.5)::integer
      from public.profiles p where p.id=any(missing) order by p.id
      returning id,user_id,match_id,course_id,tee_id,course_handicap
  ) select jsonb_agg(to_jsonb(a) order by a.user_id) into receipt from added a;
  return receipt;
end;
$$;
-- Use the same definer as the native plan writer, which owns its private tee/edition guards.
do $$ declare planner_owner name;
begin
  select pg_get_userbyid(proowner) into strict planner_owner from pg_proc where oid='public.save_cup_side_match_plan(jsonb,jsonb,uuid)'::regprocedure;
  if current_user<>planner_owner then execute format('alter function public.finish_cup_legacy_round_setup(uuid,uuid,uuid,jsonb) owner to %I',planner_owner); end if;
end; $$;
revoke all on function public.finish_cup_legacy_round_setup(uuid,uuid,uuid,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.finish_cup_legacy_round_setup(uuid,uuid,uuid,jsonb) to authenticated;
commit;
