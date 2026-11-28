begin;

-- A card belongs to two pairs, not four individual rounds or a Texas squad.
create table if not exists public.pair_scramble_matches (
  id uuid primary key,
  tournament_id uuid not null references public.tournaments(id),
  match_no integer not null check (match_no > 0),
  name text not null check (char_length(btrim(name)) between 1 and 100),
  course_id uuid not null references public.courses(id), tee_id uuid not null references public.tees(id),
  course_name text not null, tee_name text not null,
  rating numeric(4,1) not null, slope integer not null, rating_par integer not null,
  rating_category text not null check (rating_category in ('M','U')),
  stroke_indexes integer[] not null check (cardinality(stroke_indexes)=18),
  hole_pars integer[] not null check (cardinality(hole_pars)=18),
  roster jsonb not null check (jsonb_array_length(roster)=4),
  blue_handicap integer not null, white_handicap integer not null,
  tie_rule text not null check (tie_rule in ('split','no_award')),
  plan_version integer not null default 1 check (plan_version > 0),
  confirmed_by uuid not null, confirmed_at timestamptz not null default clock_timestamp(), started_at timestamptz,
  unique (tournament_id,match_no)
);
create table if not exists public.pair_scramble_nines (
  id uuid primary key default gen_random_uuid(), match_id uuid not null references public.pair_scramble_matches(id),
  nine integer not null check (nine in (1,2)), played integer not null default 0 check (played between 0 and 9),
  lead integer not null default 0 check (abs(lead)<=played), -- positive: Blue
  settled boolean generated always as (played=9 or abs(lead)>9-played) stored,
  unique (match_id,nine)
);
alter table public.pair_scramble_matches enable row level security;
alter table public.pair_scramble_nines enable row level security;
drop policy if exists pair_match_read on public.pair_scramble_matches;
create policy pair_match_read on public.pair_scramble_matches for select to authenticated
  using (public.has_tournament_access(tournament_id) or public.is_admin());
drop policy if exists pair_nine_read on public.pair_scramble_nines;
create policy pair_nine_read on public.pair_scramble_nines for select to authenticated
  using (exists (select 1 from public.pair_scramble_matches m where m.id=match_id));

create or replace view public.pair_scramble_nine_results with (security_invoker=true) as
select n.*, m.tournament_id,
  case when n.played=0 then 'Not started'
       when n.settled and n.lead=0 then case m.tie_rule when 'split' then 'Nine halved - half a point each' else 'Nine halved - no points awarded' end
       when n.settled then concat(case when n.lead>0 then 'Blue' else 'White' end,' wins ',abs(n.lead),
         case when n.played=9 then ' up' else concat(' & ',9-n.played) end)
       when n.lead=0 then concat('All square through ',n.played)
       else concat(case when n.lead>0 then 'Blue' else 'White' end,' ',abs(n.lead),' up through ',n.played) end as result_label,
  case when not n.settled then null when n.lead>0 then 1 when n.lead=0 and m.tie_rule='split' then 0.5 else 0 end as blue_points,
  case when not n.settled then null when n.lead<0 then 1 when n.lead=0 and m.tie_rule='split' then 0.5 else 0 end as white_points
from public.pair_scramble_nines n join public.pair_scramble_matches m on m.id=n.match_id;

create or replace view public.pair_scramble_cup_events with (security_invoker=true) as
select m.tournament_id, m.id as event_id, (count(n.id)=2 and coalesce(bool_and(n.settled),false)) as finished
from public.pair_scramble_matches m left join public.pair_scramble_nines n on n.match_id=m.id group by m.id;
create or replace view public.pair_scramble_cup_rows with (security_invoker=true) as
select m.tournament_id, n.id as source_id, (m.match_no-1)*2+n.nine as display_order,
  concat(m.name,' - 2v2 Scramble - ',case n.nine when 1 then 'Front 9' else 'Back 9' end) as event_name,
  concat(lineup.names[1],' & ',lineup.names[2],' vs ',lineup.names[3],' & ',lineup.names[4],': ',n.result_label) as result_label,
  n.blue_points,n.white_points
