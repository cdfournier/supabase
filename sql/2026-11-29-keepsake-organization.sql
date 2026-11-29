-- Apply after 2026-11-29-keepsake-images.sql. Disable the keepsakes
-- capability for rollback while preserving collections and sharing decisions.
create unique index if not exists keepsake_assets_owner_id
  on public.keepsake_assets (owner_principal_id, id);

create table if not exists public.keepsake_shares (
  asset_id uuid not null,
  grantor_principal_id text not null,
  recipient_principal_id text not null check (recipient_principal_id in ('agent:soren', 'agent:varro')),
  permission text not null default 'view' check (permission = 'view'),
  granted_at timestamptz not null default now(),
  revoked_at timestamptz,
  primary key (asset_id, recipient_principal_id),
  foreign key (grantor_principal_id, asset_id) references public.keepsake_assets (owner_principal_id, id) on delete cascade,
  check (grantor_principal_id <> recipient_principal_id)
);

create index if not exists keepsake_shares_by_recipient on public.keepsake_shares
  (recipient_principal_id, asset_id) where revoked_at is null;

create table if not exists public.keepsake_collections (
  id uuid primary key default gen_random_uuid(),
  owner_principal_id text not null check (owner_principal_id in ('agent:soren', 'agent:varro')),
  name text not null check (char_length(name) between 1 and 80 and name = btrim(name)),
  name_key text generated always as (lower(name)) stored,
  created_at timestamptz not null default now(),
  unique (owner_principal_id, name_key),
  unique (owner_principal_id, id)
);

create table if not exists public.keepsake_collection_memberships (
  owner_principal_id text not null,
  collection_id uuid not null,
  asset_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (collection_id, asset_id),
  foreign key (owner_principal_id, collection_id) references public.keepsake_collections (owner_principal_id, id) on delete cascade,
  foreign key (owner_principal_id, asset_id) references public.keepsake_assets (owner_principal_id, id) on delete cascade
);

create index if not exists keepsake_collection_memberships_by_asset
  on public.keepsake_collection_memberships (asset_id);

alter table public.keepsake_shares enable row level security;
alter table public.keepsake_collections enable row level security;
alter table public.keepsake_collection_memberships enable row level security;
revoke all on table public.keepsake_shares, public.keepsake_collections, public.keepsake_collection_memberships
  from public, anon, authenticated, service_role;
grant select, insert, update on table public.keepsake_shares to service_role;
grant select, insert on table public.keepsake_collections to service_role;
grant select, insert, delete on table public.keepsake_collection_memberships to service_role;

create or replace function public.keepsake_set_collection_membership(
  p_owner text, p_asset_id uuid, p_name text, p_add boolean
)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_collection_id uuid;
begin
  perform 1 from public.keepsake_assets
  where owner_principal_id = p_owner and id = p_asset_id and status in ('active', 'archived');
  if not found then
    raise exception 'No owned keepsake was found.';
  end if;

  if p_add then
    insert into public.keepsake_collections (owner_principal_id, name)
    values (p_owner, p_name) on conflict (owner_principal_id, name_key) do nothing;
  end if;

  select id into v_collection_id from public.keepsake_collections
  where owner_principal_id = p_owner and name_key = lower(p_name);

  if p_add then
    insert into public.keepsake_collection_memberships (owner_principal_id, collection_id, asset_id)
    values (p_owner, v_collection_id, p_asset_id) on conflict (collection_id, asset_id) do nothing;
  else
    delete from public.keepsake_collection_memberships
    where collection_id = v_collection_id and asset_id = p_asset_id and owner_principal_id = p_owner;
  end if;
end;
$$;

