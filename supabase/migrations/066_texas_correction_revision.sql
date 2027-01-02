begin;

-- Revisions belong to individual holes, not to a squad. Corrections to different
-- holes must not invalidate one another. No score or prior audit is rewritten.
alter table public.texas_scramble_hole_scores
  add column if not exists revision integer not null default 1 check (revision > 0);

-- Keep 041's audited writer, lock order, role checks and point calculation.
-- Under the tournament lock, a linked archive still blocks both correction
-- types if the status is reset. Only Texas also requires a hole revision.
do $migration$
declare
  original constant regprocedure := 'public.correct_team_score_entry(text,uuid,text,integer,uuid,text)'::regprocedure;
  revised regprocedure := to_regprocedure('public.correct_team_score_entry(text,uuid,text,integer,uuid,text,integer)');
  writer name;
  body text;
  old_guard constant text := $guard$if tournament_record.status not in ('setup', 'open', 'live') then$guard$;
  new_guard constant text := $guard$if tournament_record.status not in ('setup', 'open', 'live')
     or exists (select 1 from public.legacy_editions e where e.source_tournament_id = tournament_record.id) then$guard$;
  old_write constant text := 'update public.texas_scramble_hole_scores set gross_score = replacement_gross_score,';
  new_write constant text := $guard$if expected_revision is null then
      raise exception 'Refresh the page before editing a Texas Scramble hole.';
    end if;
    if (before_value ->> 'revision')::integer is distinct from expected_revision then
      raise exception using errcode = 'HC066',
        message = 'This hole changed. Nothing was saved. Refresh the scorecard and check the gross and tee shot.';
    end if;
    update public.texas_scramble_hole_scores set revision = revision + 1, gross_score = replacement_gross_score,$guard$;
begin
  select pg_get_userbyid(proowner), prosrc into strict writer, body
    from pg_proc where oid = original;
  if revised is null then
    if length(body) - length(replace(body, old_write, '')) <> length(old_write)
       or length(body) - length(replace(body, old_guard, '')) <> length(old_guard)
       or strpos(body, 'where score.id = target_id and score.squad_id = squad_record.id for update;') = 0 then
      raise exception 'Unexpected shared score correction definition';
    end if;
    body := replace(body, old_guard, new_guard);
    execute format($ddl$
      create function public.correct_team_score_entry(
        target_type text, target_id uuid, target_reason text, replacement_gross_score integer,
        replacement_tee_shot_player_id uuid, replacement_winner text, expected_revision integer
      ) returns jsonb language plpgsql security definer set search_path = pg_catalog, public, pg_temp as %L
    $ddl$, replace(body, old_write, new_write));
    -- Keep the original durable owner, even when installed by a temporary migration role.
    execute format('alter function public.correct_team_score_entry(text,uuid,text,integer,uuid,text,integer) owner to %I', writer);
  elsif not exists (select from pg_proc where oid = revised and pg_get_userbyid(proowner) = writer
        and strpos(replace(prosrc, E'\r\n', E'\n'), replace(new_guard, E'\r\n', E'\n')) > 0
        and strpos(replace(prosrc, E'\r\n', E'\n'), replace(new_write, E'\r\n', E'\n')) > 0) then
    raise exception 'Unexpected revision-aware correction definition';
  end if;
end;
$migration$;

-- Preserve the old signature and defaults for hole winners. Never invent a
-- fresh revision for a cached Texas form: NULL is rejected by the locked writer.
create or replace function public.correct_team_score_entry(
  target_type text, target_id uuid, target_reason text, replacement_gross_score integer default null,
  replacement_tee_shot_player_id uuid default null, replacement_winner text default null
) returns jsonb language sql security invoker set search_path = pg_catalog, pg_temp as $$
  select public.correct_team_score_entry(target_type, target_id, target_reason, replacement_gross_score,
    replacement_tee_shot_player_id, replacement_winner, null::integer);
$$;

revoke all on function public.correct_team_score_entry(text,uuid,text,integer,uuid,text,integer)
  from public, anon, authenticated, service_role;
grant execute on function public.correct_team_score_entry(text,uuid,text,integer,uuid,text,integer) to authenticated;

commit;
