-- Cover to Cover — Deduplication Protection, Audit View & Large-File Readiness Migration
-- Date: 2026-12-20
-- NOTE: Non-destructive migration. Does NOT delete any existing user records or files.
-- Apply via Supabase CLI (`supabase db push`) or Supabase SQL Editor.

-- 1. Normalized filename & logical destination columns for accurate dedup checks
alter table public.study_files
  add column if not exists norm_name text;

alter table public.study_files
  add column if not exists logical_dest_key text
  generated always as (
    case
      when unit_id is not null and topic_id is not null then 'unit:' || unit_id || '|topic:' || topic_id
      when unit_id is not null then 'unit:' || unit_id || '|topic:__none__'
      else 'lib:unsorted'
    end
  ) stored;

-- Backfill norm_name safely where null
update public.study_files
set norm_name = lower(trim(regexp_replace(name, '\s+', ' ', 'g')))
where norm_name is null and name is not null;

-- 2. Read-only duplicate audit view so owners can inspect any existing duplicates BEFORE merging
create or replace view public.study_files_duplicate_audit
with (security_invoker = true) as
select
  user_id,
  logical_dest_key,
  lower(sha256) as sha256,
  count(*) as copy_count,
  array_agg(id order by coalesce(pos_updated_at, 0) desc, updated_at desc) as file_ids,
  array_agg(name order by coalesce(pos_updated_at, 0) desc, updated_at desc) as names
from public.study_files
where deleted_at is null
  and sha256 is not null
  and length(sha256) = 64
group by user_id, logical_dest_key, lower(sha256)
having count(*) > 1;

-- 3. Helpful index for fast SHA-256 content reuse lookups across units (cross-unit reuse allowed!)
create index if not exists idx_study_files_user_sha256
  on public.study_files (user_id, lower(sha256))
  where deleted_at is null and sha256 is not null;

create index if not exists idx_study_files_user_dest
  on public.study_files (user_id, logical_dest_key)
  where deleted_at is null;

-- 4. Duplicate-prevention unique index (ONLY safe to enable AFTER merging existing duplicates!)
-- Wrapped in a conditional check so migration never fails destructively on pre-existing duplicates.
do $$
begin
  if not exists (
    select 1 from public.study_files
    where deleted_at is null and sha256 is not null and length(sha256) = 64
    group by user_id, logical_dest_key, lower(sha256)
    having count(*) > 1
  ) then
    create unique index if not exists uq_study_files_user_dest_sha256
      on public.study_files (user_id, logical_dest_key, lower(sha256))
      where deleted_at is null and sha256 is not null and length(sha256) = 64;
  else
    raise notice 'Skipped uq_study_files_user_dest_sha256 because duplicate rows exist. Inspect public.study_files_duplicate_audit and merge safely first.';
  end if;
end $$;

-- 5. Large-file upload note (1 GB support):
-- Supabase FREE plan enforces a hard 50 MiB (52,428,800 bytes) server-side Storage limit.
-- Only after upgrading the Supabase project to Pro+ and raising the global Storage limit
-- in Dashboard -> Storage -> Settings, uncomment the block below to raise bucket & CHECK limits to 1 GiB:
--
-- update storage.buckets set file_size_limit = 1073741824 where id = 'study-docs';
-- alter table public.study_files drop constraint if exists chk_study_files_cloud_path_and_limit;
-- alter table public.study_files add constraint chk_study_files_cloud_path_and_limit check (
--   storage_path is null or (
--     size_bytes >= 0
--     and size_bytes <= 1073741824
--     and storage_path like (user_id::text || '/%')
--     and position('..' in storage_path) = 0
--   )
-- );

-- 6. Ensure idempotent file upsert metadata visibility for authenticated users
grant select on public.study_files_duplicate_audit to authenticated;