from public.pair_scramble_nine_results n join public.pair_scramble_matches m on m.id=n.match_id
cross join lateral (select array_agg(p->>'name' order by slot) as names
  from jsonb_array_elements(m.roster) with ordinality r(p,slot)) lineup
where n.settled;

revoke all on public.pair_scramble_matches, public.pair_scramble_nines, public.pair_scramble_nine_results,
  public.pair_scramble_cup_events, public.pair_scramble_cup_rows from public, anon, authenticated, service_role;
grant select on public.pair_scramble_matches, public.pair_scramble_nines, public.pair_scramble_nine_results,
  public.pair_scramble_cup_events, public.pair_scramble_cup_rows to authenticated;

-- Same tournament key and publication fence as 042 / complete_tournament_archive.
create or replace function public.pair_scramble_lock_tournament(p_tournament_id uuid)
returns void language plpgsql set search_path=pg_catalog,public as $$
begin
  if auth.uid() is null or p_tournament_id is null then raise exception 'Sign in and select a tournament'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_tournament_id::text,0));
  perform 1 from public.tournaments t where t.id=p_tournament_id and t.status in ('setup','open','live') for share;
  if not found or exists (select 1 from public.legacy_editions e where e.source_tournament_id=p_tournament_id)
    then raise exception 'Tournament missing, complete or archived; card is read-only'; end if;
end;
$$;
revoke all on function public.pair_scramble_lock_tournament(uuid) from public, anon, authenticated, service_role;

create or replace function public.save_pair_scramble_match(p_tournament_id uuid, p_match_id uuid, p_expected_version integer,
  p_name text, p_course_id uuid, p_tee_id uuid, p_blue uuid[], p_white uuid[], p_tie_rule text, p_tee_confirmed boolean)
returns uuid language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  old_plan public.pair_scramble_matches%rowtype;
  tee public.tees%rowtype;
  venue text; indexes integer[]; pars integer[]; players jsonb; blue_ph integer; white_ph integer;
