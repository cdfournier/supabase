-- Apply before running the chat-aware housekeeping runtime.
-- To roll back, restore the previous runtime. Leaving these nullable/defaulted
-- columns in place preserves any existing hold for a later rollout.
alter table public.conversations
  add column if not exists housekeeping_hold_position int,
  add column if not exists housekeeping_resumed_through_position int not null default -1;

grant select (housekeeping_hold_position, housekeeping_resumed_through_position),
  update (housekeeping_hold_position, housekeeping_resumed_through_position)
  on table public.conversations to service_role;

create index if not exists cm_operator_chat_by_convo
  on public.conversation_messages (conversation_id, position desc)
  where source = 'chat_api';
