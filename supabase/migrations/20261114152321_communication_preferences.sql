-- Customers choose whether they get marketing email.
--
-- Every email the site sends today is about a customer's own booking
-- (confirmations, changes, required forms, approvals). Those are part of the
-- service and always go out. Marketing email (news, promotions, event
-- announcements) needs the customer's say-so: it is off until they opt in on
-- their account's Communications page, and anything that sends marketing
-- must check profiles.marketing_email_opt_in first.
--
-- The current choice lives on profiles. Each change is also appended to
-- communication_consent_events, so there is a record of when consent was
-- given or withdrawn, and for which address.

alter table profiles
  add column marketing_email_opt_in boolean not null default false,
  add column marketing_email_updated_at timestamptz;

comment on column profiles.marketing_email_opt_in is
  'The customer agreed to marketing email (news, promotions, event announcements). Booking emails ignore it.';
comment on column profiles.marketing_email_updated_at is
  'When marketing_email_opt_in was last changed by the customer. Null: never chosen.';

create table communication_consent_events (
  id         bigint generated always as identity primary key,
  profile_id uuid not null references profiles(id) on delete cascade,
  channel    text not null check (channel in ('marketing_email')),
  opted_in   boolean not null,
  -- The address the choice applied to, as it was at the time.
  email      text,
  source     text not null check (source in ('account_page')),
  created_at timestamptz not null default now()
);

create index communication_consent_events_profile_idx
  on communication_consent_events (profile_id, created_at desc);

comment on table communication_consent_events is
  'Append-only history of customers opting in to or out of each kind of communication.';

-- Deny by default. Written only by set_marketing_email_opt_in below.
alter table communication_consent_events enable row level security;
grant select, insert, delete on communication_consent_events to service_role;
grant usage, select on sequence communication_consent_events_id_seq to service_role;

-- profiles has no UPDATE grant or policy for signed-in users (see
-- 20260924155527_explicit_table_grants), so the browser changes this one
-- choice through this function, which only touches the caller's own row.
create or replace function set_marketing_email_opt_in(p_opt_in boolean)
returns timestamptz
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid     uuid := auth.uid();
  v_current boolean;
  v_at      timestamptz;
  v_email   text;
begin
  if v_uid is null then
    raise exception 'Sign in to change your email preferences' using errcode = '28000';
  end if;
  if p_opt_in is null then
    raise exception 'Choose yes or no' using errcode = '22004';
  end if;

  select marketing_email_opt_in, marketing_email_updated_at
    into v_current, v_at
    from profiles
   where id = v_uid
     for update;
  if not found then
    raise exception 'No account found' using errcode = 'P0002';
  end if;

  -- Saving the same choice again changes nothing and records nothing.
  if v_current = p_opt_in and v_at is not null then
    return v_at;
  end if;

  v_at := now();
  select email into v_email from auth.users where id = v_uid;

  update profiles
     set marketing_email_opt_in = p_opt_in,
         marketing_email_updated_at = v_at
   where id = v_uid;

  insert into communication_consent_events (profile_id, channel, opted_in, email, source)
  values (v_uid, 'marketing_email', p_opt_in, v_email, 'account_page');

  return v_at;
end;
$$;

revoke execute on function set_marketing_email_opt_in(boolean) from public, anon, authenticated;
grant execute on function set_marketing_email_opt_in(boolean) to authenticated, service_role;