begin
  perform public.pair_scramble_lock_tournament(p_tournament_id);
  if public.is_tournament_admin(p_tournament_id) is not true then raise exception 'Organizer access required'; end if;
  if p_match_id is null or p_expected_version is null then raise exception 'Missing match identity/version'; end if;
  select * into old_plan from public.pair_scramble_matches where id=p_match_id and tournament_id=p_tournament_id for update;
  if old_plan.started_at is not null then raise exception 'Play started; settings and roster are frozen'; end if;
  if coalesce(old_plan.plan_version,0)<>p_expected_version then raise exception 'Plan changed; refresh the card'; end if;
  if coalesce(char_length(btrim(p_name)),0) not between 1 and 100 then raise exception 'Enter a match name (1-100 characters)'; end if;
  if p_tee_confirmed is not true then raise exception 'Confirm the shared tee'; end if;
  if p_tie_rule is null or p_tie_rule not in ('split','no_award') then raise exception 'Choose how tied nines award points'; end if;
  if cardinality(p_blue) is distinct from 2 or cardinality(p_white) is distinct from 2 then raise exception 'Choose two Blue and two White players'; end if;
  if (select count(distinct id) from unnest(p_blue||p_white) ids(id))<>4 then raise exception 'Choose four distinct roster members'; end if;

  select c.name into venue from public.courses c where c.id=p_course_id and c.active for share;
  select * into tee from public.tees t where t.course_id=p_course_id and t.id=p_tee_id and t.rating_category in ('M','U') for share;
  if venue is null or tee.rating is null or tee.slope is null then raise exception 'Select a rated men''s or unisex tee on an active course'; end if;
  select array_agg(h.stroke_index order by h.hole_number), array_agg(h.par order by h.hole_number) into indexes,pars
  from (select h.* from public.holes h where h.tee_id=p_tee_id order by h.hole_number for share) h
  having count(*)=18 and count(distinct h.hole_number)=18 and count(distinct h.stroke_index)=18
    and min(h.hole_number)=1 and max(h.hole_number)=18 and min(h.stroke_index)=1 and max(h.stroke_index)=18;
  if indexes is null then raise exception 'Tee needs holes 1-18 with 18 distinct stroke indexes (1-18)'; end if;

  -- Lock live membership/profile rows before snapshotting. Weight exact CH numerators
  -- before dividing by 113 so recurring decimals cannot introduce mid-calculation rounding.
  with roster as (
    select u.pos,p.id, coalesce(nullif(btrim(p.display_name),''),'Player') as name, tm.team as side, p.handicap_index,
      p.handicap_index*tee.slope + (tee.rating-coalesce(tee.rating_par,tee.par))*113 as ch_num
    from unnest(p_blue||p_white) with ordinality u(id,pos)
    join public.profiles p on p.id=u.id join public.tournament_memberships tm on tm.user_id=p.id
    where tm.tournament_id=p_tournament_id and tm.status='active' and tm.team=case when u.pos<=2 then 'cardinal' else 'silver' end
    order by p.id for share of tm,p
  ) select jsonb_agg(jsonb_build_object('user_id',id,'name',name,'side',side,'handicap_index',handicap_index,'course_handicap',ch_num/113) order by pos),
    floor((0.35*min(ch_num) filter (where pos<=2)+0.15*max(ch_num) filter (where pos<=2))/113+0.5),
    floor((0.35*min(ch_num) filter (where pos>2)+0.15*max(ch_num) filter (where pos>2))/113+0.5)
    into players,blue_ph,white_ph from roster;
  if jsonb_array_length(players) is distinct from 4 then raise exception 'Each active roster member must belong to the selected side'; end if;

  if old_plan.id is null then
    insert into public.pair_scramble_matches(id,tournament_id,match_no,name,course_id,tee_id,course_name,tee_name,rating,slope,rating_par,
      rating_category,stroke_indexes,hole_pars,roster,blue_handicap,white_handicap,tie_rule,confirmed_by)
    select p_match_id,p_tournament_id,coalesce(max(m.match_no),0)+1,btrim(p_name),p_course_id,p_tee_id,venue,tee.name,tee.rating,tee.slope,
      coalesce(tee.rating_par,tee.par),tee.rating_category,indexes,pars,players,blue_ph,white_ph,p_tie_rule,auth.uid()
    from public.pair_scramble_matches m where m.tournament_id=p_tournament_id;
    insert into public.pair_scramble_nines(match_id,nine) values (p_match_id,1),(p_match_id,2);
  else
    update public.pair_scramble_matches set name=btrim(p_name),course_id=p_course_id,tee_id=p_tee_id,course_name=venue,tee_name=tee.name,
      rating=tee.rating,slope=tee.slope,rating_par=coalesce(tee.rating_par,tee.par),rating_category=tee.rating_category,
      stroke_indexes=indexes,hole_pars=pars,roster=players,blue_handicap=blue_ph,white_handicap=white_ph,tie_rule=p_tie_rule,
      confirmed_by=auth.uid(),confirmed_at=clock_timestamp(),plan_version=plan_version+1 where id=old_plan.id;
  end if;
  return p_match_id;
end;
$$;
revoke all on function public.save_pair_scramble_match(uuid,uuid,integer,text,uuid,uuid,uuid[],uuid[],text,boolean) from public, anon, authenticated, service_role;
grant execute on function public.save_pair_scramble_match(uuid,uuid,integer,text,uuid,uuid,uuid[],uuid[],text,boolean) to authenticated;

