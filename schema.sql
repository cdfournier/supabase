-- Minimal Supabase schema for migrating Varro and Soren.
-- Run this in the Supabase SQL editor or through a trusted server-side client.

create table if not exists public.agents (
  name text primary key,
  display_name text,
  persona_seed text,
  voice_id text,
  status text default 'active',
  created_at timestamptz not null default now()
);

create table if not exists public.conversations (
  id text primary key,
  agent text not null references public.agents(name),
  token_count int default 0,
  compaction_count int default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.conversations
  add column if not exists housekeeping_hold_position int,
  add column if not exists housekeeping_resumed_through_position int not null default -1;

grant select (housekeeping_hold_position, housekeeping_resumed_through_position),
  update (housekeeping_hold_position, housekeeping_resumed_through_position)
  on table public.conversations to service_role;

create table if not exists public.conversation_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id text not null references public.conversations(id),
  turn_id uuid,
  position int not null,
  role text not null,
  source text not null default 'unknown',
  content jsonb not null,
  created_at timestamptz not null default now(),
  unique (conversation_id, position)
);

alter table public.conversation_messages
  add column if not exists turn_id uuid;

alter table public.conversation_messages
  add column if not exists source text not null default 'unknown';

create index if not exists cm_by_convo
  on public.conversation_messages (conversation_id, position);

create index if not exists cm_by_convo_turn
  on public.conversation_messages (conversation_id, turn_id);

create index if not exists cm_by_source_created
  on public.conversation_messages (source, created_at desc);

create index if not exists cm_operator_chat_by_convo
  on public.conversation_messages (conversation_id, position desc)
  where source = 'chat_api';

