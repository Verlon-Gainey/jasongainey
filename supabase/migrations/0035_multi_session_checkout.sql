-- Buying several sessions of one lesson, and the checkout steps shared with
-- packages.
--
-- A cart holds one item: a lesson with a quantity (up to 10), or a package.
-- Either way the sessions are scheduled one by one — each with its own coach,
-- location, time and riders — and bought together:
--   create_lesson_checkout  — an order for N sessions of one lesson, priced
--     per session at the coach's organization's price. Every session must be
--     with coaches of the same organization, so one order belongs to one
--     organization, as the Orders screen and payments expect.
--   create_package_checkout — unchanged from migration 0032, with the
--     package's own access check added: an invitation-only package can only
--     be bought by someone granted it (migration 0034).
--   confirm_checkout / fail_checkout — replace the package-only versions:
--     a card checkout holds its sessions (pending_payment) until the charge
--     is approved, then everything is confirmed; a failed or abandoned one is
--     marked failed, freeing the slots and keeping the record.
--
-- Check payments stay as they are for lessons: the order is confirmed now and
-- unpaid until the check arrives.

-- How many sessions of one lesson a customer can buy at once.
create or replace function max_sessions_per_order() returns int language sql immutable as $$ select 10 $$;

-- Buys N sessions of one lesson: the order, its lines and the sessions, in
-- one transaction.
--   p: { service_id, profile_id?, payment_provider ('authnet'|'stripe'|'check'),
--        buyer: {name, email, phone}, billing?, notes?,
--        sessions: [{ coach_id, location_id, starts_at, ends_at, riders: [...] }] }
-- Card: order pending, sessions held (pending_payment). Check: confirmed now,
-- order unpaid until the check is recorded.
create or replace function create_lesson_checkout(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_service services%rowtype;
  v_provider text := p ->> 'payment_provider';
  v_is_check boolean := (p ->> 'payment_provider') = 'check';
  v_profile_id uuid := nullif(p ->> 'profile_id', '')::uuid;
  v_sessions jsonb := coalesce(p -> 'sessions', '[]'::jsonb);
  v_count int := jsonb_array_length(v_sessions);
  v_session jsonb;
  v_organization_id uuid;
  v_session_organization_id uuid;
  v_price int;
  v_total int := 0;
  v_customer_id uuid;
  v_order orders%rowtype;
  v_booking_ids uuid[] := '{}';
  v_billing jsonb := coalesce(p -> 'billing', '{}'::jsonb);
begin
  if v_provider is null or v_provider not in ('authnet', 'stripe', 'check') then
    raise exception 'Choose a payment method.' using errcode = '22023';
  end if;
  select * into v_service from services where id = (p ->> 'service_id')::uuid and active;
  if not found then
    raise exception 'This lesson isn''t available.' using errcode = 'P0002';
  end if;
  if v_count = 0 then
    raise exception 'Schedule at least one session.' using errcode = '22023';
  end if;
  if v_count > max_sessions_per_order() then
    raise exception 'You can book at most % sessions at a time.', max_sessions_per_order() using errcode = '22023';
  end if;
  -- An invitation-only lesson needs a signed-in customer who was granted it.
  if v_service.restricted
     and not person_has_lesson_access(p -> 'buyer' ->> 'name', p -> 'buyer' ->> 'email', v_service.id) then
    raise exception 'This lesson is not available' using errcode = '42501';
  end if;

  for v_session in select * from jsonb_array_elements(v_sessions) loop
    select organization_id into v_session_organization_id from coaches where id = (v_session ->> 'coach_id')::uuid;
    if v_organization_id is null then
      v_organization_id := v_session_organization_id;
    elsif v_session_organization_id is distinct from v_organization_id then
      raise exception 'Every session has to be with coaches from the same organization.' using errcode = '22023';
    end if;
    v_price := lesson_price_cents(v_service.id, (v_session ->> 'coach_id')::uuid);
    if v_price is null then
      raise exception '%: this lesson isn''t available with this coach.', v_service.name using errcode = '22023';
    end if;
    v_total := v_total + v_price;
  end loop;

  v_customer_id := package_order_customer(p -> 'buyer');

  insert into orders (
    customer_id, profile_id, status, subtotal_cents, total_cents, payment_provider, notes, terms_accepted_at,
    billing_first_name, billing_last_name, billing_company, billing_address_line1, billing_address_line2,
    billing_city, billing_state, billing_postal_code, billing_country, billing_phone, billing_email
  )
  values (
    v_customer_id, v_profile_id, 'pending', v_total, v_total, v_provider,
    nullif(trim(p ->> 'notes'), ''), now(),
    nullif(trim(v_billing ->> 'first_name'), ''), nullif(trim(v_billing ->> 'last_name'), ''),
    nullif(trim(v_billing ->> 'company'), ''), nullif(trim(v_billing ->> 'address_line1'), ''),
    nullif(trim(v_billing ->> 'address_line2'), ''), nullif(trim(v_billing ->> 'city'), ''),
    nullif(trim(v_billing ->> 'state'), ''), nullif(trim(v_billing ->> 'postal_code'), ''),
    nullif(trim(v_billing ->> 'country'), ''), nullif(trim(v_billing ->> 'phone'), ''),
    nullif(trim(v_billing ->> 'email'), '')
  )
  returning * into v_order;

  for v_session in select * from jsonb_array_elements(v_sessions) loop
    v_booking_ids := v_booking_ids || lesson_session_insert(
      v_order.id,
      v_service.id,
      lesson_price_cents(v_service.id, (v_session ->> 'coach_id')::uuid),
      v_session,
      case when v_is_check then 'confirmed' else 'pending_payment' end
    );
  end loop;

  return jsonb_build_object(
    'order_id', v_order.id,
    'order_number', v_order.order_number,
    'organization_id', v_organization_id,
    'total_cents', v_total,
    'booking_ids', to_jsonb(v_booking_ids)
  );
end;
$$;

-- One paid session on a lesson order: its line, booking and riders. Mirrors
-- package_session_insert, which books $0 sessions against a credit.
create or replace function lesson_session_insert(
  p_order_id uuid,
  p_service_id uuid,
  p_price_cents int,
  p_session jsonb,
  p_status text
)
returns uuid
language plpgsql
set search_path = public
as $$
declare
  v_order_item_id uuid;
  v_booking_id uuid;
  v_service_name text;
  v_starts_at timestamptz := (p_session ->> 'starts_at')::timestamptz;
  v_ends_at timestamptz := (p_session ->> 'ends_at')::timestamptz;
begin
  select name into v_service_name from services where id = p_service_id;
  if v_starts_at is null or v_ends_at is null or v_ends_at <= v_starts_at then
    raise exception '%: the session needs a start before its end.', v_service_name using errcode = '22023';
  end if;
  if jsonb_array_length(coalesce(p_session -> 'riders', '[]'::jsonb)) = 0 then
    raise exception '%: at least one rider is required.', v_service_name using errcode = '22023';
  end if;

  insert into order_items (order_id, service_id, quantity, unit_price_cents)
  values (p_order_id, p_service_id, 1, p_price_cents)
  returning id into v_order_item_id;

  insert into bookings (order_item_id, coach_id, location_id, service_id, starts_at, ends_at, status)
  values (
    v_order_item_id,
    (p_session ->> 'coach_id')::uuid,
    (p_session ->> 'location_id')::uuid,
    p_service_id,
    v_starts_at,
    v_ends_at,
    p_status
  )
  returning id into v_booking_id;

  insert into riders (booking_id, name, email, phone, is_minor, parent_name, parent_email)
  select v_booking_id, trim(r.name), trim(r.email), nullif(trim(r.phone), ''), coalesce(r.is_minor, false),
         nullif(trim(r.parent_name), ''), nullif(trim(r.parent_email), '')
  from jsonb_to_recordset(p_session -> 'riders')
    as r(name text, email text, phone text, is_minor boolean, parent_name text, parent_email text);

  return v_booking_id;
end;
$$;

-- The card charge was approved: the order is paid, its sessions confirmed,
-- and a package purchase (if this is one) becomes active, expiring
-- package_validity_days from now.
create or replace function confirm_checkout(p_order_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_purchase package_purchases%rowtype;
  v_status text;
  v_expires_at timestamptz;
  v_booking_ids uuid[];
begin
  select status into v_status from orders where id = p_order_id for update;
  if not found then
    raise exception 'Checkout not found.' using errcode = 'P0002';
  end if;
  if v_status <> 'pending' then
    raise exception 'This checkout is no longer waiting for payment.' using errcode = '55000';
  end if;

  select * into v_purchase from package_purchases where order_id = p_order_id for update;
  if found then
    if v_purchase.status <> 'pending' then
      raise exception 'This checkout is no longer waiting for payment.' using errcode = '55000';
    end if;
    select now() + make_interval(days => package_validity_days) into v_expires_at
    from organizations where id = v_purchase.organization_id;
    if exists (
      select 1 from bookings b join order_items oi on oi.id = b.order_item_id
      where oi.order_id = p_order_id and b.status = 'pending_payment' and b.starts_at >= v_expires_at
    ) then
      raise exception 'A session is after this package expires.' using errcode = '22023';
    end if;
    update package_purchases set status = 'active', purchased_at = now(), expires_at = v_expires_at
    where id = v_purchase.id;
  end if;

  with confirmed as (
    update bookings b set status = 'confirmed'
    from order_items oi
    where oi.id = b.order_item_id and oi.order_id = p_order_id and b.status = 'pending_payment'
    returning b.id
  )
  select coalesce(array_agg(id), '{}') into v_booking_ids from confirmed;

  update orders set status = 'paid' where id = p_order_id;

  return jsonb_build_object('purchase_id', v_purchase.id, 'expires_at', v_expires_at, 'booking_ids', to_jsonb(v_booking_ids));
end;
$$;

-- The checkout didn't complete (declined card, abandoned): kept for history,
-- marked failed, its held sessions cancelled so the slots are free. Returns
-- false when it wasn't pending any more.
create or replace function fail_checkout(p_order_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
begin
  select status into v_status from orders where id = p_order_id for update;
  if not found or v_status <> 'pending' then
    return false;
  end if;

  -- A card checkout's sessions are held; a check order's are confirmed as
  -- soon as it's made, so releasing one has to cancel those too.
  update bookings b set status = 'cancelled'
  from order_items oi
  where oi.id = b.order_item_id and oi.order_id = p_order_id
    and b.status in ('pending_payment', 'confirmed');
  update package_purchases set status = 'failed' where order_id = p_order_id and status = 'pending';
  update orders set status = 'failed' where id = p_order_id;
  return true;
end;
$$;

drop function if exists confirm_package_checkout(uuid);
drop function if exists fail_package_checkout(uuid);

-- Package checkout, with the package's own access check (migration 0034).
create or replace function create_package_checkout(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_package packages%rowtype;
  v_provider text := p ->> 'payment_provider';
  v_is_check boolean := (p ->> 'payment_provider') = 'check';
  v_profile_id uuid := (p ->> 'profile_id')::uuid;
  v_validity int;
  v_customer_id uuid;
  v_order orders%rowtype;
  v_purchase_id uuid;
  v_expires_at timestamptz;
  v_rule record;
  v_count int;
  v_session jsonb;
  v_item_id uuid;
  v_booking_ids uuid[] := '{}';
  v_billing jsonb := coalesce(p -> 'billing', '{}'::jsonb);
begin
  if v_provider is null or v_provider not in ('authnet', 'stripe', 'check') then
    raise exception 'Choose a payment method.' using errcode = '22023';
  end if;
  if not exists (select 1 from profiles where id = v_profile_id) then
    raise exception 'Sign in to buy a package.' using errcode = '42501';
  end if;

  select * into v_package from packages where id = (p ->> 'package_id')::uuid and active;
  if not found then
    raise exception 'This package isn''t available.' using errcode = 'P0002';
  end if;
  -- An invitation-only package can only be bought by someone granted it.
  if v_package.restricted
     and not person_has_package_access(p -> 'buyer' ->> 'name', p -> 'buyer' ->> 'email', v_package.id) then
    raise exception 'This package isn''t available.' using errcode = '42501';
  end if;
  select package_validity_days into v_validity from organizations where id = v_package.organization_id;

  if exists (
    select 1 from jsonb_array_elements(coalesce(p -> 'sessions', '[]'::jsonb)) s
    where not exists (
      select 1 from package_services ps
      where ps.package_id = v_package.id and ps.service_id = (s ->> 'service_id')::uuid
    )
  ) then
    raise exception 'A session is for a lesson that isn''t in this package.' using errcode = '22023';
  end if;

  for v_rule in
    select ps.service_id, ps.quantity, ps.min_at_checkout, s.name
    from package_services ps join services s on s.id = ps.service_id
    where ps.package_id = v_package.id
    order by ps.sort_order, s.name
  loop
    select count(*) into v_count
    from jsonb_array_elements(coalesce(p -> 'sessions', '[]'::jsonb)) s
    where (s ->> 'service_id')::uuid = v_rule.service_id;
    if v_count < v_rule.min_at_checkout then
      raise exception '%: schedule at least % at checkout (% scheduled).', v_rule.name, v_rule.min_at_checkout, v_count
        using errcode = '22023';
    end if;
    if v_count > v_rule.quantity then
      raise exception '%: this package includes % (% scheduled).', v_rule.name, v_rule.quantity, v_count
        using errcode = '22023';
    end if;
  end loop;

  v_customer_id := package_order_customer(p -> 'buyer');

  insert into orders (
    customer_id, profile_id, status, subtotal_cents, total_cents, payment_provider, notes, terms_accepted_at,
    billing_first_name, billing_last_name, billing_company, billing_address_line1, billing_address_line2,
    billing_city, billing_state, billing_postal_code, billing_country, billing_phone, billing_email
  )
  values (
    v_customer_id, v_profile_id, 'pending', v_package.price_cents, v_package.price_cents, v_provider,
    nullif(trim(p ->> 'notes'), ''), now(),
    nullif(trim(v_billing ->> 'first_name'), ''), nullif(trim(v_billing ->> 'last_name'), ''),
    nullif(trim(v_billing ->> 'company'), ''), nullif(trim(v_billing ->> 'address_line1'), ''),
    nullif(trim(v_billing ->> 'address_line2'), ''), nullif(trim(v_billing ->> 'city'), ''),
    nullif(trim(v_billing ->> 'state'), ''), nullif(trim(v_billing ->> 'postal_code'), ''),
    nullif(trim(v_billing ->> 'country'), ''), nullif(trim(v_billing ->> 'phone'), ''),
    nullif(trim(v_billing ->> 'email'), '')
  )
  returning * into v_order;

  if v_is_check then
    v_expires_at := now() + make_interval(days => v_validity);
  end if;

  insert into package_purchases (package_id, organization_id, order_id, profile_id, package_name, price_cents,
                                 status, purchased_at, expires_at)
  values (v_package.id, v_package.organization_id, v_order.id, v_profile_id, v_package.name, v_package.price_cents,
          case when v_is_check then 'active' else 'pending' end,
          case when v_is_check then now() end, v_expires_at)
  returning id into v_purchase_id;

  insert into package_purchase_items (purchase_id, service_id, quantity, min_at_checkout)
  select v_purchase_id, service_id, quantity, min_at_checkout
  from package_services where package_id = v_package.id;

  insert into order_items (order_id, package_purchase_id, quantity, unit_price_cents)
  values (v_order.id, v_purchase_id, 1, v_package.price_cents);

  for v_session in select * from jsonb_array_elements(coalesce(p -> 'sessions', '[]'::jsonb))
  loop
    select id into v_item_id from package_purchase_items
    where purchase_id = v_purchase_id and service_id = (v_session ->> 'service_id')::uuid;
    if v_is_check and (v_session ->> 'starts_at')::timestamptz >= v_expires_at then
      raise exception 'A session is after this package expires.' using errcode = '22023';
    end if;
    v_booking_ids := v_booking_ids || package_session_insert(
      v_order.id, v_item_id, (v_session ->> 'service_id')::uuid, v_session,
      case when v_is_check then 'confirmed' else 'pending_payment' end
    );
  end loop;

  return jsonb_build_object(
    'order_id', v_order.id,
    'order_number', v_order.order_number,
    'purchase_id', v_purchase_id,
    'price_cents', v_package.price_cents,
    'organization_id', v_package.organization_id,
    'booking_ids', to_jsonb(v_booking_ids)
  );
end;
$$;

revoke execute on function create_lesson_checkout(jsonb) from public, anon, authenticated;
revoke execute on function lesson_session_insert(uuid, uuid, int, jsonb, text) from public, anon, authenticated;
revoke execute on function confirm_checkout(uuid) from public, anon, authenticated;
revoke execute on function fail_checkout(uuid) from public, anon, authenticated;
revoke execute on function max_sessions_per_order() from public;
grant execute on function create_lesson_checkout(jsonb) to service_role;
grant execute on function confirm_checkout(uuid) to service_role;
grant execute on function fail_checkout(uuid) to service_role;
grant execute on function max_sessions_per_order() to anon, authenticated, service_role;