create table if not exists public.pair_scramble_scores (
  id uuid primary key default gen_random_uuid(), match_id uuid not null references public.pair_scramble_matches(id),
  side text not null check (side in ('cardinal','silver')), hole integer not null check (hole between 1 and 18),
  gross integer not null check (gross between 1 and 15), revision integer not null default 1 check (revision>0),
  submitted_by uuid not null, submitted_at timestamptz not null default clock_timestamp(),
  unique (match_id,hole,side), unique (id,match_id,hole,side)
);
alter table public.pair_scramble_scores enable row level security;
drop policy if exists pair_score_read on public.pair_scramble_scores;
create policy pair_score_read on public.pair_scramble_scores for select to authenticated
  using (exists (select 1 from public.pair_scramble_matches m where m.id=match_id));

-- The score sheet, print sheet and settlement all consume this same hole calculation.
create or replace view public.pair_scramble_holes with (security_invoker=true) as
select h.*, case when blue_net is null or white_net is null then null
                 when blue_net<white_net then 'cardinal' when white_net<blue_net then 'silver' else 'halved' end as winner
from (select m.id as match_id,s.hole,m.stroke_indexes[s.hole] as stroke_index,m.hole_pars[s.hole] as par,
    a.blue_strokes,a.white_strokes,to_jsonb(b) as blue_score,to_jsonb(w) as white_score,
    b.gross-a.blue_strokes as blue_net,w.gross-a.white_strokes as white_net
  from public.pair_scramble_matches m cross join generate_series(1,18) s(hole)
  cross join lateral (select (m.stroke_indexes[s.hole]<=m.blue_handicap-m.white_handicap)::integer as blue_strokes,
    (m.stroke_indexes[s.hole]<=m.white_handicap-m.blue_handicap)::integer as white_strokes) a
  left join public.pair_scramble_scores b on b.match_id=m.id and b.side='cardinal' and b.hole=s.hole
  left join public.pair_scramble_scores w on w.match_id=m.id and w.side='silver' and w.hole=s.hole) h;
revoke all on public.pair_scramble_scores, public.pair_scramble_holes from public, anon, authenticated, service_role;
grant select on public.pair_scramble_scores, public.pair_scramble_holes to authenticated;

create or replace function public.get_pair_scramble_cards(p_tournament_id uuid)
returns jsonb language sql stable security invoker set search_path=pg_catalog,public as $$
  select coalesce(jsonb_agg(to_jsonb(m) || jsonb_build_object(
    'read_only',t.status not in ('setup','open','live') or exists (select 1 from public.legacy_editions e where e.source_tournament_id=t.id),
    'my_side',(select r.side from jsonb_to_recordset(m.roster) r(user_id uuid,side text)
      join public.tournament_memberships tm on tm.user_id=r.user_id and tm.tournament_id=t.id and tm.team=r.side
      where r.user_id=auth.uid() and tm.status='active'),
    'nines',(select jsonb_agg(to_jsonb(n) order by n.nine) from public.pair_scramble_nine_results n where n.match_id=m.id),
    'holes',(select jsonb_agg(to_jsonb(h) order by h.hole) from public.pair_scramble_holes h where h.match_id=m.id)
    ) order by m.match_no),'[]'::jsonb)
  from public.pair_scramble_matches m join public.tournaments t on t.id=m.tournament_id where m.tournament_id=p_tournament_id;
$$;
revoke all on function public.get_pair_scramble_cards(uuid) from public, anon, authenticated, service_role;
grant execute on function public.get_pair_scramble_cards(uuid) to authenticated;

