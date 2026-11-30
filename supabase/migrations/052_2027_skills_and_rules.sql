begin;

-- 045 writes all three slots in the same transaction before switching the
-- contest from running to confirmed. Check that transition, not old receipts:
-- exact retries remain reads, and reopening still withdraws any old awards.
create or replace function public.check_2027_skills_podium()
returns trigger language plpgsql set search_path = pg_catalog, public as $$
begin
  if public.is_hereford_cup_2027(new.tournament_id) then
    if new.counts_for_cup is distinct from true or array(
      select p.half_points from public.skills_places p
      where p.tournament_id = new.tournament_id and p.event_id = new.id order by p.place
    ) is distinct from array[2,1,1] then
      raise exception 'A confirmed 2027 skills podium must count for the Cup: 1st 1 point, 2nd 0.5, 3rd 0.5.';
    end if;
  end if;
  return new;
end; $$;
revoke all on function public.check_2027_skills_podium() from public, anon, authenticated, service_role;

-- Lock the target before the receipt's foreign-key DDL takes any relation lock.
select pg_advisory_xact_lock(hashtextextended(t.id::text, 0))
  from public.tournaments t where public.is_hereford_cup_2027(t.id);

-- Titles and bodies can both be edited after publication. Remember only that
-- this edition received the update, so a replay cannot resurrect old copy.
create table if not exists public.cup_2027_rule_publication (
  tournament_id uuid primary key references public.tournaments(id) on delete cascade
);
alter table public.cup_2027_rule_publication enable row level security;
revoke all on public.cup_2027_rule_publication from public, anon, authenticated, service_role;

-- Publish through the same active, edition-scoped rows members see in More → Rules.
-- Serialize with the rule editor and archive completion. A planned Past Trips
-- placeholder is not a completed archive; only source_tournament_id freezes it.
create or replace function public.publish_2027_member_rules(trip uuid)
returns void language plpgsql security invoker set search_path = pg_catalog, public as $$
declare
  topic record;
  original public.tournament_rules;
  next_order integer;
  publish_title text;
  suffix integer;
begin
  if not public.is_hereford_cup_2027(trip) then return; end if;
  perform pg_advisory_xact_lock(hashtextextended(trip::text, 0));
  perform from public.tournaments t where t.id = trip and public.is_hereford_cup_2027(t.id)
    and t.status in ('setup','open','live')
    and not exists (select from public.legacy_editions e where e.source_tournament_id = t.id) for update;
  if not found then return; end if;
  insert into public.cup_2027_rule_publication values (trip) on conflict do nothing;
  if not found then return; end if;

  select coalesce(max(r.sort_order), 0) into next_order from public.tournament_rules r where r.tournament_id = trip;
  for topic in select * from (values
    ('Friday tee boxes', null,
     'No Blue tee boxes are in play for the 2027 Cup. Both teams play the White tees for both Friday scrambles: Texas Scramble at Pinehurst No. 3 and 2v2 Scramble at Pinehurst No. 4. Blue and White are the team names, not separate tee assignments.'),
    ('Points and halved segments',
     'Each segment is worth the point value published in the match plan. The winning side receives the full value. A halved segment splits the value equally between Blue and White. The Cup standing is the total of all finalized segment points; the side with more points after the scheduled matches wins.',
     'In head-to-head play, each nine of a match is worth 1 Cup point, whether you play Singles, Best Ball or 2v2 Scramble. Winning the nine earns your side 1 point; a halved nine gives Blue and White 0.5 each. The side with the higher total from all Cup events wins.'),
    ('Handicap strokes',
     'For a net segment, course handicaps come from each player''s handicap index and the selected course and tee rating. The allowance shown in the match plan is applied before play. Players compete relative to the lowest course handicap in the match, and strokes fall on the lowest stroke-index holes in the segment. Gross segments use no handicap strokes.',
     'Your course handicap comes from your handicap index and the tee you play. Singles uses 100% of your course handicap; Best Ball (Four-Ball) uses 90%. For each nine, the player with the lowest playing handicap in that matchup plays off zero; everyone else gets the difference. In Singles, recalculate against your new opponent at the turn. Use the course''s 18-hole stroke indexes. In both formats you receive no more than one stroke per hole for the match. This cap does not change your personal net score. Gross play uses no handicap strokes.'),
    ('Texas Scramble scoring', null,
     'Over the 18-hole Texas Scramble, use at least four drives from each player on the squad. The squad earns 1 Cup point for every stroke its final team net score is under par. At even par or over par it earns 0; no points are deducted.'),
    ('Skills contest points', null,
     'The Cradle and Long Drive both count toward the Cup when an organizer confirms the podium. Each placing earns points for that player''s team: 1st: 1 point, 2nd: 0.5, 3rd: 0.5. Long Drive is optional. If it is not played or time runs out without a podium, it awards no Cup points.')
  ) as v(title, stock_body, body) loop
    select r.* into original from public.tournament_rules r where r.tournament_id = trip and r.title = topic.title;
    if exists (select from public.tournament_rules r where r.tournament_id = trip and r.active and r.body = topic.body) then
      -- Already published verbatim under an organizer's title. Retire only a
      -- superseded, untouched stock copy; leave all organizer wording alone.
      if original.active and original.body = topic.stock_body then
        update public.tournament_rules set active = false, updated_at = now() where id = original.id;
      end if;
    elsif original.active and original.body = topic.stock_body then
      -- Replace only the verbatim shipped 008/010 text, in its existing slot.
      update public.tournament_rules set body = topic.body, updated_at = now() where id = original.id;
    else
      -- Preserve a custom body or an inactive record under a canonical title;
      -- publish the confirmed fact separately rather than overwrite or reactivate it.
      publish_title := case when original.id is null then topic.title else '2027 Cup: ' || topic.title end;
      suffix := 1;
      while exists (select from public.tournament_rules r where r.tournament_id = trip and r.title = publish_title) loop
        suffix := suffix + 1;
        publish_title := format('2027 Cup: %s (%s)', topic.title, suffix);
      end loop;
      next_order := next_order + 1;
      insert into public.tournament_rules(tournament_id, title, body, sort_order, active)
        values(trip, publish_title, topic.body, next_order, true);
    end if;
  end loop;
end; $$;
revoke all on function public.publish_2027_member_rules(uuid) from public, anon, authenticated, service_role;

select public.publish_2027_member_rules(t.id) from public.tournaments t where public.is_hereford_cup_2027(t.id);

-- 003 legitimately skips the 2027 tournament on a fresh install with no admin
-- yet. If it is created later, publish the same guide once, not a contest.
create or replace function public.publish_new_2027_member_rules()
returns trigger language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  perform public.publish_2027_member_rules(new.id);
  return new;
end; $$;
revoke all on function public.publish_new_2027_member_rules() from public, anon, authenticated, service_role;
create or replace trigger publish_new_2027_member_rules after insert on public.tournaments
  for each row when (new.status in ('setup','open','live')) execute function public.publish_new_2027_member_rules();

-- Take the contest DDL lock after the tournament advisory lock, the same
-- order as the normal confirmation path. No migration opens or settles play.
create or replace trigger check_2027_skills_podium before update of state on public.skills_contests
  for each row when (new.kind in ('cradle','long_drive') and old.state = 'running' and new.state = 'confirmed')
  execute function public.check_2027_skills_podium();

commit;
