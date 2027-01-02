-- Render the golfer's own lineup when the existing day notification is claimed.
-- The job itself contains no player names. No backfill, new deliveries or new RPCs.
begin;

create or replace function private.cup_day_body(edition uuid, golfer uuid, play_day date)
returns text language sql stable security invoker set search_path = pg_catalog, pg_temp as $$
  with match_parts as (
    -- Examine both formats for the title, but use only the recipient's assigned
    -- segments for names. The playing side can differ from the tournament team.
    select m.id as match_id,m.starts_at,m.course_id,coalesce(c.name,m.name) as venue,
      s.id as segment_id,s.start_hole,x.id as squad_id,x.segment_id as squad_segment,
      case when s.id is null then a.team else p.side end as my_side,
      case when (s.start_hole,s.end_hole)=(1,9) then 'Front 9'
           when (s.start_hole,s.end_hole)=(10,18) then 'Back 9'
           when s.id is not null and (s.start_hole,s.end_hole)<>(1,18)
             then format('Holes %s–%s',s.start_hole,s.end_hole) end as holes,
      case when x.id is not null then 'Texas Scramble' when coalesce(s.format,m.format)='fourball' then 'Best Ball'
           else initcap(coalesce(s.format,m.format)) end as kind
    from public.matches m join public.match_players a on a.match_id=m.id and a.user_id=golfer
    left join public.match_segments s on s.match_id=m.id
    left join public.match_segment_players p on p.segment_id=s.id and p.user_id=golfer
    left join public.courses c on c.id=m.course_id
    left join public.texas_scramble_squads x on x.match_id=m.id
    where m.tournament_id=edition and m.status in ('scheduled','live')
      and (m.starts_at at time zone 'America/New_York')::date=play_day
  ), titles as (
    select match_id,case when count(distinct kind)=1 then min(kind)
      else string_agg(kind || ' (' || holes || ')',' / ' order by start_hole) filter (where my_side is not null)
      end as title
    from match_parts group by match_id
  ), seats as (
    select m.starts_at,m.course_id,m.venue,t.title,m.match_id,m.segment_id,m.kind,m.start_hole,m.holes,
      p.user_id::text as player_id,p.side=m.my_side as partner,p.playing_order as pos,null::text as roster_name
    from match_parts m join titles t using(match_id)
    left join lateral (
      select p.user_id,p.side,p.playing_order from public.match_segment_players p
      where p.segment_id=m.segment_id and p.user_id<>golfer
      union all
      -- Fall back to the whole card only if no segments exist. Otherwise
      -- it may include the opponent for a nine this golfer isn't playing.
      select p.user_id,p.team,null from public.match_players p
      where m.segment_id is null and p.match_id=m.match_id and p.user_id<>golfer
    ) p on true
    where m.my_side is not null and m.squad_id is null
    union all
    -- Texas plays against par. Only the actual squad shares this card.
    select m.starts_at,m.course_id,m.venue,t.title,m.match_id,m.segment_id,m.kind,m.start_hole,m.holes,
      p.user_id::text,true,p.playing_order,null
    from match_parts m join titles t using(match_id)
    join public.texas_scramble_squad_players me on me.squad_id=m.squad_id and me.user_id=golfer
    join public.texas_scramble_sessions x on x.id=me.session_id and x.tournament_id=edition
    join public.texas_scramble_squad_players p on p.squad_id=me.squad_id and p.user_id<>golfer
    where m.my_side is not null and m.segment_id=m.squad_segment
    union all
    -- A paired Scramble has no match_segments. Its published tee slot and
    -- the native card's confirmed roster identify this golfer's group.
    select g.starts_at,p.course_id,g.course_name,'2v2 Scramble',p.id,null,'2v2 Scramble',null,null,
      r.player->>'user_id',r.player->>'side'=me.player->>'side',r.pos,r.player->>'name'
    from public.friday_tee_sheets s join public.friday_tee_groups g on g.sheet_id=s.id
    join public.pair_scramble_matches p on p.id=g.pair_match_id and p.tournament_id=s.tournament_id
    cross join lateral jsonb_array_elements(p.roster) me(player)
    cross join lateral jsonb_array_elements(p.roster) with ordinality r(player,pos)
    where s.tournament_id=edition and s.play_date=play_day and (g.starts_at at time zone 'America/New_York')::date=play_day
      and me.player->>'user_id'=golfer::text and r.player->>'user_id'<>golfer::text
  ), member_names as (
    -- A snapshot can outlive a membership. Never fall back to an address.
    select s.*,case when tm.user_id is not null then btrim(coalesce(s.roster_name,p.display_name)) end as label
    from seats s left join public.tournament_memberships tm
      on tm.tournament_id=edition and tm.user_id::text=s.player_id and tm.status='active'
    left join public.profiles p on p.id=tm.user_id
  ), names as (
    -- Profile and saved pair names are untrusted, including in plain text.
    select *,case when char_length(label) between 1 and 80
        and label !~* '@|[[:xdigit:]]{8}(-[[:xdigit:]]{4}){3}-[[:xdigit:]]{12}|://|www[.]'
        and label !~ U&'[[:cntrl:]\0085\2028\2029\202A-\202E\2066-\2069]'
      then label else 'Player' end as player_name
    from member_names
  ), sides as (
    select starts_at,course_id,venue,title,match_id,segment_id,kind,start_hole,holes,
      string_agg(player_name,case when kind='Texas Scramble' then ', ' else ' & ' end order by pos,player_id)
        filter (where partner) as partners,
      string_agg(player_name,' & ' order by pos,player_id) filter (where not partner) as opponents,
      jsonb_object_agg(player_id,partner) filter (where player_id is not null) as lineup
    from names group by starts_at,course_id,venue,title,match_id,segment_id,kind,start_hole,holes
  ), rounds as (
    select *,case when kind='Texas Scramble' then 'Teammates: ' || partners
      else 'You' || coalesce(' & ' || partners,'') || ' vs. ' || opponents end as pairing
    from sides
  ), personal as (
    -- A golfer can switch cards at the turn. Combine the two nines only
    -- after reading their actual opponents on each card, in hole order.
    select starts_at,course_id,venue,title as kind,
      case when array_agg(holes order by start_hole)=array['Front 9','Back 9']
             and count(distinct (kind,lineup))=1 then min(pairing)
           else string_agg(coalesce(holes || ': ','') || pairing,E'\n  ' order by start_hole,match_id)
      end as detail
    from rounds group by starts_at,course_id,venue,title
  ), activities as (
    select e.*,coalesce(e.tee_times[1],e.starts_at) as first_time
    from public.tournament_events e
    where e.tournament_id=edition and e.status='scheduled'
      and (e.starts_at at time zone 'America/New_York')::date=play_day
      and not (e.event_type='golf' and e.is_competitive and exists (
        select 1 from personal p where (p.course_id=e.course_id or p.venue=e.title)
          and (p.starts_at between e.starts_at and coalesce(e.ends_at,e.starts_at) or p.starts_at=any(e.tee_times))))
  ), entries as (
    select true as own,starts_at as at_time, to_char(starts_at at time zone 'America/New_York','FMHH12:MI AM') || '  ' ||
      regexp_replace(venue,'[[:cntrl:]]',' ','g') || ' · ' || kind ||
      coalesce(E'\n  ' || detail,'') as line from personal
    union all
    select false,first_time,
      case when tee_times is not null then (select string_agg(to_char(slot at time zone 'America/New_York','FMHH12:MI AM'), ' / ' order by slot) from unnest(tee_times) slot)
        when time_precision='tbd' then 'Time TBD'
        else case when time_precision='approximate' then 'Around ' else '' end ||
          to_char(starts_at at time zone 'America/New_York','FMHH12:MI AM') ||
          case when ends_at>starts_at then ' – ' || to_char(ends_at at time zone 'America/New_York','FMHH12:MI AM') else '' end
      end || '  ' || regexp_replace(title,'[[:cntrl:]]',' ','g') ||
      case when public_details like 'Optional%' then ' (optional)'
           when is_competitive and event_type='golf' then ' (group time)' else '' end
    from activities
  ), sections as (
    select own, case when own then E'Your matchups\n' else E'Group schedule\n' end ||
      string_agg(line,case when own then E'\n\n' else E'\n' end order by at_time,line) as block from entries group by own
  ), content as (
    select string_agg(block,E'\n\n' order by own desc) as schedule from sections
  )
  -- The sender caps bodies at 4,000 UTF-16 units. UTF-8 byte count is a
  -- conservative bound. Do not send a truncated tee time or a broken link.
  select case when schedule is not null then
    to_char(play_day,'FMDay, FMMonth FMDD') || E' · All times Eastern\n\n' ||
    case when octet_length(schedule) <= 3700 then schedule else 'Open the portal for your full schedule.' end ||
    E'\n\nPlayer portal: https://herefordcup.github.io/portal.html\nItinerary: https://herefordcup.github.io/?day=' ||
    to_char(play_day,'YYYY-MM-DD') || '#itinerary' end from content;
$$;

-- CREATE OR REPLACE retains 068's durable owner and private execution boundary.
revoke all on function private.cup_day_body(uuid,uuid,date) from public,anon,authenticated,service_role;

commit;
