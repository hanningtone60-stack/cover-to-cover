-- Cover to Cover — Revised Supabase Production Schema (v2)
-- Safe for both initial provisioning and repeatable idempotent migrations on PostgreSQL 15+ (Supabase).
-- Preserves local-first sync semantics, Supabase Auth (auth.users), strict cross-user isolation,
-- private 50 MB Storage, and free mailto:covertocover.support@gmail.com support posture.

create extension if not exists pgcrypto;

-- Shared trigger: always stamp server_updated_at using server clock for skew-free delta pulls
create or replace function public.ctc_touch_server_updated_at()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  new.server_updated_at := clock_timestamp();
  return new;
end;
$$;

-- 1. User settings & profile state
create table if not exists public.user_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default '',
  email text not null default '',
  avatar_url text not null default '',
  dwell_min integer not null default 15 check (dwell_min between 15 and 180),
  sound text not null default 'system',
  vibrate text not null default 'default',
  snooze_min integer not null default 5 check (snooze_min between 1 and 60),
  theme text not null default 'hunter',
  last_file_id text,
  sample_cleared boolean not null default false,
  onboarding_completed boolean not null default false,
  storage_provider text not null default 'supabase' check (storage_provider in ('supabase', 'google_drive')),
  subscription_tier text not null default 'free' check (subscription_tier in ('free', 'premium')),
  storage_quota_bytes bigint not null default 1073741824 check (storage_quota_bytes >= 0),
  updated_at timestamptz not null default now(),
  server_updated_at timestamptz not null default now()
);

