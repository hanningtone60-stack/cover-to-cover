-- Additive migration: secure server-side support ticket submission RPC (zero third-party email provider required)
-- Preserves strict cross-user isolation: anon cannot read/update/delete support_tickets; authenticated users can only read their own rows.

alter table public.support_tickets add column if not exists attachment jsonb;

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
    submission_id,
    user_id,
    reply_email,
    subject,
    message,
    recipient,
    diagnostics,
    attachment,
    status
  ) values (
    v_sub_id,
    v_uid,
    v_reply,
    v_subj,
    v_msg,
    'covertocover.support@gmail.com',
    v_diag,
    v_att,
    'submitted'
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
