-- Apply after the image and organization migrations.
-- Rollback: disable keepsakes to preserve all asset bytes and receipts.
update storage.buckets set allowed_mime_types = array[
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
] where id = 'keepsakes';

alter table public.keepsake_assets
  add column if not exists source_key text,
  add column if not exists page_count int,
  alter column source_material_id drop not null,
  alter column width drop not null,
  alter column height drop not null;

update public.keepsake_assets
  set source_key = 'source_material:' || source_material_id::text
  where source_key is null;

alter table public.keepsake_assets alter column source_key set not null;
create unique index if not exists keepsake_assets_owner_source
  on public.keepsake_assets (owner_principal_id, source_key);

alter table public.keepsake_assets drop constraint if exists keepsake_assets_mime_type_check;
alter table public.keepsake_assets add constraint keepsake_assets_mime_type_check check (mime_type in (
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
));
alter table public.keepsake_assets drop constraint if exists keepsake_assets_media_metadata_check;
alter table public.keepsake_assets add constraint keepsake_assets_media_metadata_check check (
  (mime_type like 'image/%' and width is not null and height is not null and page_count is null)
  or (mime_type = 'application/pdf' and width is null and height is null and page_count > 0 and page_count is not null)
  or (mime_type = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      and width is null and height is null and page_count is null)
);