-- Root match and nine are locked by the mutation caller. Replaying only the
-- contiguous, actually played holes can reopen a nine or move its clinching hole.
create or replace function public.pair_scramble_recompute(p_match_id uuid, p_nine integer)
returns void language plpgsql set search_path=pg_catalog,public as $$
declare w text; holes_played integer:=0; diff integer:=0;
begin
  for w in select h.winner from public.pair_scramble_holes h where h.match_id=p_match_id
    and h.hole between (p_nine-1)*9+1 and p_nine*9 order by h.hole
  loop
    exit when w is null;
    holes_played:=holes_played+1;
    diff:=diff+case w when 'cardinal' then 1 when 'silver' then -1 else 0 end;
    exit when abs(diff)>9-holes_played;
  end loop;
  update public.pair_scramble_nines set played=holes_played,lead=diff where match_id=p_match_id and nine=p_nine
    and (played,lead) is distinct from (holes_played,diff);
end;
$$;
revoke all on function public.pair_scramble_recompute(uuid,integer) from public, anon, authenticated, service_role;

create or replace function public.submit_pair_scramble_gross(p_tournament_id uuid, p_match_id uuid, p_plan_version integer,
  p_side text, p_hole integer, p_gross integer)
returns public.pair_scramble_scores language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  m public.pair_scramble_matches%rowtype; n public.pair_scramble_nines%rowtype; saved public.pair_scramble_scores%rowtype;
  live_roster integer;
begin
  perform public.pair_scramble_lock_tournament(p_tournament_id);
  select * into strict m from public.pair_scramble_matches where id=p_match_id and tournament_id=p_tournament_id for update;
  if m.plan_version is distinct from p_plan_version then raise exception 'Plan changed; refresh the card'; end if;
  perform 1 from public.tournament_memberships tm
    join jsonb_to_recordset(m.roster) r(user_id uuid,side text) on r.user_id=tm.user_id and r.side=tm.team
    where tm.tournament_id=m.tournament_id and tm.user_id=auth.uid() and tm.status='active' and r.side=p_side for share of tm;
  if not found then raise exception 'Only an active assigned partner can post for that side'; end if;
  if p_hole is null or p_hole not between 1 and 18 then raise exception 'Choose hole 1-18'; end if;
  if p_gross is null or p_gross not between 1 and 15 then raise exception 'Team gross must be 1-15'; end if;
  if m.started_at is null then
    select count(*) into live_roster from (select tm.user_id from public.tournament_memberships tm
      join jsonb_to_recordset(m.roster) r(user_id uuid,side text) on r.user_id=tm.user_id and r.side=tm.team
      where tm.tournament_id=m.tournament_id and tm.status='active' order by tm.user_id for share of tm) live;
    if live_roster<>4 then raise exception 'Active roster changed; organizer must update the plan before play'; end if;
  end if;
  select * into strict n from public.pair_scramble_nines where match_id=m.id and nine=case when p_hole<=9 then 1 else 2 end for update;
  if n.settled then raise exception 'This nine is settled'; end if;
  if exists(select 1 from public.pair_scramble_scores s where s.match_id=m.id and s.hole=p_hole and s.side=p_side)
    then raise exception 'A partner already submitted this hole; refresh the card'; end if;
  if p_hole<>(n.nine-1)*9+n.played+1 then raise exception 'Play the next hole in this nine in order'; end if;
  insert into public.pair_scramble_scores(match_id,side,hole,gross,submitted_by) values (m.id,p_side,p_hole,p_gross,auth.uid()) returning * into saved;
  if m.started_at is null then update public.pair_scramble_matches set started_at=saved.submitted_at where id=m.id; end if;
  perform public.pair_scramble_recompute(m.id,n.nine);
  return saved;
end;
$$;
revoke all on function public.submit_pair_scramble_gross(uuid,uuid,integer,text,integer,integer) from public, anon, authenticated, service_role;
grant execute on function public.submit_pair_scramble_gross(uuid,uuid,integer,text,integer,integer) to authenticated;

