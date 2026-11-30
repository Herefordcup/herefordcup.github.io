begin;

-- The trip rules belong to one edition, not every tournament held in 2027.
-- This is an invoker-rights predicate; it doesn't let a player see another tournament.
create or replace function public.is_hereford_cup_2027(target_tournament uuid)
returns boolean
language sql stable security invoker
set search_path = pg_catalog, public
as $$
  select exists (
    select 1 from public.tournaments t
    where t.id = target_tournament and t.slug = 'hereford-cup-2027' and t.edition_year = 2027
  );
$$;
revoke all on function public.is_hereford_cup_2027(uuid) from public, anon, authenticated, service_role;
grant execute on function public.is_hereford_cup_2027(uuid) to authenticated, service_role;

commit;
