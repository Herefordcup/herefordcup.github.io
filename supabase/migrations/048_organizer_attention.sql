begin;

-- Historical indexes (including every historical zero) stay on file. The
-- constant default adds metadata, not a backfill or a claim of confirmation.
alter table public.profiles add column if not exists handicap_needs_entry boolean not null default false;

create or replace function public.track_handicap_entry()
returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if tg_argv[0] = 'protect' then
    raise exception using errcode = '42501', message = 'Handicap entry status follows the saved handicap index.';
  elsif tg_op = 'INSERT' then
    -- Normal signups (006) omit the index. A nonzero value supplied at creation is already on file.
    new.handicap_needs_entry := new.handicap_index = 0;
  else
    -- UPDATE OF is keyed to the SET list, so an explicit 0 -> 0 save counts;
    -- editing a display name, photo, role, or team is not an index submission.
    new.handicap_needs_entry := false;
  end if;
  return new;
end;
$$;
revoke all on function public.track_handicap_entry() from public, anon, authenticated, service_role;
drop trigger if exists track_handicap_entry on public.profiles;
create trigger track_handicap_entry before insert or update of handicap_index on public.profiles
  for each row execute function public.track_handicap_entry('index');
-- Guard the column even if an existing role has table-level UPDATE. Changing
-- NEW above does not list the flag in the caller's SET clause or invoke this trigger.
drop trigger if exists protect_handicap_entry on public.profiles;
create trigger protect_handicap_entry before update of handicap_needs_entry on public.profiles
  for each row execute function public.track_handicap_entry('protect');

-- Only this projection crosses the wire. In particular it must not return the
-- pair roster/scores, skills attempts, profile indexes or organizer audit trail.
create or replace function public.get_organizer_attention(target_tournament_id uuid, page_number integer default 1)
returns jsonb language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  page_size constant integer := 25;
  edition_status text;
begin
  -- is_tournament_admin includes global admins and ACTIVE admins of this UUID.
  if auth.uid() is null or target_tournament_id is null or public.is_tournament_admin(target_tournament_id) is not true then
    raise exception using errcode = '42501', message = 'Organizer access is required for this tournament.';
  end if;
  if page_number is null or page_number < 1 then raise exception 'Choose a positive page number.'; end if;
  select t.status into edition_status from public.tournaments t where t.id = target_tournament_id;
  if not found then raise exception 'This tournament is unavailable.'; end if;
  if edition_status not in ('setup','open','live') or exists (
    select from public.legacy_editions e where e.source_tournament_id = target_tournament_id
  ) then
    return jsonb_build_object('tournament_id',target_tournament_id,'state','closed','page',1,'page_size',page_size,'total',0,'items','[]'::jsonb);
  end if;
  return (
    with open_nines as (
      select m.id, m.name, n.nine, n.played,
        -- played counts decided holes. One side's first posted gross already starts this nine.
        exists (select from public.pair_scramble_scores s where s.match_id = m.id
          and s.hole between (n.nine-1)*9+1 and n.nine*9) as started
      from public.pair_scramble_matches m join public.pair_scramble_nines n on n.match_id = m.id
      where m.tournament_id = target_tournament_id and m.started_at is not null and not n.settled
    ), actions as (
      select 0 as category, p.display_name as sort_name, tm.user_id as sort_id, 0 as sort_nine,
        jsonb_build_object('kind','handicap','member',tm.user_id,'name',left(coalesce(nullif(btrim(p.display_name),''),'Unnamed player'),120)) as item
      from public.tournament_memberships tm join public.profiles p on p.id = tm.user_id
      where tm.tournament_id = target_tournament_id and tm.status = 'active' and p.handicap_needs_entry
      union all
      select 1, n.name, n.id, n.nine,
        jsonb_build_object('kind','pair','pair',n.id,'name',n.name,'nine',n.nine,'started',n.started,'played',n.played)
      from open_nines n
      where n.started or exists (select from public.pair_scramble_nines other where other.match_id = n.id and other.settled)
      union all
      select 2, m.name, m.id, 0,
        jsonb_build_object('kind','scorecard','match',m.id,'name',left(coalesce(nullif(btrim(m.name),''),'Unnamed match'),160))
      from public.matches m left join public.texas_scramble_squads q on q.match_id = m.id
      left join public.texas_scramble_sessions t on t.id = q.session_id and t.tournament_id = m.tournament_id
      where m.tournament_id = target_tournament_id and m.status in ('scheduled','live') and
        case when q.id is not null then q.status <> 'final' and t.status <> 'final' and exists (
          select from public.texas_scramble_hole_scores h where h.squad_id = q.id
        ) else exists (
          select from public.rounds r join public.scores s on s.round_id = r.id where r.match_id = m.id
        ) or exists (
          select from public.match_segments g join public.match_hole_outcomes h on h.segment_id = g.id where g.match_id = m.id
        ) end
      union all
      select 3, c.kind, c.id, 0,
        jsonb_build_object('kind','skills','contest',c.kind)
      from public.skills_contests c
      where c.tournament_id = target_tournament_id and c.state = 'running'
    ), numbered as (
      select item, row_number() over (order by category,sort_name,sort_id,sort_nine) as pos from actions
    ), bounds as (
      select count(*) as total, least(page_number, 1 + greatest(count(*)-1,0) / page_size) as page from numbered
    )
    select jsonb_build_object('tournament_id',target_tournament_id,'state','open','page',b.page,'page_size',page_size,'total',b.total,
      'items',coalesce((select jsonb_agg(n.item order by n.pos) from numbered n
                       where n.pos > (b.page-1)*page_size and n.pos <= b.page*page_size),'[]'::jsonb))
    from bounds b
  );
end;
$$;
revoke all on function public.get_organizer_attention(uuid,integer) from public, anon, authenticated, service_role;
grant execute on function public.get_organizer_attention(uuid,integer) to authenticated;

commit;