create table if not exists public.pair_scramble_audit (
  event_sequence bigint generated always as identity primary key,
  match_id uuid not null, score_id uuid not null, hole integer not null, side text not null,
  old_gross integer not null, new_gross integer not null, revision integer not null,
  changed_by uuid not null, changed_by_name text not null, changed_at timestamptz not null default clock_timestamp(),
  reason text not null check (char_length(btrim(reason)) between 1 and 500), before_nine jsonb not null, after_nine jsonb not null,
  foreign key (score_id,match_id,hole,side) references public.pair_scramble_scores(id,match_id,hole,side), unique (score_id,revision)
);
create index if not exists pair_scramble_audit_history on public.pair_scramble_audit(match_id,event_sequence desc);
alter table public.pair_scramble_audit enable row level security;
drop policy if exists pair_audit_read on public.pair_scramble_audit;
create policy pair_audit_read on public.pair_scramble_audit for select to authenticated using
  (exists (select 1 from public.pair_scramble_matches m where m.id=match_id and public.is_tournament_admin(m.tournament_id)));
revoke all on public.pair_scramble_audit from public, anon, authenticated, service_role;
revoke all on sequence public.pair_scramble_audit_event_sequence_seq from public, anon, authenticated, service_role;
grant select on public.pair_scramble_audit to authenticated;

create or replace function public.correct_pair_scramble_gross(p_tournament_id uuid, p_match_id uuid, p_side text, p_hole integer,
  p_score_id uuid, p_expected_revision integer, p_gross integer, p_reason text)
returns public.pair_scramble_scores language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  target_nine public.pair_scramble_nines%rowtype; old_score public.pair_scramble_scores%rowtype; saved public.pair_scramble_scores%rowtype;
  before_state jsonb;
begin
  perform public.pair_scramble_lock_tournament(p_tournament_id);
  if public.is_tournament_admin(p_tournament_id) is not true then raise exception 'Organizer access required'; end if;
  perform 1 from public.pair_scramble_matches where id=p_match_id and tournament_id=p_tournament_id for update;
  if not found then raise exception 'Match not found in this tournament'; end if;
  if coalesce(char_length(btrim(p_reason)),0) not between 1 and 500 then raise exception 'Give a correction reason (1-500 characters)'; end if;
  if p_gross is null or p_gross not between 1 and 15 then raise exception 'Team gross must be 1-15'; end if;
  select * into strict target_nine from public.pair_scramble_nines where match_id=p_match_id and nine=case when p_hole<=9 then 1 else 2 end for update;
  select * into old_score from public.pair_scramble_scores where id=p_score_id and match_id=p_match_id and side=p_side and hole=p_hole for update;
  if old_score.id is null or old_score.revision is distinct from p_expected_revision then raise exception 'Submitted row changed or does not exist; refresh the card'; end if;
  if old_score.gross=p_gross then raise exception 'Gross score unchanged'; end if;
  select to_jsonb(n) into strict before_state from public.pair_scramble_nine_results n where n.id=target_nine.id;
  update public.pair_scramble_scores set gross=p_gross,revision=revision+1 where id=old_score.id returning * into saved;
  perform public.pair_scramble_recompute(p_match_id,target_nine.nine);
  insert into public.pair_scramble_audit(match_id,score_id,hole,side,old_gross,new_gross,revision,changed_by,changed_by_name,reason,before_nine,after_nine)
    select p_match_id,saved.id,saved.hole,saved.side,old_score.gross,saved.gross,saved.revision,auth.uid(),
      coalesce(nullif(btrim(p.display_name),''),'Organizer'),btrim(p_reason),before_state,to_jsonb(n)
    from public.pair_scramble_nine_results n join public.profiles p on p.id=auth.uid() where n.id=target_nine.id;
  if not found then raise exception 'Could not record correction history'; end if;
  return saved;
end;
$$;
revoke all on function public.correct_pair_scramble_gross(uuid,uuid,text,integer,uuid,integer,integer,text) from public, anon, authenticated, service_role;
grant execute on function public.correct_pair_scramble_gross(uuid,uuid,text,integer,uuid,integer,integer,text) to authenticated;

commit;
