-- Only the copy for future captain picks changes. Replacing the existing trigger
-- function preserves its trigger, owner and grants without rewriting the outbox.
create or replace function public.enqueue_captain_draft_pick_notification()
returns trigger language plpgsql security definer set search_path=pg_catalog,public as $$
declare public_side text;
begin
  if new.is_captain or old.side is not null or new.side is null then return new; end if;
  public_side:=case new.side when 'cardinal' then 'Blue' else 'White' end;
  insert into public.notification_jobs(tournament_id,notification_type,source_type,source_id,recipient_user_id,
    idempotency_key,subject,body,payload,scheduled_for)
  values(new.tournament_id,'draft_pick','captain_draft',new.user_id,new.user_id,
    format('draft-pick:%s:%s',new.tournament_id,new.user_id),format('You were drafted to Team %s',public_side),
    format(E'You were selected for Team %s in the Hereford Cup captain draft.\n\nYour captain has seen your swing and picked you anyway. Welcome aboard.',public_side),
    jsonb_build_object('side',public_side),clock_timestamp());
  return new;
end; $$;