-- 2. Study units
create table if not exists public.units (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  color text not null,
  semester text not null default '',
  keywords text[] not null default '{}',
  note text not null default '',
  last_device_id text,
  updated_at timestamptz not null default now(),
  server_updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

-- 3. External links inside units
create table if not exists public.unit_links (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  unit_id text not null,
  title text not null,
  url text not null,
  last_device_id text,
  updated_at timestamptz not null default now(),
  server_updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

-- 4. Topics (per-device monotonic counters + migrated baseline prevent LWW count loss)
create table if not exists public.topics (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  unit_id text not null,
  name text not null,
  subtopics jsonb not null default '[]'::jsonb,
  note text not null default '',
  objectives jsonb not null default '[]'::jsonb,
  reads integer not null default 0 check (reads >= 0),
  base_reads integer not null default 0 check (base_reads >= 0),
  device_counts jsonb not null default '{}'::jsonb, -- { "<device_id>": <delta_sum> }
  last_read_at bigint,
  last_device_id text,
  updated_at timestamptz not null default now(),
  server_updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

-- Unique offline reading events for idempotent multi-device deduplication
create table if not exists public.topic_read_events (
  event_id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  topic_id text not null,
  device_id text not null,
  delta integer not null default 1,
  occurred_at bigint not null,
  created_at timestamptz not null default now()
);

-- 5. Study file metadata, reading progress, and optional <= 50 MB cloud object reference
create table if not exists public.study_files (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  unit_id text,
  topic_id text,
  name text not null,
  size_bytes bigint not null default 0 check (size_bytes >= 0),
  mime_type text not null default '',
  sha256 text,
  storage_path text, -- null when local-only (>50 MB or not user-uploaded)
  drive_file_id text,
  storage_provider text not null default 'supabase' check (storage_provider in ('supabase', 'google_drive')),
  pos jsonb,
  bookmarks jsonb not null default '[]'::jsonb,
  toc_meta jsonb,
  progress_ms integer not null default 0,
  pos_updated_at timestamptz,
  last_modified_ms bigint,
  last_device_id text,
  updated_at timestamptz not null default now(),
  server_updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

-- 6. PDF annotations per document (set-union + deleted_ids tombstones)
create table if not exists public.file_annotations (
  file_id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  pages jsonb not null default '{}'::jsonb,
  deleted_ids jsonb not null default '[]'::jsonb,
  rev integer not null default 1,
  last_device_id text,
  updated_at timestamptz not null default now(),
  server_updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

-- 7. Reminders & alarms
create table if not exists public.reminders (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  when_ms bigint not null,
  repeat text not null default 'none',
  kind text not null default 'reminder',
  unit_id text,
  smart boolean not null default false,
  enabled boolean not null default true,
  days smallint[],
  interval_days smallint,
  snooze_until_ms bigint default 0,
  sound text not null default 'inherit',
  vibrate text not null default 'default',
  snooze_min integer not null default 5 check (snooze_min between 1 and 60),
  last_fired_due_ms bigint,
  last_device_id text,
  updated_at timestamptz not null default now(),
  server_updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

-- 8. Optional owner-readable support record table (app uses free mailto:covertocover.support@gmail.com; no anonymous insert allowed)
create table if not exists public.support_tickets (
  id uuid primary key default gen_random_uuid(),
  submission_id text not null unique,
  user_id uuid references auth.users(id) on delete set null,
  reply_email text default '',
  subject text not null check (char_length(subject) between 1 and 200),
  message text not null check (char_length(message) between 1 and 8000),
  recipient text not null default 'covertocover.support@gmail.com',
  diagnostics jsonb,
  attachment jsonb,
  status text not null default 'submitted',
  created_at timestamptz not null default now()
);

-- ============================================================================
-- Non-destructive additive migrations for pre-existing tables
-- ============================================================================
alter table public.user_profiles add column if not exists sound text not null default 'system';
alter table public.user_profiles add column if not exists vibrate text not null default 'default';
alter table public.user_profiles add column if not exists snooze_min integer not null default 5;
alter table public.user_profiles add column if not exists theme text not null default 'hunter';
alter table public.user_profiles add column if not exists last_file_id text;
alter table public.user_profiles add column if not exists sample_cleared boolean not null default false;
alter table public.user_profiles add column if not exists updated_at timestamptz not null default now();
alter table public.user_profiles add column if not exists server_updated_at timestamptz not null default now();

alter table public.units add column if not exists semester text not null default '';
alter table public.units add column if not exists keywords text[] not null default '{}';
alter table public.units add column if not exists note text not null default '';
alter table public.units add column if not exists last_device_id text;
alter table public.units add column if not exists updated_at timestamptz not null default now();
alter table public.units add column if not exists server_updated_at timestamptz not null default now();
alter table public.units add column if not exists deleted_at timestamptz;

alter table public.unit_links add column if not exists last_device_id text;
alter table public.unit_links add column if not exists updated_at timestamptz not null default now();
alter table public.unit_links add column if not exists server_updated_at timestamptz not null default now();
alter table public.unit_links add column if not exists deleted_at timestamptz;

alter table public.topics add column if not exists subtopics jsonb not null default '[]'::jsonb;
alter table public.topics add column if not exists reads integer not null default 0;
alter table public.topics add column if not exists base_reads integer not null default 0;
alter table public.topics add column if not exists device_counts jsonb not null default '{}'::jsonb;
alter table public.topics add column if not exists last_read_at bigint;
alter table public.topics add column if not exists last_device_id text;
alter table public.topics add column if not exists updated_at timestamptz not null default now();
alter table public.topics add column if not exists server_updated_at timestamptz not null default now();
alter table public.topics add column if not exists deleted_at timestamptz;

alter table public.study_files add column if not exists sha256 text;
alter table public.study_files add column if not exists storage_path text;
alter table public.study_files add column if not exists pos jsonb;
alter table public.study_files add column if not exists progress_ms integer not null default 0;
alter table public.study_files add column if not exists pos_updated_at timestamptz;
alter table public.study_files add column if not exists last_modified_ms bigint;
alter table public.study_files add column if not exists last_device_id text;
alter table public.study_files add column if not exists updated_at timestamptz not null default now();
alter table public.study_files add column if not exists server_updated_at timestamptz not null default now();
alter table public.study_files add column if not exists deleted_at timestamptz;

alter table public.file_annotations add column if not exists deleted_ids jsonb not null default '[]'::jsonb;
alter table public.file_annotations add column if not exists rev integer not null default 1;
alter table public.file_annotations add column if not exists last_device_id text;
alter table public.file_annotations add column if not exists updated_at timestamptz not null default now();
alter table public.file_annotations add column if not exists server_updated_at timestamptz not null default now();
alter table public.file_annotations add column if not exists deleted_at timestamptz;

alter table public.reminders add column if not exists smart boolean not null default false;
alter table public.reminders add column if not exists enabled boolean not null default true;
alter table public.reminders add column if not exists days smallint[];
alter table public.reminders add column if not exists interval_days smallint;
alter table public.reminders add column if not exists snooze_until_ms bigint default 0;
alter table public.reminders add column if not exists sound text not null default 'inherit';
alter table public.reminders add column if not exists vibrate text not null default 'default';
alter table public.reminders add column if not exists snooze_min integer not null default 5;
alter table public.reminders add column if not exists last_fired_due_ms bigint;
alter table public.reminders add column if not exists last_device_id text;
alter table public.reminders add column if not exists updated_at timestamptz not null default now();
alter table public.reminders add column if not exists server_updated_at timestamptz not null default now();
alter table public.reminders add column if not exists deleted_at timestamptz;

alter table public.support_tickets add column if not exists diagnostics jsonb;
alter table public.support_tickets add column if not exists attachment jsonb;

-- ============================================================================
-- Composite unique keys & cross-user foreign key constraints (idempotent)
-- ============================================================================
do $$
declare
  r record;
begin
  -- Composite unique parent keys (required targets for cross-tenant composite FKs)
  if not exists (select 1 from pg_constraint where conname = 'uq_units_user_id' and conrelid = 'public.units'::regclass) then
    alter table public.units add constraint uq_units_user_id unique (user_id, id);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'uq_topics_user_id' and conrelid = 'public.topics'::regclass) then
    alter table public.topics add constraint uq_topics_user_id unique (user_id, id);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'uq_study_files_user_id' and conrelid = 'public.study_files'::regclass) then
    alter table public.study_files add constraint uq_study_files_user_id unique (user_id, id);
  end if;

  -- Drop legacy single-column child->parent FKs if migrating an older DB
  for r in
    select c.conrelid::regclass as tbl, c.conname
    from pg_constraint c
    join pg_namespace n on n.oid = c.connamespace
    where n.nspname = 'public'
      and c.contype = 'f'
      and c.conrelid in (
        'public.unit_links'::regclass,
        'public.topics'::regclass,
        'public.topic_read_events'::regclass,
        'public.study_files'::regclass,
        'public.file_annotations'::regclass,
        'public.reminders'::regclass
      )
      and array_length(c.conkey, 1) = 1
      and c.confrelid in (
        'public.units'::regclass,
        'public.topics'::regclass,
        'public.study_files'::regclass
      )
  loop
    execute format('alter table %s drop constraint if exists %I;', r.tbl, r.conname);
  end loop;

  -- Enforce matching user_id on every child-parent association
  if not exists (select 1 from pg_constraint where conname = 'fk_unit_links_unit_owner' and conrelid = 'public.unit_links'::regclass) then
    alter table public.unit_links
      add constraint fk_unit_links_unit_owner
      foreign key (user_id, unit_id) references public.units(user_id, id) on delete cascade;
  end if;

  if not exists (select 1 from pg_constraint where conname = 'fk_topics_unit_owner' and conrelid = 'public.topics'::regclass) then
    alter table public.topics
      add constraint fk_topics_unit_owner
      foreign key (user_id, unit_id) references public.units(user_id, id) on delete cascade;
  end if;

  if not exists (select 1 from pg_constraint where conname = 'fk_topic_read_events_topic_owner' and conrelid = 'public.topic_read_events'::regclass) then
    alter table public.topic_read_events
      add constraint fk_topic_read_events_topic_owner
      foreign key (user_id, topic_id) references public.topics(user_id, id) on delete cascade;
  end if;

  if not exists (select 1 from pg_constraint where conname = 'fk_study_files_unit_owner' and conrelid = 'public.study_files'::regclass) then
    alter table public.study_files
      add constraint fk_study_files_unit_owner
      foreign key (user_id, unit_id) references public.units(user_id, id) on delete set null (unit_id);
  end if;

  if not exists (select 1 from pg_constraint where conname = 'fk_study_files_topic_owner' and conrelid = 'public.study_files'::regclass) then
    alter table public.study_files
      add constraint fk_study_files_topic_owner
      foreign key (user_id, topic_id) references public.topics(user_id, id) on delete set null (topic_id);
  end if;

  if not exists (select 1 from pg_constraint where conname = 'fk_file_annotations_file_owner' and conrelid = 'public.file_annotations'::regclass) then
    alter table public.file_annotations
      add constraint fk_file_annotations_file_owner
      foreign key (user_id, file_id) references public.study_files(user_id, id) on delete cascade;
  end if;

  if not exists (select 1 from pg_constraint where conname = 'fk_reminders_unit_owner' and conrelid = 'public.reminders'::regclass) then
    alter table public.reminders
      add constraint fk_reminders_unit_owner
      foreign key (user_id, unit_id) references public.units(user_id, id) on delete set null (unit_id);
  end if;
end $$;

-- ============================================================================
-- Check constraints aligned with app phases 5-8 (idempotent)
-- ============================================================================
do $$
declare
  r record;
begin
  -- Replace any older narrow user_profiles_sound_check with the full Phase 5 sound set
  for r in
    select c.conname
    from pg_constraint c
    where c.conrelid = 'public.user_profiles'::regclass
      and c.contype = 'c'
      and pg_get_constraintdef(c.oid) ilike '%sound%'
  loop
    execute format('alter table public.user_profiles drop constraint if exists %I;', r.conname);
  end loop;
  alter table public.user_profiles
    add constraint chk_user_profiles_sound
    check (sound in ('system', 'chime', 'classic_alarm', 'bell_chime', 'pulse_alert', 'soft_chime', 'silent'));

  if not exists (select 1 from pg_constraint where conname = 'chk_user_profiles_vibrate' and conrelid = 'public.user_profiles'::regclass) then
    alter table public.user_profiles
      add constraint chk_user_profiles_vibrate
      check (vibrate in ('default', 'short', 'strong', 'off'));
  end if;

  if not exists (select 1 from pg_constraint where conname = 'chk_user_profiles_snooze' and conrelid = 'public.user_profiles'::regclass) then
    alter table public.user_profiles
      add constraint chk_user_profiles_snooze
      check (snooze_min between 1 and 60);
  end if;

  if not exists (select 1 from pg_constraint where conname = 'chk_topic_read_events_valid' and conrelid = 'public.topic_read_events'::regclass) then
    alter table public.topic_read_events
      add constraint chk_topic_read_events_valid
      check (
        char_length(btrim(event_id)) between 1 and 128
        and char_length(btrim(device_id)) between 1 and 128
        and delta <> 0
        and delta between -1000 and 1000
        and occurred_at > 0
      );
  end if;

  if not exists (select 1 from pg_constraint where conname = 'chk_study_files_cloud_path_and_limit' and conrelid = 'public.study_files'::regclass) then
    alter table public.study_files
      add constraint chk_study_files_cloud_path_and_limit
      check (
        storage_path is null
        or (
          size_bytes <= 52428800
          and storage_path like (user_id::text || '/%')
          and storage_path not like '%..%'
        )
      );
  end if;

  if not exists (select 1 from pg_constraint where conname = 'chk_reminders_fields' and conrelid = 'public.reminders'::regclass) then
    alter table public.reminders
      add constraint chk_reminders_fields
      check (
        kind in ('reminder', 'alarm')
        and repeat in ('none', 'daily', 'weekdays', 'weekly', 'every_n_days', 'custom_days', 'monthly')
        and sound in ('inherit', 'system', 'chime', 'classic_alarm', 'bell_chime', 'pulse_alert', 'soft_chime', 'silent')
        and vibrate in ('default', 'short', 'strong', 'off')
        and snooze_min between 1 and 60
      );
  end if;
end $$;

-- ============================================================================
-- Sync & lookup indexes
-- ============================================================================
create index if not exists idx_units_user_sync on public.units(user_id, server_updated_at);
create index if not exists idx_unit_links_user_sync on public.unit_links(user_id, server_updated_at);
create index if not exists idx_topics_user_sync on public.topics(user_id, server_updated_at);
create index if not exists idx_topic_read_events_topic on public.topic_read_events(user_id, topic_id);
create index if not exists idx_study_files_user_sync on public.study_files(user_id, server_updated_at);
create index if not exists idx_file_annotations_user_sync on public.file_annotations(user_id, server_updated_at);
create index if not exists idx_reminders_user_sync on public.reminders(user_id, server_updated_at);
create index if not exists idx_support_tickets_user on public.support_tickets(user_id, created_at desc);

-- ============================================================================
-- Attach server_updated_at triggers (repeatable)
-- ============================================================================
do $$
declare
  t text;
begin
  foreach t in array array['user_profiles','units','unit_links','topics','study_files','file_annotations','reminders']
  loop
    execute format('drop trigger if exists trg_touch_%s on public.%I;', t, t);
    execute format('create trigger trg_touch_%s before insert or update on public.%I for each row execute function public.ctc_touch_server_updated_at();', t, t);
  end loop;
end $$;

-- ============================================================================
-- Row Level Security (repeatable policies + strict owner isolation)
-- ============================================================================
alter table public.user_profiles enable row level security;
alter table public.units enable row level security;
alter table public.unit_links enable row level security;
alter table public.topics enable row level security;
alter table public.topic_read_events enable row level security;
alter table public.study_files enable row level security;
alter table public.file_annotations enable row level security;
alter table public.reminders enable row level security;
alter table public.support_tickets enable row level security;

drop policy if exists "own_user_profiles" on public.user_profiles;
create policy "own_user_profiles" on public.user_profiles
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "own_units" on public.units;
create policy "own_units" on public.units
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "own_unit_links" on public.unit_links;
create policy "own_unit_links" on public.unit_links
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "own_topics" on public.topics;
create policy "own_topics" on public.topics
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Append-only read event history policies (drop legacy combined policy if present)
drop policy if exists "own_topic_read_events" on public.topic_read_events;
drop policy if exists "own_topic_read_events_select" on public.topic_read_events;
drop policy if exists "own_topic_read_events_insert" on public.topic_read_events;
create policy "own_topic_read_events_select" on public.topic_read_events
  for select to authenticated
  using (auth.uid() = user_id);
create policy "own_topic_read_events_insert" on public.topic_read_events
  for insert to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "own_study_files" on public.study_files;
create policy "own_study_files" on public.study_files
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "own_file_annotations" on public.file_annotations;
create policy "own_file_annotations" on public.file_annotations
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "own_reminders" on public.reminders;
create policy "own_reminders" on public.reminders
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Block anonymous access to support_tickets explicitly; owner authenticated read-only
revoke all on public.support_tickets from anon;
drop policy if exists "own_support_tickets_read" on public.support_tickets;
create policy "own_support_tickets_read" on public.support_tickets
  for select to authenticated
  using (auth.uid() = user_id);

-- ============================================================================
-- Idempotent RPC: apply_topic_read_event (validated & locked before insert)
-- ============================================================================
create or replace function public.apply_topic_read_event(
  p_event_id text,
  p_topic_id text,
  p_device_id text,
  p_delta integer,
  p_occurred_at bigint
)
returns public.topics
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_event_id text := btrim(coalesce(p_event_id, ''));
  v_topic_id text := btrim(coalesce(p_topic_id, ''));
  v_device_id text := btrim(coalesce(p_device_id, ''));
  v_row public.topics;
  v_inserted integer;
  v_dev_cur integer;
  v_dev_sum integer;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  if char_length(v_event_id) < 1 or char_length(v_event_id) > 128 then
    raise exception 'Invalid event_id';
  end if;

  if char_length(v_topic_id) < 1 or char_length(v_topic_id) > 128 then
    raise exception 'Invalid topic_id';
  end if;

  if char_length(v_device_id) < 1 or char_length(v_device_id) > 128 then
    raise exception 'Invalid device_id';
  end if;

  if p_delta is null or p_delta = 0 or p_delta < -1000 or p_delta > 1000 then
    raise exception 'Invalid delta';
  end if;

  if p_occurred_at is null or p_occurred_at <= 0 then
    raise exception 'Invalid occurred_at';
  end if;

  -- Lock and verify topic ownership BEFORE writing to topic_read_events
  select *
  into v_row
  from public.topics
  where id = v_topic_id
    and user_id = v_uid
  for update;

  if not found then
    raise exception 'Topic not found or access denied';
  end if;

  insert into public.topic_read_events(event_id, user_id, topic_id, device_id, delta, occurred_at)
  values (v_event_id, v_uid, v_topic_id, v_device_id, p_delta, p_occurred_at)
  on conflict (event_id) do nothing;

  get diagnostics v_inserted = row_count;

  if v_inserted > 0 then
    v_dev_cur := coalesce((v_row.device_counts ->> v_device_id)::integer, 0) + p_delta;
    v_row.device_counts := jsonb_set(coalesce(v_row.device_counts, '{}'::jsonb), array[v_device_id], to_jsonb(v_dev_cur), true);
    select coalesce(sum((val)::integer), 0) into v_dev_sum from jsonb_each_text(v_row.device_counts) as j(k, val);
    v_row.reads := greatest(0, v_row.base_reads + v_dev_sum);
    v_row.last_read_at := greatest(coalesce(v_row.last_read_at, 0), p_occurred_at);
    v_row.last_device_id := v_device_id;

    update public.topics
      set device_counts = v_row.device_counts,
          reads = v_row.reads,
          last_read_at = v_row.last_read_at,
          last_device_id = v_row.last_device_id,
          updated_at = now()
      where id = v_row.id
        and user_id = v_uid
      returning * into v_row;
  end if;

  return v_row;
end;
$$;

revoke all on function public.apply_topic_read_event(text, text, text, integer, bigint) from public;
grant execute on function public.apply_topic_read_event(text, text, text, integer, bigint) to authenticated;

-- ============================================================================
-- Secure support ticket submission RPC (zero third-party email service)
-- ============================================================================
create or replace function public.submit_support_ticket(
  p_submission_id text,
  p_subject text,
  p_message text,
  p_reply_email text default '',
  p_diagnostics jsonb default null,
  p_attachment jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_sub_id text := btrim(coalesce(p_submission_id, ''));
  v_subj text := btrim(coalesce(p_subject, ''));
  v_msg text := btrim(coalesce(p_message, ''));
  v_reply text := btrim(coalesce(p_reply_email, ''));
  v_uid uuid := auth.uid();
  v_existing_id uuid;
  v_new_id uuid;
  v_diag jsonb := null;
  v_att jsonb := null;
begin
  if char_length(v_sub_id) < 1 or char_length(v_sub_id) > 128 then
    raise exception 'Invalid submission reference.';
  end if;
  if char_length(v_subj) < 1 or char_length(v_subj) > 200 then
    raise exception 'Please enter a valid subject (1-200 characters).';
  end if;
  if char_length(v_msg) < 1 or char_length(v_msg) > 8000 then
    raise exception 'Please describe your issue (1-8000 characters).';
  end if;
  if v_reply <> '' and (char_length(v_reply) > 254 or v_reply !~* '^[^\s@]+@[^\s@]+\.[^\s@]{2,}$') then
    raise exception 'Please enter a valid reply email address.';
  end if;
  if p_diagnostics is not null then
    if pg_column_size(p_diagnostics) > 32768 then
      raise exception 'Diagnostics payload is too large.';
    end if;
    v_diag := p_diagnostics;
  end if;
  if p_attachment is not null then
    if pg_column_size(p_attachment) > 2800000 then
      raise exception 'Attachment exceeds the 2 MB limit.';
    end if;
    v_att := p_attachment;
  end if;

  select id into v_existing_id
  from public.support_tickets
  where submission_id = v_sub_id
  limit 1;

  if v_existing_id is not null then
    return jsonb_build_object(
      'ok', true,
      'ticket_id', v_existing_id,
      'duplicate', true,
      'recipient', 'covertocover.support@gmail.com'
    );
  end if;

  insert into public.support_tickets (
    submission_id, user_id, reply_email, subject, message, recipient, diagnostics, attachment, status
  ) values (
    v_sub_id, v_uid, v_reply, v_subj, v_msg, 'covertocover.support@gmail.com', v_diag, v_att, 'submitted'
  )
  on conflict (submission_id) do nothing
  returning id into v_new_id;

  if v_new_id is null then
    select id into v_new_id from public.support_tickets where submission_id = v_sub_id limit 1;
    return jsonb_build_object(
      'ok', true,
      'ticket_id', v_new_id,
      'duplicate', true,
      'recipient', 'covertocover.support@gmail.com'
    );
  end if;

  return jsonb_build_object(
    'ok', true,
    'ticket_id', v_new_id,
    'duplicate', false,
    'recipient', 'covertocover.support@gmail.com'
  );
end;
$$;

revoke all on function public.submit_support_ticket(text, text, text, text, jsonb, jsonb) from public;
grant execute on function public.submit_support_ticket(text, text, text, text, jsonb, jsonb) to anon, authenticated;

-- Grant table privileges explicitly to authenticated role (RLS enforces row ownership)
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on
  public.user_profiles, public.units, public.unit_links, public.topics,
  public.study_files, public.file_annotations, public.reminders
to authenticated;
grant select, insert on public.topic_read_events to authenticated;
grant select on public.support_tickets to authenticated;

-- Private Storage bucket + repeatable policies (50 MB max per object)
-- ============================================================================
insert into storage.buckets (id, name, public, file_size_limit)
values ('study-docs', 'study-docs', false, 52428800)
on conflict (id) do update set public = false, file_size_limit = 52428800;

drop policy if exists "Users manage own study docs" on storage.objects;
create policy "Users manage own study docs"
  on storage.objects
  for all to authenticated
  using (
    bucket_id = 'study-docs'
    and (storage.foldername(name))[1] = auth.uid()::text
  )
  with check (
    bucket_id = 'study-docs'
    and (storage.foldername(name))[1] = auth.uid()::text
    and name not like '%..%'
  );
