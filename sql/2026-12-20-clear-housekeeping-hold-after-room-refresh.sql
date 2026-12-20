-- A successful checkpoint and its chat hold are settled in the same transaction.
-- Rollback: drop the trigger on public.compaction_archives and then its function.
-- Existing conversation and archive records are preserved. Holds already settled
-- by a completed refresh do not need to be recreated.

begin;

create or replace function public.clear_housekeeping_hold_after_room_refresh()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- Mark this part of the transcript handled so a scheduler that read the old
  -- state cannot recreate a hold for an archived exchange.
  update public.conversations as room
  set
    housekeeping_hold_position = case
      when room.housekeeping_hold_position <= new.source_end_position then null
      else room.housekeeping_hold_position
    end,
    housekeeping_resumed_through_position = greatest(
      room.housekeeping_resumed_through_position, new.source_end_position
    )
  where room.id = new.conversation_id
    and room.agent = new.agent
    and (
      room.housekeeping_hold_position <= new.source_end_position
      or room.housekeeping_resumed_through_position < new.source_end_position
    );

  return new;
end;
$$;

revoke all on function public.clear_housekeeping_hold_after_room_refresh() from public;

drop trigger if exists clear_housekeeping_hold_after_room_refresh on public.compaction_archives;
create trigger clear_housekeeping_hold_after_room_refresh
after update of archive_status on public.compaction_archives
for each row
when (
  old.archive_status = 'ready'
  and new.archive_status = 'completed'
  and new.checkpoint_message_id is not null
  and new.source_end_position is not null
)
execute function public.clear_housekeeping_hold_after_room_refresh();

-- Settle holds left behind by refreshes that completed before this migration.
with refreshed_rooms as (
  select conversation_id, agent, max(source_end_position) as source_end_position
  from public.compaction_archives
  where archive_status = 'completed'
    and checkpoint_message_id is not null
    and source_end_position is not null
  group by conversation_id, agent
)
update public.conversations as room
set
  housekeeping_hold_position = case
    when room.housekeeping_hold_position <= refreshed.source_end_position then null
    else room.housekeeping_hold_position
  end,
  housekeeping_resumed_through_position = greatest(
    room.housekeeping_resumed_through_position, refreshed.source_end_position
  )
from refreshed_rooms as refreshed
where room.id = refreshed.conversation_id
  and room.agent = refreshed.agent
  and (
    room.housekeeping_hold_position <= refreshed.source_end_position
    or room.housekeeping_resumed_through_position < refreshed.source_end_position
  );

commit;