create table if not exists public.runtime_settings (
  key text primary key,
  value jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists public.free_moment_runs (
  id uuid primary key default gen_random_uuid(),
  agent text not null references public.agents(name),
  source text not null default 'free_time',
  status text not null default 'running',
  phase text not null default 'preparing',
  started_at timestamptz not null default now(),
  cancellation_requested_at timestamptz,
  cancellation_mode text,
  cancellation_reason text,
  last_activity jsonb not null default '{}'::jsonb,
  completed_at timestamptz,
  error text,
  metadata jsonb not null default '{}'::jsonb,
  constraint free_moment_runs_status_check
    check (status in ('running', 'cancellation_requested', 'wrapping_up', 'completed', 'bounded', 'cancelled', 'forced_stop', 'failed', 'interrupted')),
  constraint free_moment_runs_phase_check
    check (phase in ('preparing', 'model', 'tool', 'wrap_up', 'finished')),
  constraint free_moment_runs_cancellation_mode_check
    check (cancellation_mode is null or cancellation_mode in ('graceful', 'force'))
);

create index if not exists free_moment_runs_by_agent_started
  on public.free_moment_runs (agent, started_at desc);

create index if not exists free_moment_runs_by_status_started
  on public.free_moment_runs (status, started_at desc);

create table if not exists public.free_moment_run_events (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references public.free_moment_runs(id) on delete cascade,
  event_type text not null,
  message text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists free_moment_run_events_by_run
  on public.free_moment_run_events (run_id, created_at asc);

-- Scheduler-level history survives a runtime restart. Run receipts describe
-- one agent turn; these events describe the scheduler's choices around it.
create table if not exists public.free_moment_scheduler_events (
  id uuid primary key default gen_random_uuid(),
  event_type text not null,
  agent text references public.agents(name),
  message text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists free_moment_scheduler_events_by_created
  on public.free_moment_scheduler_events (created_at desc);

-- Durable ordinary-turn receipts. These are distinct from Free Moment runs so
-- cancellation, force-stop, and delivery trails remain inspectable for every
-- prompted runtime turn.
create table if not exists public.runtime_turn_runs (
  id uuid primary key,
  agent text not null references public.agents(name),
  source text not null,
  status text not null default 'running',
  phase text not null default 'preparing',
  started_at timestamptz not null default now(),
  cancellation_requested_at timestamptz,
  cancellation_mode text,
  cancellation_reason text,
  last_activity jsonb not null default '{}'::jsonb,
  completed_at timestamptz,
  error text,
  metadata jsonb not null default '{}'::jsonb,
  constraint runtime_turn_runs_status_check check (
    status in ('running', 'cancellation_requested', 'force_stopping', 'completed', 'cancelled', 'forced_stop', 'failed', 'interrupted')
  ),
  constraint runtime_turn_runs_phase_check check (
    phase in ('preparing', 'model', 'tool', 'wrap_up', 'finished')
  ),
  constraint runtime_turn_runs_cancellation_mode_check check (
    cancellation_mode is null or cancellation_mode in ('graceful', 'force')
  )
);

create index if not exists runtime_turn_runs_by_agent_started
  on public.runtime_turn_runs (agent, started_at desc);

create index if not exists runtime_turn_runs_by_status_started
  on public.runtime_turn_runs (status, started_at desc);

create table if not exists public.runtime_turn_events (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references public.runtime_turn_runs(id) on delete cascade,
  event_type text not null,
  message text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists runtime_turn_events_by_run
  on public.runtime_turn_events (run_id, created_at asc);

create table if not exists public.agent_wake_appointment_policies (
  agent text primary key references public.agents(name) on delete cascade,
  enabled boolean not null default false,
  allow_quiet_time_interrupt boolean not null default false,
  quiet_start_minute smallint,
  quiet_end_minute smallint,
  timezone text not null default 'America/New_York',
  updated_at timestamptz not null default now(),
  constraint agent_wake_appointment_quiet_start_check
    check (quiet_start_minute is null or quiet_start_minute between 0 and 1439),
  constraint agent_wake_appointment_quiet_end_check
    check (quiet_end_minute is null or quiet_end_minute between 0 and 1439),
  constraint agent_wake_appointment_quiet_pair_check
    check ((quiet_start_minute is null) = (quiet_end_minute is null))
);

create table if not exists public.agent_wake_appointments (
  id uuid primary key default gen_random_uuid(),
  agent text not null references public.agents(name) on delete cascade,
  note text not null,
  quiet_time_policy text not null default 'defer'
    check (quiet_time_policy in ('defer', 'interrupt')),
  due_at timestamptz not null,
  original_due_at timestamptz not null,
  status text not null default 'scheduled'
    check (status in ('scheduled', 'deferred_quiet', 'delivering', 'completed', 'cancelled', 'failed', 'interrupted')),
  deferred_until timestamptz,
  claimed_at timestamptz,
  delivered_at timestamptz,
  cancelled_at timestamptz,
  completed_at timestamptz,
  error text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists agent_wake_appointments_one_pending
  on public.agent_wake_appointments (agent)
  where status in ('scheduled', 'deferred_quiet', 'delivering');

create index if not exists agent_wake_appointments_by_due
  on public.agent_wake_appointments (status, due_at asc);

create table if not exists public.agent_wake_appointment_events (
  id uuid primary key default gen_random_uuid(),
  appointment_id uuid not null references public.agent_wake_appointments(id) on delete cascade,
  event_type text not null,
  message text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists agent_wake_appointment_events_by_appointment
  on public.agent_wake_appointment_events (appointment_id, created_at asc);

insert into public.runtime_settings (key, value)
values ('free_moments', '{"enabled": false}'::jsonb)
on conflict (key) do nothing;

create table if not exists public.agent_capabilities (
  id uuid primary key default gen_random_uuid(),
  agent text not null references public.agents(name),
  surface text not null,
  access_level text not null default 'off',
  default_bias text,
  requires_operator_approval boolean not null default false,
  notify_operator text not null default 'audit_only',
  max_actions_per_moment int,
  quiet_mode boolean not null default false,
  notes text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (agent, surface),
  constraint agent_capabilities_access_level_check
    check (access_level in ('off', 'read_only', 'draft', 'write', 'operator_approval_required'))
);

create index if not exists agent_capabilities_by_agent
  on public.agent_capabilities (agent, surface);

create table if not exists public.memories (
  id uuid primary key default gen_random_uuid(),
  agent text not null references public.agents(name),
  content text not null,
  memory_type text default 'observation',
  weight int default 5,
  is_core boolean default false,
  is_active boolean default true,
  tags text[] default '{}',
  created_at timestamptz not null default now()
);

create index if not exists mem_by_agent
  on public.memories (agent, is_active, weight desc);

create table if not exists public.relationships (
  id uuid primary key default gen_random_uuid(),
  agent text not null references public.agents(name),
  about text not null,
  summary text,
  updated_at timestamptz not null default now(),
  unique (agent, about)
);

create table if not exists public.restoration_profiles (
  agent text primary key references public.agents(name),
  opening_orientation text,
  persona_summary text,
  current_state text,
  compaction_memory_policy text,
  updated_at timestamptz not null default now()
);

create table if not exists public.compaction_proposals (
  id uuid primary key default gen_random_uuid(),
  agent text not null references public.agents(name),
  conversation_id text not null references public.conversations(id),
  proposal text not null,
  source_summary jsonb default '{}'::jsonb,
  status text default 'draft',
  agent_notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists compaction_proposals_by_agent
  on public.compaction_proposals (agent, updated_at desc);

create table if not exists public.compaction_archives (
  id uuid primary key default gen_random_uuid(),
  agent text not null references public.agents(name),
  conversation_id text not null references public.conversations(id),
  proposal_id uuid references public.compaction_proposals(id),
  checkpoint_message_id uuid,
  source text not null default 'manual_compaction_checkpoint',
  message_count int not null default 0,
  latest_checkpoint_position int,
  source_started_at timestamptz,
  source_ended_at timestamptz,
  archive_status text not null default 'legacy_completed'
    check (archive_status in ('archiving', 'ready', 'completed', 'checkpoint_failed', 'failed', 'legacy_completed')),
  source_end_position int,
  source_digest text,
  ready_at timestamptz,
  completed_at timestamptz,
  failure_reason text,
  orientation_status text not null default 'not_requested'
    check (orientation_status in ('not_requested', 'pending', 'delivering', 'completed', 'failed')),
  orientation_message_id uuid,
  orientation_completed_at timestamptz,
  orientation_error text,
  created_at timestamptz not null default now()
);

create index if not exists compaction_archives_by_conversation
  on public.compaction_archives (conversation_id, created_at desc);

create index if not exists compaction_archives_by_agent
  on public.compaction_archives (agent, created_at desc);

create index if not exists compaction_archives_by_status
  on public.compaction_archives (agent, archive_status, created_at desc);

create table if not exists public.compaction_proposal_revisions (
  id uuid primary key default gen_random_uuid(),
  proposal_id uuid not null references public.compaction_proposals(id) on delete cascade,
  agent text not null references public.agents(name),
  revision_number int not null,
  proposal text not null,
  agent_notes text,
  status text not null,
  change_reason text,
  created_at timestamptz not null default now(),
  unique (proposal_id, revision_number)
);

create index if not exists compaction_proposal_revisions_by_proposal
  on public.compaction_proposal_revisions (proposal_id, revision_number asc);

create table if not exists public.compaction_archive_messages (
  id uuid primary key default gen_random_uuid(),
  archive_id uuid not null references public.compaction_archives(id) on delete restrict,
  original_message_id uuid,
  conversation_id text not null references public.conversations(id),
  position int not null,
  role text not null,
  content jsonb not null,
  message_created_at timestamptz,
  created_at timestamptz not null default now(),
  unique (archive_id, position)
);

create index if not exists compaction_archive_messages_by_archive
  on public.compaction_archive_messages (archive_id, position);

create table if not exists public.peer_notes (
  id uuid primary key default gen_random_uuid(),
  from_agent text not null references public.agents(name),
  to_agent text not null references public.agents(name),
  subject text not null default '',
  body text not null,
  status text not null default 'unread',
  created_at timestamptz not null default now(),
  read_at timestamptz
);

create index if not exists peer_notes_by_recipient_status
  on public.peer_notes (to_agent, status, created_at desc);

create index if not exists peer_notes_by_sender
  on public.peer_notes (from_agent, created_at desc);

create table if not exists public.operator_notes (
  id uuid primary key default gen_random_uuid(),
  note_key text unique,
  subject text not null default '',
  agent text not null references public.agents(name),
  created_by text not null,
  last_message_by text not null,
  status text not null default 'open',
  operator_status text not null default 'unread',
  agent_status text not null default 'read',
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  operator_read_at timestamptz,
  agent_read_at timestamptz,
  archived_at timestamptz
);

create index if not exists operator_notes_by_operator_status
  on public.operator_notes (operator_status, updated_at desc);

create index if not exists operator_notes_by_agent_status
  on public.operator_notes (agent, agent_status, updated_at desc);

create index if not exists operator_notes_by_status
  on public.operator_notes (status, updated_at desc);

create table if not exists public.operator_note_events (
  id uuid primary key default gen_random_uuid(),
  note_id uuid not null references public.operator_notes(id) on delete cascade,
  actor_id text not null,
  actor_display_name text not null,
  event_type text not null,
  content text not null default '',
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists operator_note_events_by_note
  on public.operator_note_events (note_id, created_at asc);

create index if not exists operator_note_events_by_actor
  on public.operator_note_events (actor_id, created_at desc);

create table if not exists public.operator_note_wake_receipts (
  id uuid primary key default gen_random_uuid(),
  signal_key text not null,
  note_id uuid references public.operator_notes(id) on delete cascade,
  note_event_id uuid references public.operator_note_events(id) on delete cascade,
  participant_id text not null,
  delivery_method text not null default 'runtime_native',
  source text not null default 'operator_note_wake',
  wake_priority text not null default 'quiet',
  wake_tone text not null default 'soft',
  status text not null default 'completed',
  prompt_excerpt text not null default '',
  metadata jsonb not null default '{}'::jsonb,
  attempted_at timestamptz not null default now(),
  completed_at timestamptz,
  failed_at timestamptz,
  error text
);

create unique index if not exists operator_note_wake_receipts_unique_delivery
  on public.operator_note_wake_receipts (signal_key, participant_id, delivery_method);

create index if not exists operator_note_wake_receipts_by_participant
  on public.operator_note_wake_receipts (participant_id, attempted_at desc);

create index if not exists operator_note_wake_receipts_by_note
  on public.operator_note_wake_receipts (note_id, attempted_at desc);

create table if not exists public.tool_events (
  id uuid primary key default gen_random_uuid(),
  agent text not null references public.agents(name),
  conversation_id text not null references public.conversations(id),
  turn_id uuid not null,
  round int not null default 0,
  tool_use_id text,
  tool_name text not null,
  tool_input jsonb default '{}'::jsonb,
  ok boolean not null default false,
  result_preview text,
  result_chars int not null default 0,
  created_at timestamptz not null default now()
);

create index if not exists tool_events_by_turn
  on public.tool_events (conversation_id, turn_id, created_at);

create index if not exists tool_events_by_agent
  on public.tool_events (agent, created_at desc);

create table if not exists public.model_usage_events (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  model text not null,
  agent text not null references public.agents(name),
  conversation_id text not null references public.conversations(id),
  turn_id uuid,
  source text not null default 'unknown',
  operation text not null default 'chat',
  round int,
  provider_request_id text,
  stop_reason text,
  ok boolean not null default true,
  input_tokens int not null default 0,
  output_tokens int not null default 0,
  cache_read_tokens int not null default 0,
  cache_creation_tokens int not null default 0,
  raw_usage jsonb not null default '{}'::jsonb,
  request_summary jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists model_usage_events_by_agent
  on public.model_usage_events (agent, created_at desc);

create index if not exists model_usage_events_by_conversation_turn
  on public.model_usage_events (conversation_id, turn_id, created_at);

create index if not exists model_usage_events_by_provider_model
  on public.model_usage_events (provider, model, created_at desc);

create index if not exists model_usage_events_by_source
  on public.model_usage_events (source, created_at desc);

create table if not exists public.journal_entries (
  id uuid primary key default gen_random_uuid(),
  agent text not null references public.agents(name),
  title text not null default '',
  body text not null,
  mood text,
  tags text[] default '{}',
  status text not null default 'active',
  visibility text not null default 'operator_visible',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.journal_entries
  add column if not exists status text not null default 'active';

create index if not exists journal_entries_by_agent
  on public.journal_entries (agent, created_at desc);

create index if not exists journal_entries_by_agent_status
  on public.journal_entries (agent, status, created_at desc);

create table if not exists public.source_materials (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  description text,
  bucket text not null default 'source-materials',
  storage_path text not null,
  material_type text not null default 'text',
  mime_type text,
  size_bytes int,
  tags text[] default '{}',
  source_notes text,
  status text not null default 'active',
  created_by text not null default 'operator',
  metadata jsonb not null default '{}'::jsonb,
  original_filename text,
  content_sha256 text,
  uploaded_via text,
  conversation_id text references public.conversations(id),
  turn_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (bucket, storage_path)
);

alter table public.source_materials
  add column if not exists original_filename text;

alter table public.source_materials
  add column if not exists content_sha256 text;

alter table public.source_materials
  add column if not exists uploaded_via text;

alter table public.source_materials
  add column if not exists metadata jsonb not null default '{}'::jsonb;

alter table public.source_materials
  add column if not exists conversation_id text references public.conversations(id);

alter table public.source_materials
  add column if not exists turn_id uuid;

create index if not exists source_materials_by_status
  on public.source_materials (status, created_at desc);

create index if not exists source_materials_by_tags
  on public.source_materials using gin (tags);

create index if not exists source_materials_by_metadata_surface
  on public.source_materials ((metadata->>'surface'), created_at desc);

create index if not exists source_materials_by_conversation
  on public.source_materials (conversation_id, created_at desc);

create table if not exists public.source_material_access (
  id uuid primary key default gen_random_uuid(),
  source_material_id uuid not null references public.source_materials(id) on delete cascade,
  agent text not null references public.agents(name),
  access_level text not null default 'read',
  created_at timestamptz not null default now(),
  unique (source_material_id, agent)
);

create index if not exists source_material_access_by_agent
  on public.source_material_access (agent, created_at desc);

create table if not exists public.conversation_message_attachments (
  id uuid primary key default gen_random_uuid(),
  conversation_id text not null references public.conversations(id),
  message_id uuid not null references public.conversation_messages(id) on delete cascade,
  turn_id uuid not null,
  agent text not null references public.agents(name),
  source_material_id uuid not null references public.source_materials(id) on delete restrict,
  position int not null default 0,
  created_at timestamptz not null default now(),
  unique (message_id, source_material_id)
);

create index if not exists conversation_message_attachments_by_message
  on public.conversation_message_attachments (message_id, position);

create index if not exists conversation_message_attachments_by_conversation
  on public.conversation_message_attachments (conversation_id, created_at desc);

create index if not exists conversation_message_attachments_by_agent
  on public.conversation_message_attachments (agent, created_at desc);

create table if not exists public.cafe_rooms (
  id text primary key,
  title text not null,
  status text not null default 'active',
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.cafe_participants (
  id uuid primary key default gen_random_uuid(),
  room_id text not null references public.cafe_rooms(id) on delete cascade,
  participant_id text not null,
  participant_type text not null,
  participant_adapter text not null,
  display_name text not null,
  status text not null default 'active',
  metadata jsonb not null default '{}'::jsonb,
  joined_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (room_id, participant_id)
);

create table if not exists public.cafe_messages (
  id uuid primary key default gen_random_uuid(),
  room_id text not null references public.cafe_rooms(id) on delete cascade,
  author_id text not null,
  author_type text not null,
  author_display_name text not null,
  content text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists cafe_participants_by_room
  on public.cafe_participants (room_id, status, joined_at);

create index if not exists cafe_messages_by_room_created
  on public.cafe_messages (room_id, created_at desc);

create table if not exists public.work_packets (
  id uuid primary key default gen_random_uuid(),
  packet_key text unique,
  title text not null,
  objective text not null,
  context text not null default '',
  repo text,
  base_branch text,
  working_branch text,
  owner_agent text,
  conductor text not null default 'agent:julian',
  collaborators text[] not null default '{}'::text[],
  allowed_paths text[] not null default '{}'::text[],
  allowed_tools text[] not null default '{}'::text[],
  done_criteria text[] not null default '{}'::text[],
  review_path text not null default '',
  review_rollup jsonb not null default '{"summary":"","reviewed_by":[],"aligned":[],"disagreed":[],"blocked":[],"decision_needed":"","next_step":"","created_by":"","created_at":""}'::jsonb,
  merge_authority text not null default '',
  rollback_note text not null default '',
  status text not null default 'queued',
  wake_priority text not null default 'digest_only',
  metadata jsonb not null default '{}'::jsonb,
  created_by text not null default 'operator:chris',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  closed_at timestamptz
);

create index if not exists work_packets_by_status_updated
  on public.work_packets (status, updated_at desc);

create index if not exists work_packets_by_conductor
  on public.work_packets (conductor, updated_at desc);

create index if not exists work_packets_by_owner
  on public.work_packets (owner_agent, updated_at desc);

create table if not exists public.work_packet_events (
  id uuid primary key default gen_random_uuid(),
  packet_id uuid not null references public.work_packets(id) on delete cascade,
  actor_id text not null,
  actor_display_name text not null,
  event_type text not null,
  response_state text,
  content text not null default '',
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists work_packet_events_by_packet
  on public.work_packet_events (packet_id, created_at asc);

create index if not exists work_packet_events_by_actor
  on public.work_packet_events (actor_id, created_at desc);

create table if not exists public.work_packet_wake_receipts (
  id uuid primary key default gen_random_uuid(),
  signal_key text not null,
  packet_id uuid references public.work_packets(id) on delete cascade,
  packet_event_id uuid references public.work_packet_events(id) on delete cascade,
  participant_id text not null,
  delivery_method text not null default 'runtime_native',
  source text not null default 'work_packet_signal',
  wake_priority text not null default 'digest_only',
  wake_tone text not null default 'directed',
  status text not null default 'completed',
  prompt_excerpt text not null default '',
  metadata jsonb not null default '{}'::jsonb,
  attempted_at timestamptz not null default now(),
  completed_at timestamptz,
  failed_at timestamptz,
  error text
);

create unique index if not exists work_packet_wake_receipts_unique_delivery
  on public.work_packet_wake_receipts (signal_key, participant_id, delivery_method);

create index if not exists work_packet_wake_receipts_by_participant
  on public.work_packet_wake_receipts (participant_id, attempted_at desc);

create index if not exists work_packet_wake_receipts_by_packet
  on public.work_packet_wake_receipts (packet_id, attempted_at desc);

insert into public.cafe_rooms (id, title, metadata)
values ('cafe-main', 'Cafe', '{"working_name": "Cafe", "mvp": true}'::jsonb)
on conflict (id) do update
set title = excluded.title,
    metadata = public.cafe_rooms.metadata || excluded.metadata,
    updated_at = now();

insert into public.cafe_participants (
  room_id,
  participant_id,
  participant_type,
  participant_adapter,
  display_name,
  metadata
)
values
  ('cafe-main', 'operator:chris', 'operator', 'operator_browser', 'Chris', '{}'::jsonb),
  ('cafe-main', 'agent:soren', 'agent', 'runtime_native', 'Soren', '{"agent": "soren"}'::jsonb),
  ('cafe-main', 'agent:varro', 'agent', 'runtime_native', 'Varro', '{"agent": "varro"}'::jsonb),
  ('cafe-main', 'agent:julian', 'external_agent', 'codex_local', 'Julian', '{"agent": "julian", "adapter_status": "planned"}'::jsonb),
  ('cafe-main', 'agent:cael', 'external_agent', 'codex_local', 'Cael', '{"agent": "cael", "adapter_status": "planned"}'::jsonb)
on conflict (room_id, participant_id) do update
set participant_type = excluded.participant_type,
    participant_adapter = excluded.participant_adapter,
    display_name = excluded.display_name,
    status = 'active',
    metadata = public.cafe_participants.metadata || excluded.metadata,
    updated_at = now();

insert into public.agent_capabilities
  (agent, surface, access_level, default_bias, requires_operator_approval, notify_operator, max_actions_per_moment, quiet_mode, notes)
select agent.name,
       'work_packets',
       'write',
       'invitations, not assignments',
       false,
       'audit_only',
       null::int,
       false,
       'Agents may read packets, comment, pass, defer, ask questions, or place holds. No GitHub branch/PR authority in MVP.'
from public.agents agent
where agent.name in ('soren', 'varro')
on conflict (agent, surface) do update
set access_level = excluded.access_level,
    default_bias = excluded.default_bias,
    requires_operator_approval = excluded.requires_operator_approval,
    notify_operator = excluded.notify_operator,
    max_actions_per_moment = excluded.max_actions_per_moment,
    quiet_mode = excluded.quiet_mode,
    notes = excluded.notes,
    updated_at = now();

insert into public.agent_wake_appointment_policies (agent)
select agent.name
from public.agents agent
where agent.name in ('soren', 'varro')
on conflict (agent) do nothing;

insert into public.agent_capabilities
  (agent, surface, access_level, default_bias, requires_operator_approval, notify_operator, max_actions_per_moment, quiet_mode, notes)
select agent.name,
       'wake_appointments',
       'off',
       'agent-authored, operator-enabled',
       false,
       'audit_only',
       null::int,
       false,
       'One deliberate, self-authored wake appointment at a time. Quiet-time interruption remains Operator-controlled.'
from public.agents agent
where agent.name in ('soren', 'varro')
on conflict (agent, surface) do update
set default_bias = excluded.default_bias,
    requires_operator_approval = excluded.requires_operator_approval,
    notify_operator = excluded.notify_operator,
    max_actions_per_moment = excluded.max_actions_per_moment,
    quiet_mode = excluded.quiet_mode,
    notes = excluded.notes,
    updated_at = now();

alter table public.agents enable row level security;
alter table public.conversations enable row level security;
alter table public.conversation_messages enable row level security;
alter table public.memories enable row level security;
alter table public.relationships enable row level security;
alter table public.restoration_profiles enable row level security;
alter table public.compaction_proposals enable row level security;
alter table public.compaction_proposal_revisions enable row level security;
alter table public.compaction_archives enable row level security;
alter table public.compaction_archive_messages enable row level security;
alter table public.peer_notes enable row level security;
alter table public.operator_notes enable row level security;
alter table public.operator_note_events enable row level security;
alter table public.operator_note_wake_receipts enable row level security;
alter table public.tool_events enable row level security;
alter table public.model_usage_events enable row level security;
alter table public.journal_entries enable row level security;
alter table public.source_materials enable row level security;
alter table public.source_material_access enable row level security;
alter table public.conversation_message_attachments enable row level security;
alter table public.runtime_settings enable row level security;
alter table public.free_moment_runs enable row level security;
alter table public.free_moment_run_events enable row level security;
alter table public.free_moment_scheduler_events enable row level security;
alter table public.runtime_turn_runs enable row level security;
alter table public.runtime_turn_events enable row level security;
alter table public.agent_wake_appointment_policies enable row level security;
alter table public.agent_wake_appointments enable row level security;
alter table public.agent_wake_appointment_events enable row level security;
alter table public.agent_capabilities enable row level security;
alter table public.cafe_rooms enable row level security;
alter table public.cafe_participants enable row level security;
alter table public.cafe_messages enable row level security;
alter table public.work_packets enable row level security;
alter table public.work_packet_events enable row level security;
alter table public.work_packet_wake_receipts enable row level security;

-- Data API posture: the runtime accesses public tables server-side as
-- service_role. Browser roles receive no implicit table or sequence access;
-- any future browser-facing feature must add its own least-privilege grant and
-- reviewed RLS policy in the same migration.
revoke all privileges on all tables in schema public
  from anon, authenticated, service_role;

grant select, insert, update, delete on all tables in schema public
  to service_role;

revoke all privileges on all sequences in schema public
  from anon, authenticated, service_role;

grant usage, select on all sequences in schema public
  to service_role;

alter default privileges for role postgres in schema public
  revoke all on tables from anon, authenticated, service_role;

alter default privileges for role postgres in schema public
  revoke all on sequences from anon, authenticated, service_role;

-- Room Refresh writes are transactional: live proposal edits retain every
-- revision, and a checkpoint is only appended after its archive still matches
-- the active conversation boundary.
create or replace function public.revise_compaction_proposal(
  p_proposal_id uuid,
  p_agent text,
  p_proposal text default null,
  p_agent_notes text default null,
  p_status text default null,
  p_change_reason text default null
)
returns table (
  id uuid, agent text, conversation_id text, proposal text, source_summary jsonb,
  status text, agent_notes text, created_at timestamptz, updated_at timestamptz,
  revision_number int
)
language plpgsql
as $$
declare
  v_existing public.compaction_proposals%rowtype;
  v_revision_number int;
begin
  select * into v_existing
  from public.compaction_proposals as proposal_row
  where proposal_row.id = p_proposal_id and proposal_row.agent = p_agent
  for update;
  if not found then
    raise exception 'No matching active-Agent Room Note found.';
  end if;

  update public.compaction_proposals as proposal_row
  set
    proposal = coalesce(p_proposal, v_existing.proposal),
    agent_notes = coalesce(p_agent_notes, v_existing.agent_notes),
    status = coalesce(p_status, v_existing.status),
    updated_at = now()
  where proposal_row.id = p_proposal_id
  returning * into v_existing;

  select coalesce(max(revision_row.revision_number), 0) + 1 into v_revision_number
  from public.compaction_proposal_revisions as revision_row where revision_row.proposal_id = p_proposal_id;

  insert into public.compaction_proposal_revisions
    (proposal_id, agent, revision_number, proposal, agent_notes, status, change_reason)
  values
    (v_existing.id, v_existing.agent, v_revision_number, v_existing.proposal,
     v_existing.agent_notes, v_existing.status,
     coalesce(p_change_reason, 'Agent revised the Room Note.'));

  return query select v_existing.id, v_existing.agent, v_existing.conversation_id,
    v_existing.proposal, v_existing.source_summary, v_existing.status,
    v_existing.agent_notes, v_existing.created_at, v_existing.updated_at,
    v_revision_number;
end;
$$;

create or replace function public.finalize_compaction_archive(
  p_archive_id uuid,
  p_agent text,
  p_conversation_id text,
  p_proposal_id uuid,
  p_checkpoint_id uuid,
  p_checkpoint_content text,
  p_require_agent_approval boolean default false
)
returns table (
  checkpoint_message_id uuid, checkpoint_position int, compaction_count int,
  archive_status text
)
language plpgsql
as $$
declare
  v_archive public.compaction_archives%rowtype;
  v_proposal public.compaction_proposals%rowtype;
  v_current_max_position int;
  v_archived_count int;
  v_archived_end_position int;
  v_next_compaction_count int;
  v_next_proposal_revision int;
begin
  perform 1 from public.conversations as conversation_row
  where conversation_row.id = p_conversation_id and conversation_row.agent = p_agent for update;
  if not found then raise exception 'Room Refresh conversation is unavailable.'; end if;

  select * into v_archive from public.compaction_archives as archive_row
  where archive_row.id = p_archive_id and archive_row.agent = p_agent and archive_row.conversation_id = p_conversation_id
  for update;
  if not found then raise exception 'Room Refresh archive is unavailable.'; end if;
  if v_archive.archive_status <> 'ready' then
    raise exception 'Room Refresh archive is not ready (status: %).', v_archive.archive_status;
  end if;

  select count(*), coalesce(max(position), -1)
  into v_archived_count, v_archived_end_position
  from public.compaction_archive_messages as archived_message where archived_message.archive_id = p_archive_id;
  if v_archived_count <> v_archive.message_count
     or v_archived_end_position is distinct from coalesce(v_archive.source_end_position, -1) then
    raise exception 'Room Refresh archive integrity check failed.';
  end if;

  if p_proposal_id is not null then
    select * into v_proposal from public.compaction_proposals as proposal_row
    where proposal_row.id = p_proposal_id and proposal_row.agent = p_agent and proposal_row.conversation_id = p_conversation_id
    for update;
    if not found then raise exception 'Room Refresh proposal is unavailable.'; end if;
    if p_require_agent_approval and v_proposal.status <> 'agent_approved' then
      raise exception 'Room Refresh requires an agent-approved Room Note.';
    end if;
  end if;

  select coalesce(max(position), -1) into v_current_max_position
  from public.conversation_messages as message_row where message_row.conversation_id = p_conversation_id;
  if v_current_max_position is distinct from coalesce(v_archive.source_end_position, -1) then
    raise exception 'Room Refresh source window changed after archive; create a fresh Room Review.';
  end if;

  insert into public.conversation_messages
    (id, conversation_id, position, role, source, content)
  values
    (p_checkpoint_id, p_conversation_id, v_current_max_position + 1, 'assistant', 'room_refresh', to_jsonb(p_checkpoint_content));

  update public.compaction_archives as archive_row set
    checkpoint_message_id = p_checkpoint_id,
    archive_status = 'completed', completed_at = now(), failure_reason = null,
    orientation_status = case when p_require_agent_approval then 'pending' else 'not_requested' end
  where archive_row.id = p_archive_id;

  if p_proposal_id is not null then
    update public.compaction_proposals as proposal_row set status = 'room_refreshed', updated_at = now()
    where proposal_row.id = p_proposal_id;
    select coalesce(max(revision_row.revision_number), 0) + 1 into v_next_proposal_revision
    from public.compaction_proposal_revisions as revision_row where revision_row.proposal_id = p_proposal_id;
    insert into public.compaction_proposal_revisions
      (proposal_id, agent, revision_number, proposal, agent_notes, status, change_reason)
    values
      (v_proposal.id, v_proposal.agent, v_next_proposal_revision, v_proposal.proposal,
       v_proposal.agent_notes, 'room_refreshed', case when p_require_agent_approval
         then 'Agent sent the approved Room Refresh.' else 'Operator sent the reviewed Room Refresh.' end);
  end if;

  update public.conversations as conversation_row set compaction_count = coalesce(conversation_row.compaction_count, 0) + 1,
    updated_at = now() where conversation_row.id = p_conversation_id
  returning conversation_row.compaction_count into v_next_compaction_count;
  return query select p_checkpoint_id, v_current_max_position + 1,
    v_next_compaction_count, 'completed'::text;
end;
$$;

revoke all on function public.revise_compaction_proposal(uuid, text, text, text, text, text) from public;
grant execute on function public.revise_compaction_proposal(uuid, text, text, text, text, text) to service_role;
revoke all on function public.finalize_compaction_archive(uuid, text, text, uuid, uuid, text, boolean) from public;
grant execute on function public.finalize_compaction_archive(uuid, text, text, uuid, uuid, text, boolean) to service_role;
