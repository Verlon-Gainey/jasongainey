-- Checkout enhancements: billing details stored on the order, terms
-- acceptance, and admin-configurable check payments.
--
-- Billing lives on orders rather than customers — a customers row is
-- created per purchase (email intentionally not unique), and the billing
-- address is a fact about this payment, not about the person.

alter table orders
  add column billing_first_name text,
  add column billing_last_name text,
  add column billing_company text,
  add column billing_address_line1 text,
  add column billing_address_line2 text,
  add column billing_city text,
  add column billing_state text,
  add column billing_postal_code text,
  add column billing_country text,
  add column billing_phone text,
  add column billing_email text,
  add column terms_accepted_at timestamptz;

alter table orders drop constraint orders_payment_provider_check;
alter table orders add constraint orders_payment_provider_check
  check (payment_provider in ('authnet', 'stripe', 'check'));

-- ─────────────────────────────────────────────
-- CHECK PAYMENTS
-- Off by default. Offered at checkout only when an admin has enabled it
-- for the lesson being booked OR for this specific buyer. A check order is
-- created as status = 'pending' (unpaid) with no transaction id.
-- ─────────────────────────────────────────────
create table check_payment_services (
  service_id uuid primary key references services(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table check_payment_buyers (
  id uuid primary key default gen_random_uuid(),
  name text,
  email text,
  note text,
  created_at timestamptz not null default now(),
  constraint check_payment_buyers_name_or_email
    check (nullif(trim(name), '') is not null or nullif(trim(email), '') is not null)
);

alter table check_payment_services enable row level security;
alter table check_payment_buyers enable row level security;

-- Admins read these directly for the settings page; nobody else can (the
-- buyer allowlist is personal info). Writes go through
-- set_check_payment_settings below, never direct table access.
create policy "admins read check_payment_services" on check_payment_services
  for select using (exists (select 1 from profiles where id = auth.uid() and role = 'admin'));
create policy "admins read check_payment_buyers" on check_payment_buyers
  for select using (exists (select 1 from profiles where id = auth.uid() and role = 'admin'));

-- The only way checkout learns whether check payment is available — a
-- boolean, so the allowlist itself is never exposed. SECURITY DEFINER for
-- the same reason as has_valid_form (migration 0004): called with the anon
-- key, a plain function's queries would be silently blocked by RLS.
-- Buyer entries match case-insensitively; an entry with both a name and an
-- email requires both to match.
create or replace function check_payment_allowed(p_service_id uuid, p_buyer_name text, p_buyer_email text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select
    exists (select 1 from check_payment_services where service_id = p_service_id)
    or exists (
      select 1
      from check_payment_buyers b
      where (nullif(trim(b.email), '') is null
             or lower(trim(b.email)) = lower(trim(coalesce(p_buyer_email, ''))))
        and (nullif(trim(b.name), '') is null
             or lower(trim(b.name)) = lower(trim(coalesce(p_buyer_name, ''))))
    );
$$;

grant execute on function check_payment_allowed(uuid, text, text) to anon, authenticated;

-- Replaces the whole configuration in one transaction, so a failed save
-- can't leave the lesson list or buyer list half-written. Checks the
-- caller's admin role itself, since it's callable from the browser.
create or replace function set_check_payment_settings(p_service_ids uuid[], p_buyers jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from profiles where id = auth.uid() and role = 'admin') then
    raise exception 'Admin access required' using errcode = '42501';
  end if;

  delete from check_payment_services where true;
  insert into check_payment_services (service_id)
  select distinct unnest(coalesce(p_service_ids, '{}'::uuid[]));

  delete from check_payment_buyers where true;
  insert into check_payment_buyers (name, email, note)
  select nullif(trim(b ->> 'name'), ''), nullif(trim(b ->> 'email'), ''), nullif(trim(b ->> 'note'), '')
  from jsonb_array_elements(coalesce(p_buyers, '[]'::jsonb)) as b
  -- A blank entry can't match anyone; skip it rather than failing the
  -- whole save on the name-or-email constraint.
  where nullif(trim(b ->> 'name'), '') is not null or nullif(trim(b ->> 'email'), '') is not null;
end;
$$;

revoke execute on function set_check_payment_settings(uuid[], jsonb) from public, anon;
grant execute on function set_check_payment_settings(uuid[], jsonb) to authenticated;
