-- Cover to Cover — Complete Schema, Permissions, Quota, Device Alerts & AI History Migration
-- Idempotent migration safe to apply on top of schema.sql (v2).

create extension if not exists pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. User profiles enhancements (display name, onboarding, storage tier/quota)
-- ----------------------------------------------------------------------------
alter table public.user_profiles add column if not exists display_name text not null default '';
alter table public.user_profiles add column if not exists email text not null default '';
alter table public.user_profiles add column if not exists avatar_url text not null default '';
alter table public.user_profiles add column if not exists onboarding_completed boolean not null default false;
alter table public.user_profiles add column if not exists storage_provider text not null default 'supabase';
alter table public.user_profiles add column if not exists subscription_tier text not null default 'free';
alter table public.user_profiles add column if not exists storage_quota_bytes bigint not null default 1073741824;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'chk_user_profiles_storage_provider' and conrelid = 'public.user_profiles'::regclass) then
    alter table public.user_profiles
      add constraint chk_user_profiles_storage_provider
      check (storage_provider in ('supabase', 'google_drive'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'chk_user_profiles_subscription_tier' and conrelid = 'public.user_profiles'::regclass) then
    alter table public.user_profiles
      add constraint chk_user_profiles_subscription_tier
      check (subscription_tier in ('free', 'premium'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'chk_user_profiles_storage_quota' and conrelid = 'public.user_profiles'::regclass) then
    alter table public.user_profiles
      add constraint chk_user_profiles_storage_quota
      check (storage_quota_bytes >= 0);
  end if;
end $$;

-- Prevent authenticated clients from self-upgrading subscription_tier or storage_quota_bytes
create or replace function public.ctc_protect_profile_billing_fields()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  if coalesce(auth.role(), '') = 'authenticated' then
    if tg_op = 'INSERT' then
      new.subscription_tier := 'free';
      new.storage_quota_bytes := 1073741824;
    elsif tg_op = 'UPDATE' then
      new.subscription_tier := old.subscription_tier;
      new.storage_quota_bytes := old.storage_quota_bytes;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_protect_profile_billing on public.user_profiles;
create trigger trg_protect_profile_billing
  before insert or update on public.user_profiles
  for each row execute function public.ctc_protect_profile_billing_fields();

-- Automatic profile provisioning on auth.users creation
create or replace function public.ctc_handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_name text;
  v_avatar text;
begin
  v_name := btrim(coalesce(
    new.raw_user_meta_data ->> 'full_name',
    new.raw_user_meta_data ->> 'name',
    new.raw_user_meta_data ->> 'given_name',
    ''
  ));
  v_avatar := btrim(coalesce(
    new.raw_user_meta_data ->> 'avatar_url',
    new.raw_user_meta_data ->> 'picture',
    ''
  ));
  insert into public.user_profiles (user_id, email, display_name, avatar_url)
  values (new.id, coalesce(new.email, ''), v_name, v_avatar)
  on conflict (user_id) do update
    set email = case when coalesce(public.user_profiles.email, '') = '' then excluded.email else public.user_profiles.email end,
        display_name = case when coalesce(public.user_profiles.display_name, '') = '' then excluded.display_name else public.user_profiles.display_name end,
        avatar_url = case when coalesce(public.user_profiles.avatar_url, '') = '' then excluded.avatar_url else public.user_profiles.avatar_url end;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.ctc_handle_new_user();

-- Backfill any existing auth.users missing a profile row
insert into public.user_profiles (user_id, email, display_name, avatar_url)
select
  u.id,
  coalesce(u.email, ''),
  btrim(coalesce(u.raw_user_meta_data ->> 'full_name', u.raw_user_meta_data ->> 'name', u.raw_user_meta_data ->> 'given_name', '')),
  btrim(coalesce(u.raw_user_meta_data ->> 'avatar_url', u.raw_user_meta_data ->> 'picture', ''))
from auth.users u
left join public.user_profiles p on p.user_id = u.id
where p.user_id is null
on conflict (user_id) do nothing;

-- Idempotent RPC so clients can reliably ensure their own profile row exists after login
create or replace function public.ensure_user_profile(
  p_display_name text default null,
  p_email text default null,
  p_avatar_url text default null
)
returns public.user_profiles
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_row public.user_profiles;
  v_name text := btrim(coalesce(p_display_name, ''));
  v_email text := btrim(coalesce(p_email, ''));
  v_avatar text := btrim(coalesce(p_avatar_url, ''));
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  insert into public.user_profiles (user_id, email, display_name, avatar_url)
  values (v_uid, v_email, v_name, v_avatar)
  on conflict (user_id) do update
    set email = case when v_email <> '' then v_email else public.user_profiles.email end,
        display_name = case when coalesce(public.user_profiles.display_name, '') = '' and v_name <> '' then v_name else public.user_profiles.display_name end,
        avatar_url = case when coalesce(public.user_profiles.avatar_url, '') = '' and v_avatar <> '' then v_avatar else public.user_profiles.avatar_url end
  returning * into v_row;

  return v_row;
end;
$$;

revoke all on function public.ensure_user_profile(text, text, text) from public;
grant execute on function public.ensure_user_profile(text, text, text) to authenticated;

-- ----------------------------------------------------------------------------
-- 2. Topics notes & objectives + Study files bookmarks, TOC & Google Drive ref
-- ----------------------------------------------------------------------------
alter table public.topics add column if not exists note text not null default '';
alter table public.topics add column if not exists objectives jsonb not null default '[]'::jsonb;

alter table public.study_files add column if not exists bookmarks jsonb not null default '[]'::jsonb;
alter table public.study_files add column if not exists toc_meta jsonb;
alter table public.study_files add column if not exists drive_file_id text;
alter table public.study_files add column if not exists storage_provider text not null default 'supabase';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'chk_study_files_storage_provider' and conrelid = 'public.study_files'::regclass) then
    alter table public.study_files
      add constraint chk_study_files_storage_provider
      check (storage_provider in ('supabase', 'google_drive'));
  end if;
end $$;

-- ----------------------------------------------------------------------------
-- 3. Backend Cloud Storage Quota Enforcement (1 GB free tier; premium > 1 GB)
-- ----------------------------------------------------------------------------
create or replace function public.ctc_enforce_study_file_quota()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_quota bigint := 1073741824;
  v_tier text := 'free';
  v_used bigint := 0;
begin
  if new.deleted_at is not null or new.storage_path is null or coalesce(new.storage_provider, 'supabase') <> 'supabase' then
    return new;
  end if;

  select coalesce(subscription_tier, 'free'), coalesce(storage_quota_bytes, 1073741824)
    into v_tier, v_quota
  from public.user_profiles
  where user_id = new.user_id;

  select coalesce(sum(size_bytes), 0)
    into v_used
  from public.study_files
  where user_id = new.user_id
    and id <> new.id
    and storage_path is not null
    and deleted_at is null
    and coalesce(storage_provider, 'supabase') = 'supabase';

  if v_tier = 'free' and (v_used + coalesce(new.size_bytes, 0)) > 1073741824 then
    raise exception 'CLOUD_QUOTA_EXCEEDED: Free tier includes 1 GB of cloud storage. Upgrade to Premium for additional cloud storage.'
      using errcode = 'P0001';
  end if;

  if v_quota > 0 and (v_used + coalesce(new.size_bytes, 0)) > v_quota then
    raise exception 'CLOUD_QUOTA_EXCEEDED: Cloud storage quota reached.'
      using errcode = 'P0001';
  end if;

  return new;
end;
$$;

drop trigger if exists trg_enforce_study_file_quota on public.study_files;
create trigger trg_enforce_study_file_quota
  before insert or update on public.study_files
  for each row execute function public.ctc_enforce_study_file_quota();

create or replace function public.get_storage_quota_status()
returns jsonb
language plpgsql
security definer
set search_path = public, storage, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_tier text := 'free';
  v_quota bigint := 1073741824;
  v_used_files bigint := 0;
  v_used_objects bigint := 0;
  v_file_count integer := 0;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  select coalesce(subscription_tier, 'free'), coalesce(storage_quota_bytes, 1073741824)
    into v_tier, v_quota
  from public.user_profiles
  where user_id = v_uid;

  select coalesce(sum(size_bytes), 0), count(*)
    into v_used_files, v_file_count
  from public.study_files
  where user_id = v_uid
    and storage_path is not null
    and deleted_at is null
    and coalesce(storage_provider, 'supabase') = 'supabase';

  select coalesce(sum(coalesce((metadata ->> 'size')::bigint, 0)), 0)
    into v_used_objects
  from storage.objects
  where bucket_id = 'study-docs'
    and (storage.foldername(name))[1] = v_uid::text;

  return jsonb_build_object(
    'subscription_tier', coalesce(v_tier, 'free'),
    'quota_bytes', case when coalesce(v_tier, 'free') = 'free' then 1073741824 else coalesce(v_quota, 1073741824) end,
    'used_bytes', greatest(v_used_files, v_used_objects),
    'file_count', v_file_count
  );
end;
$$;

revoke all on function public.get_storage_quota_status() from public;
grant execute on function public.get_storage_quota_status() to authenticated;

-- Also enforce 1 GB cap directly on Storage object inserts/updates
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
    and (
      coalesce((
        select sum(coalesce((so.metadata ->> 'size')::bigint, 0))
        from storage.objects so
        where so.bucket_id = 'study-docs'
          and (storage.foldername(so.name))[1] = auth.uid()::text
          and so.name <> name
      ), 0) + coalesce((metadata ->> 'size')::bigint, 0)
    ) <= coalesce((
      select case when subscription_tier = 'free' then 1073741824 else storage_quota_bytes end
      from public.user_profiles
      where user_id = auth.uid()
    ), 1073741824)
  );

