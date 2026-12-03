begin;

-- pick_captain_draft updates the final membership before marking the draft complete.
-- Snapshot those memberships here, in the same transaction as the last pick's welcome.
create or replace function public.enqueue_captain_draft_roster_notifications()
returns trigger language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  body_limit constant integer := 4000;
  -- Display names are editable. A pasted address or account UUID is not a roster name.
  identifiers constant text := '<?([^@[:space:]<>]+@[^@[:space:]<>]+|[[:xdigit:]]{8}(-[[:xdigit:]]{4}){3}-[[:xdigit:]]{12})>?';
  closing constant text := E'Good luck out there. If anyone asks, that shot into the trees was strategic.\n\nNo reply needed.';
begin
  with members as (
    select m.user_id, m.team,
      coalesce(nullif(btrim(regexp_replace(regexp_replace(p.display_name, identifiers, ' ', 'g'),
        U&'[[:space:][:cntrl:]\0085\2028\2029]+', ' ', 'g')), ''), 'Player') as name,
      e.user_id is not null as is_captain
    from public.tournament_memberships m
    join public.profiles p on p.id = m.user_id
    left join public.captain_draft_entries e on e.tournament_id = m.tournament_id and e.user_id = m.user_id
      and e.is_captain and e.side = m.team
    where m.tournament_id = new.tournament_id and m.status = 'active' and m.team in ('cardinal', 'silver')
  ), rosters as (
    select team, string_agg('- ' || name || case when is_captain then ' (Captain)' else '' end, E'\n'
        order by is_captain desc, name collate "C", user_id) as lines
    from members
    -- If the names alone cannot fit, don't concatenate an unbounded roster.
    where team in (select team from members group by team having sum(char_length(name)) <= body_limit)
    group by team
  ), captains as (
    select c.user_id, c.name, case c.team when 'cardinal' then 'Blue' else 'White' end as side, r.lines
    from members c left join rosters r using (team) where c.is_captain
  ), messages as (
    select c.*, case when c.lines is not null then format(E'Congrats, Captain %s!\n\nYour Team %s roster:\n%s\n\n%s',
      c.name, c.side, c.lines, closing) end as full_body from captains c
  )
  insert into public.notification_jobs(tournament_id, notification_type, source_type, source_id, recipient_user_id,
    idempotency_key, subject, body, payload, scheduled_for)
  select new.tournament_id, 'draft_pick', 'captain_draft', user_id, user_id,
    format('draft-captain-roster:%s:%s', new.tournament_id, user_id), format('Captain, here’s your Team %s roster', side),
    -- Apps Script slices UTF-16 units; each supplementary character consumes two, not one.
    case when char_length(regexp_replace(full_body collate "C", U&'[\+010000-\+10FFFF]', 'xx', 'g')) <= body_limit then full_body
      else format(E'Congrats, Captain %s!\n\nYour Team %s roster is too long to fit in one email. Sign in and open Cup → Team Rosters for the full list:\nhttps://herefordcup.github.io/portal.html\n\n%s',
        case when char_length(name) > 80 then left(name, 80) || '…' else name end, side, closing) end,
    jsonb_build_object('kind', 'captain_roster', 'side', side), clock_timestamp()
  from messages
  on conflict (idempotency_key) do nothing;
  return new;
end; $$;

-- Match the existing outbox trigger's durable owner, even under a temporary installer.
do $$ declare native_owner name;
begin
  select pg_get_userbyid(proowner) into strict native_owner from pg_proc
    where oid = 'public.enqueue_captain_draft_pick_notification()'::regprocedure;
  if current_user <> native_owner then
    execute format('alter function public.enqueue_captain_draft_roster_notifications() owner to %I', native_owner);
  end if;
end; $$;
revoke all on function public.enqueue_captain_draft_roster_notifications() from public, anon, authenticated, service_role;

drop trigger if exists enqueue_captain_draft_roster_notifications on public.captain_drafts;
create trigger enqueue_captain_draft_roster_notifications after update of status on public.captain_drafts
  for each row when (old.status = 'open' and new.status = 'complete')
  execute function public.enqueue_captain_draft_roster_notifications();

commit;
