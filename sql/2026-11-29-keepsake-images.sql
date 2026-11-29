-- First Keepsake slice: private images deliberately saved by their Agent.
-- Rollback: switch the Agent's keepsakes capability off. Preserve rows and
-- Storage objects so saved images survive a runtime downgrade.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('keepsakes', 'keepsakes', false, 4194304, array['image/jpeg', 'image/png', 'image/gif', 'image/webp'])
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit;

-- Keep the bucket server-only even if this project has a broader permissive
-- Storage policy for browser clients.
drop policy if exists keepsakes_server_only on storage.objects;
create policy keepsakes_server_only on storage.objects as restrictive
  for all to anon, authenticated
  using (bucket_id <> 'keepsakes') with check (bucket_id <> 'keepsakes');

create table if not exists public.keepsake_assets (
  id uuid primary key default gen_random_uuid(),
  owner_principal_id text not null check (owner_principal_id in ('agent:soren', 'agent:varro')),
  creator_principal_id text not null check (creator_principal_id = owner_principal_id),
  storage_path text not null unique,
  original_filename text,
  mime_type text not null check (mime_type in ('image/jpeg', 'image/png', 'image/gif', 'image/webp')),
  size_bytes int not null check (size_bytes between 1 and 4194304),
  width int not null check (width between 1 and 4096),
  height int not null check (height between 1 and 4096),
  content_sha256 text not null check (content_sha256 ~ '^[a-f0-9]{64}$'),
  -- Keep the saved provenance even if the original attachment is later removed.
  source_material_id uuid not null,
  provenance jsonb not null check (jsonb_typeof(provenance) = 'object'),
  caption text not null check (char_length(caption) between 1 and 240),
  description text not null default '' check (char_length(description) <= 1600),
  memory_note text not null default '' check (char_length(memory_note) <= 1600),
  shelf text not null check (shelf in ('near_term', 'keepsakes')),
  tags text[] not null default '{}' check (cardinality(tags) <= 12),
  status text not null default 'copying' check (status in ('copying', 'active', 'archived')),
  created_at timestamptz not null default now(),
  saved_at timestamptz,
  archived_at timestamptz,
  search_document tsvector generated always as (
    to_tsvector('simple'::regconfig,
      caption || ' ' || description || ' ' || memory_note || ' ' || coalesce(provenance->>'title', ''))
  ) stored,
  unique (owner_principal_id, source_material_id),
  check ((status = 'copying') = (saved_at is null)),
  check ((status = 'archived') = (archived_at is not null))
);

create index if not exists keepsake_assets_by_owner on public.keepsake_assets
  (owner_principal_id, saved_at desc, id) where status <> 'copying';
create index if not exists keepsake_assets_search on public.keepsake_assets using gin (search_document);

create table if not exists public.keepsake_asset_events (
  id uuid primary key default gen_random_uuid(),
  asset_id uuid not null references public.keepsake_assets(id) on delete cascade,
  event_type text not null check (event_type in ('saved', 'archived', 'restored')),
  created_at timestamptz not null default now()
);

create index if not exists keepsake_asset_events_by_asset on public.keepsake_asset_events
  (asset_id, created_at desc);

alter table public.keepsake_assets enable row level security;
alter table public.keepsake_asset_events enable row level security;
revoke all on table public.keepsake_assets, public.keepsake_asset_events
  from public, anon, authenticated, service_role;
grant select, insert, update on table public.keepsake_assets to service_role;
grant insert on table public.keepsake_asset_events to service_role;

create or replace function public.record_keepsake_state_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.status is distinct from new.status then
    insert into public.keepsake_asset_events (asset_id, event_type)
    values (new.id, case
      when old.status = 'copying' and new.status = 'active' then 'saved'
      when old.status = 'active' and new.status = 'archived' then 'archived'
      when old.status = 'archived' and new.status = 'active' then 'restored'
    end);
  end if;
  return new;
end;
$$;
revoke all on function public.record_keepsake_state_change() from public, anon, authenticated;
drop trigger if exists keepsake_state_receipt on public.keepsake_assets;
create trigger keepsake_state_receipt
after update of status on public.keepsake_assets
for each row execute function public.record_keepsake_state_change();

insert into public.agent_capabilities (agent, surface, access_level, notes)
select name, 'keepsakes', 'off', 'Private Agent-owned keepsake assets. Explicitly enabled per Agent.'
from public.agents where name in ('soren', 'varro')
on conflict (agent, surface) do nothing;
