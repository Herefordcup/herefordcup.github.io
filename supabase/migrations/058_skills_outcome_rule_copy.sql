begin;

-- Keep a one-time receipt alongside the existing 2027 rule publication. An
-- organizer can subsequently edit, hide or remove the guide without a replay
-- recreating it. This is a wording change, never a scoring-data backfill.
select pg_advisory_xact_lock(hashtextextended(t.id::text,0))
  from public.tournaments t where public.is_hereford_cup_2027(t.id);
alter table public.cup_2027_rule_publication
  add column if not exists outcome_guide_checked boolean not null default false;

create or replace function public.update_2027_skills_guide(trip uuid)
returns void language plpgsql set search_path = pg_catalog, public as $$
begin
  if not public.is_hereford_cup_2027(trip) then return; end if;
  perform pg_advisory_xact_lock(hashtextextended(trip::text,0));
  perform from public.tournaments t where t.id=trip and t.status in ('setup','open','live')
    and not exists(select from public.legacy_editions e where e.source_tournament_id=t.id) for update;
  if not found then return; end if;
  update public.cup_2027_rule_publication set outcome_guide_checked=true
    where tournament_id=trip and not outcome_guide_checked;
  if not found then return; end if;
  update public.tournament_rules set updated_at=now(), body=
    'After The Cradle or Long Drive, the organizer selects the winner and awards Cup points to that player''s team. The usual award is 1 point for the winner. Second and third place are optional and usually earn 0.5 points each. The organizer can adjust the points when recording the result. Long Drive is optional. If a contest is not played, it earns no Cup points.'
    where tournament_id=trip and active
    and (title='Skills contest points' or title ~ '^2027 Cup: Skills contest points( \([0-9]+\))?$')
    and body='The Cradle and Long Drive both count toward the Cup when an organizer confirms the podium. Each placing earns points for that player''s team: 1st: 1 point, 2nd: 0.5, 3rd: 0.5. Long Drive is optional. If it is not played or time runs out without a podium, it awards no Cup points.';
end; $$;
-- The retained publication trigger must be able to call this private helper
-- even after the login used for this migration has been retired.
do $$ declare rule_owner name;
begin
  select pg_get_userbyid(proowner) into strict rule_owner from pg_proc
    where oid='public.publish_new_2027_member_rules()'::regprocedure;
  if current_user <> rule_owner then
    execute format('alter function public.update_2027_skills_guide(uuid) owner to %I',rule_owner);
  end if;
end; $$;
revoke all on function public.update_2027_skills_guide(uuid) from public, anon, authenticated, service_role;

select public.update_2027_skills_guide(t.id) from public.tournaments t where public.is_hereford_cup_2027(t.id);

-- 052 creates the original five rules and receipt on the first insert. Use
-- that same trigger, then revise just its untouched skills copy in place.
create or replace function public.publish_new_2027_member_rules()
returns trigger language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  perform public.publish_2027_member_rules(new.id);
  perform public.update_2027_skills_guide(new.id);
  return new;
end; $$;
revoke all on function public.publish_new_2027_member_rules() from public, anon, authenticated, service_role;

commit;