-- ----------------------------------------------------------------------------
-- 4. Trusted Devices & New-Device Login Notification System
-- ----------------------------------------------------------------------------
create table if not exists public.user_devices (
  user_id uuid not null references auth.users(id) on delete cascade,
  device_id text not null,
  device_name text not null default 'Study Device',
  platform text not null default 'web',
  os text not null default '',
  is_primary boolean not null default false,
  is_trusted boolean not null default true,
  push_token text,
  push_provider text,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  revoked_at timestamptz,
  primary key (user_id, device_id)
);

create table if not exists public.device_login_alerts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  new_device_id text not null,
  device_name text not null,
  platform text not null default 'web',
  os text not null default '',
  occurred_at timestamptz not null default now(),
  acknowledged_at timestamptz,
  delivered_at timestamptz
);

create index if not exists idx_user_devices_user on public.user_devices(user_id, last_seen_at desc);
create index if not exists idx_device_login_alerts_user on public.device_login_alerts(user_id, occurred_at desc);

alter table public.user_devices enable row level security;
alter table public.device_login_alerts enable row level security;

drop policy if exists "own_user_devices" on public.user_devices;
create policy "own_user_devices" on public.user_devices
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "own_device_login_alerts" on public.device_login_alerts;
create policy "own_device_login_alerts" on public.device_login_alerts
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create or replace function public.register_device_login(
  p_device_id text,
  p_device_name text default 'Study Device',
  p_platform text default 'web',
  p_os text default '',
  p_push_token text default null,
  p_push_provider text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_dev_id text := left(btrim(coalesce(p_device_id, '')), 128);
  v_dev_name text := left(btrim(coalesce(nullif(p_device_name, ''), 'Study Device')), 80);
  v_platform text := left(btrim(coalesce(nullif(p_platform, ''), 'web')), 32);
  v_os text := left(btrim(coalesce(p_os, '')), 40);
  v_existing public.user_devices;
  v_active_count integer := 0;
  v_is_primary boolean := false;
  v_alert_id uuid := null;
  v_primary_push_token text := null;
  v_primary_push_provider text := null;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;
  if char_length(v_dev_id) < 3 then
    raise exception 'Invalid device identifier';
  end if;

  select * into v_existing
  from public.user_devices
  where user_id = v_uid and device_id = v_dev_id
  for update;

  if found and v_existing.revoked_at is null then
    update public.user_devices
      set device_name = v_dev_name,
          platform = v_platform,
          os = v_os,
          push_token = coalesce(nullif(btrim(coalesce(p_push_token, '')), ''), push_token),
          push_provider = coalesce(nullif(btrim(coalesce(p_push_provider, '')), ''), push_provider),
          last_seen_at = now()
      where user_id = v_uid and device_id = v_dev_id;

    return jsonb_build_object(
      'is_new_device', false,
      'is_primary', v_existing.is_primary,
      'alert_id', null
    );
  end if;

  select count(*) into v_active_count
  from public.user_devices
  where user_id = v_uid and revoked_at is null;

  v_is_primary := (v_active_count = 0);

  insert into public.user_devices (
    user_id, device_id, device_name, platform, os, is_primary, is_trusted, push_token, push_provider, first_seen_at, last_seen_at, revoked_at
  ) values (
    v_uid, v_dev_id, v_dev_name, v_platform, v_os, v_is_primary, true, nullif(btrim(coalesce(p_push_token, '')), ''), nullif(btrim(coalesce(p_push_provider, '')), ''), now(), now(), null
  )
  on conflict (user_id, device_id) do update
    set device_name = excluded.device_name,
        platform = excluded.platform,
        os = excluded.os,
        is_trusted = true,
        push_token = coalesce(excluded.push_token, public.user_devices.push_token),
        push_provider = coalesce(excluded.push_provider, public.user_devices.push_provider),
        last_seen_at = now(),
        revoked_at = null;

  if not v_is_primary then
    insert into public.device_login_alerts (user_id, new_device_id, device_name, platform, os)
    values (v_uid, v_dev_id, v_dev_name, v_platform, v_os)
    returning id into v_alert_id;

    select push_token, push_provider into v_primary_push_token, v_primary_push_provider
    from public.user_devices
    where user_id = v_uid and is_primary = true and revoked_at is null
    limit 1;
  end if;

  return jsonb_build_object(
    'is_new_device', not v_is_primary,
    'is_primary', v_is_primary,
    'alert_id', v_alert_id,
    'has_primary_push', v_primary_push_token is not null
  );
end;
$$;

create or replace function public.set_primary_device(p_device_id text)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'Authentication required'; end if;
  update public.user_devices set is_primary = false where user_id = v_uid;
  update public.user_devices set is_primary = true where user_id = v_uid and device_id = p_device_id and revoked_at is null;
  return found;
end;
$$;

revoke all on function public.register_device_login(text, text, text, text, text, text) from public;
grant execute on function public.register_device_login(text, text, text, text, text, text) to authenticated;
revoke all on function public.set_primary_device(text) from public;
grant execute on function public.set_primary_device(text) to authenticated;

-- ----------------------------------------------------------------------------
-- 5. Synced AI Tutor Conversations
-- ----------------------------------------------------------------------------
create table if not exists public.ai_conversations (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  file_id text,
  unit_id text,
  title text not null default 'Study conversation',
  messages jsonb not null default '[]'::jsonb,
  last_device_id text,
  updated_at timestamptz not null default now(),
  server_updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

create index if not exists idx_ai_conversations_user_sync on public.ai_conversations(user_id, server_updated_at);

drop trigger if exists trg_touch_ai_conversations on public.ai_conversations;
create trigger trg_touch_ai_conversations
  before insert or update on public.ai_conversations
  for each row execute function public.ctc_touch_server_updated_at();

alter table public.ai_conversations enable row level security;

drop policy if exists "own_ai_conversations" on public.ai_conversations;
create policy "own_ai_conversations" on public.ai_conversations
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- ----------------------------------------------------------------------------
-- 6. Explicit Schema & Table Privileges (Fixes "permission denied for table")
-- ----------------------------------------------------------------------------
grant usage on schema public to anon, authenticated;

revoke all on public.user_profiles, public.units, public.unit_links, public.topics,
  public.topic_read_events, public.study_files, public.file_annotations,
  public.reminders, public.support_tickets, public.user_devices,
  public.device_login_alerts, public.ai_conversations from anon;

grant select, insert, update, delete on
  public.user_profiles,
  public.units,
  public.unit_links,
  public.topics,
  public.study_files,
  public.file_annotations,
  public.reminders,
  public.user_devices,
  public.device_login_alerts,
  public.ai_conversations
to authenticated;

grant select, insert on public.topic_read_events to authenticated;
grant select on public.support_tickets to authenticated;

-- Defensive compatibility: if an older deployment had a singular `user_profile` table, grant authenticated access with strict RLS
do $$
begin
  if to_regclass('public.user_profile') is not null then
    execute 'revoke all on public.user_profile from anon';
    execute 'grant select, insert, update, delete on public.user_profile to authenticated';
    execute 'alter table public.user_profile enable row level security';
  end if;
end $$;