create or replace function public.keepsake_search(
  p_viewer text, p_shared boolean, p_include_archived boolean, p_query text, p_tag text, p_shelf text,
  p_collection text, p_offset int, p_limit int
)
returns table (asset jsonb, collections text[])
language sql stable
set search_path = ''
as $$
  select to_jsonb(a) - 'storage_path' - 'search_document',
    case when p_shared then '{}'::text[] else array(
      select c.name
      from public.keepsake_collection_memberships m
      join public.keepsake_collections c on c.id = m.collection_id
      where m.asset_id = a.id and m.owner_principal_id = p_viewer
      order by c.name_key
    ) end
  from public.keepsake_assets a
  where
    (
      (not p_shared and a.owner_principal_id = p_viewer
        and (a.status = 'active' or (p_include_archived and a.status = 'archived')))
      or (p_shared and a.status = 'active' and exists (
        select 1 from public.keepsake_shares s
        where s.asset_id = a.id and s.recipient_principal_id = p_viewer and s.revoked_at is null
      ))
    )
    and (p_shelf is null or a.shelf = p_shelf)
    and (p_tag = '' or p_tag = any(a.tags))
    and (p_collection = '' or (not p_shared and exists (
      select 1 from public.keepsake_collection_memberships m
      join public.keepsake_collections c on c.id = m.collection_id
      where m.asset_id = a.id and m.owner_principal_id = p_viewer and c.name_key = lower(p_collection)
    )))
    and (p_query = '' or a.search_document @@ plainto_tsquery('simple'::regconfig, p_query)
      or (not p_shared and exists (
        select 1 from public.keepsake_collection_memberships m
        join public.keepsake_collections c on c.id = m.collection_id
        where m.asset_id = a.id and m.owner_principal_id = p_viewer
          and to_tsvector('simple'::regconfig, c.name) @@ plainto_tsquery('simple'::regconfig, p_query)
      )))
  order by a.saved_at desc, a.id
  offset greatest(0, p_offset)
  limit least(16, greatest(1, p_limit));
$$;

revoke all on function public.keepsake_set_collection_membership(text, uuid, text, boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.keepsake_set_collection_membership(text, uuid, text, boolean) to service_role;
revoke all on function public.keepsake_search(text, boolean, boolean, text, text, text, text, int, int)
  from public, anon, authenticated, service_role;
grant execute on function public.keepsake_search(text, boolean, boolean, text, text, text, text, int, int) to service_role;

create table if not exists public.keepsake_chat_copies (
  id uuid primary key default gen_random_uuid(),
  asset_id uuid not null,
  conversation_id text not null references public.conversations(id),
  turn_id uuid not null,
  agent text not null references public.agents(name) check (agent in ('soren', 'varro')),
  title text not null check (char_length(title) between 1 and 240),
  mime_type text not null,
  size_bytes int not null check (size_bytes between 1 and 4194304),
  content_sha256 text not null check (content_sha256 ~ '^[a-f0-9]{64}$'),
  created_at timestamptz not null default now(),
  ready_at timestamptz,
  unique (turn_id, asset_id),
  check (conversation_id = agent || '-main')
);

alter table public.keepsake_chat_copies enable row level security;
revoke all on table public.keepsake_chat_copies from public, anon, authenticated, service_role;
grant select, insert, update on table public.keepsake_chat_copies to service_role;

alter table public.keepsake_assets drop constraint if exists keepsake_assets_status_check;
alter table public.keepsake_assets add constraint keepsake_assets_status_check
  check (status in ('copying', 'active', 'archived', 'deleting'));
grant delete on public.keepsake_assets to service_role;

create or replace function public.record_keepsake_state_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.status is distinct from new.status and new.status <> 'deleting' then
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

alter table public.keepsake_assets add column if not exists updated_at timestamptz not null default now();

create or replace function public.touch_keepsake_updated_at()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.updated_at = now();
  return new;
end;
$$;
revoke all on function public.touch_keepsake_updated_at() from public, anon, authenticated;
drop trigger if exists keepsake_updated_at on public.keepsake_assets;
create trigger keepsake_updated_at before update on public.keepsake_assets
for each row execute function public.touch_keepsake_updated_at();
