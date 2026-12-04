-- Apply after 2026-11-29-keepsake-preview-media.sql.
-- Rollback: keep the widened allowlists so saved text assets remain readable.
begin;

alter table public.keepsake_assets drop constraint if exists keepsake_assets_mime_type_check;
alter table public.keepsake_assets add constraint keepsake_assets_mime_type_check check (mime_type in (
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/markdown', 'text/plain', 'text/csv', 'application/json'
));
alter table public.keepsake_assets drop constraint if exists keepsake_assets_media_metadata_check;
alter table public.keepsake_assets add constraint keepsake_assets_media_metadata_check check (
  (mime_type like 'image/%' and width is not null and height is not null and page_count is null)
  or (mime_type = 'application/pdf' and width is null and height is null and page_count > 0 and page_count is not null)
  or (mime_type in ('application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'text/markdown', 'text/plain', 'text/csv', 'application/json')
      and width is null and height is null and page_count is null)
);

update storage.buckets set allowed_mime_types = array[
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/markdown', 'text/plain', 'text/csv', 'application/json'
] where id = 'keepsakes';

commit;
