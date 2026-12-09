-- ─────────────────────────────────────────────
-- BUYING SERVICES THAT AREN'T SCHEDULED
-- A service in a service category that isn't scheduled (a Custom Painted
-- Helmet) is bought, not booked: a quantity, from one provider of one
-- organization, with the customer's notes on the order. No booking,
-- location, time or riders.
--
-- With no booking behind the line, the order line itself names the provider
-- doing the work, which is how the order knows its organization.
-- ─────────────────────────────────────────────

-- The only foreign key from order_items to providers, so embeds stay
-- unambiguous for bookings → providers; order_items → providers has to be
-- named (providers!order_items_provider_id_fkey), since bookings also links
-- the two.
alter table order_items add column provider_id uuid references providers(id);
create index order_items_provider on order_items (provider_id) where provider_id is not null;

-- A line for a service that isn't scheduled names its provider; any other
-- line doesn't (its bookings do).
create or replace function order_item_provider_matches_service()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_scheduled boolean;
begin
  if new.service_id is null then
    if new.provider_id is not null then
      raise exception 'Only a service line names its provider.' using errcode = '23514';
    end if;
    return new;
  end if;
  select sc.scheduled into v_scheduled
    from services s
    join lesson_categories c on c.id = s.category_id
    join service_categories sc on sc.id = c.service_category_id
   where s.id = new.service_id;
  if v_scheduled and new.provider_id is not null then
    raise exception 'A scheduled service''s provider is on its bookings, not its order line.' using errcode = '23514';
  end if;
  if not v_scheduled and new.provider_id is null then
    raise exception 'A service that isn''t scheduled needs the provider who does it.' using errcode = '23514';
  end if;
  return new;
end;
$$;

revoke execute on function order_item_provider_matches_service() from public, anon, authenticated;

create trigger trg_order_items_provider_matches_service
  before insert or update of service_id, provider_id on order_items
  for each row execute function order_item_provider_matches_service();

-- ─────────────────────────────────────────────
-- WHO AN ORDER BELONGS TO
-- ─────────────────────────────────────────────
create or replace function order_organization(p_order_id uuid)
returns uuid
language sql
stable
set search_path = public
as $$
  select coalesce(
    (select pp.organization_id
       from order_items oi
       join package_purchases pp on pp.id = oi.package_purchase_id
      where oi.order_id = p_order_id
      limit 1),
    (select pp.organization_id from package_purchases pp where pp.order_id = p_order_id limit 1),
    (select c.organization_id
       from order_items oi
       join bookings b on b.order_item_id = oi.id
       join providers c on c.id = b.provider_id
      where oi.order_id = p_order_id
      order by b.starts_at, b.id
      limit 1),
    (select c.organization_id
       from order_items oi
       join providers c on c.id = oi.provider_id
      where oi.order_id = p_order_id
      limit 1),
    (select c.organization_id
       from order_items oi
       join bookings b on b.id = oi.extends_booking_id
       join providers c on c.id = b.provider_id
      where oi.order_id = p_order_id
      limit 1),
    (select e.organization_id
       from event_registrations er
       join events e on e.id = er.event_id
      where er.order_id = p_order_id
      limit 1),
    (select o.imported_organization_id from orders o where o.id = p_order_id)
  );
$$;

create or replace function order_timezone(p_order_id uuid)
returns text
language sql
stable
set search_path = public
as $$
  select coalesce(
    (select c.timezone
       from order_items oi
       join bookings b on b.order_item_id = oi.id
       join providers c on c.id = b.provider_id
      where oi.order_id = p_order_id
      order by b.starts_at, b.id
      limit 1),
    (select o.timezone
       from order_items oi
       join providers c on c.id = oi.provider_id
       join organizations o on o.id = c.organization_id
      where oi.order_id = p_order_id
      limit 1),
    (select o.timezone
       from event_registrations er
       join events e on e.id = er.event_id
       join organizations o on o.id = e.organization_id
      where er.order_id = p_order_id
      limit 1),
    (select o.timezone
       from package_purchases pp
       join organizations o on o.id = pp.organization_id
      where pp.order_id = p_order_id
      limit 1),
    (select org.timezone
       from orders ord
       join organizations org on org.id = ord.imported_organization_id
      where ord.id = p_order_id),
    (select default_timezone from site_settings)
  );
$$;

-- ─────────────────────────────────────────────
-- WHAT CAN BE ORDERED
-- Every way to buy a service that isn't scheduled: from which provider, at
-- which organization, for how much. Customers start from a service, a
-- provider (any of the person's records), or neither. Invitation-only
-- services aren't sold this way.
-- ─────────────────────────────────────────────
create or replace function site_service_offers(p_service_id uuid default null, p_provider_id uuid default null)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'service_id', s.id,
    'service_name', s.name,
    'description', s.description,
    'category_name', c.name,
    'service_category_name', sc.name,
    'provider_id', p.id,
    'provider_name', p.name,
    'organization_id', o.id,
    'organization_name', o.name,
    'price_cents', os.price_cents
  ) order by sc.sort_order, c.sort_order, s.sort_order, s.name, o.name, p.name), '[]'::jsonb)
    from services s
    join lesson_categories c on c.id = s.category_id
    join service_categories sc on sc.id = c.service_category_id
    join provider_services ps on ps.service_id = s.id
    join providers p on p.id = ps.provider_id
    join organizations o on o.id = p.organization_id
    join organization_services os on os.organization_id = o.id and os.service_id = s.id
   where s.active
     and not s.restricted
     and not sc.scheduled
     and os.active
     and p.active
     and o.active
     and (p_service_id is null or s.id = p_service_id)
     and (p_provider_id is null
          or p.person_id = (select person_id from providers where id = p_provider_id));
$$;

revoke execute on function site_service_offers(uuid, uuid) from public;
grant execute on function site_service_offers(uuid, uuid) to anon, authenticated, service_role;

-- ─────────────────────────────────────────────
-- COUPONS SEE A SERVICE ORDER AS ITS UNITS
-- One line per unit, like one per session, so a coupon limited to a
-- service or provider applies to it; one limited to locations doesn't.
-- ─────────────────────────────────────────────
create or replace function checkout_coupon_lines(p jsonb)
returns jsonb
language plpgsql
stable
set search_path = public
as $$
declare
  v_package_id uuid := nullif(coalesce(p #>> '{item,package_id}', p ->> 'package_id'), '')::uuid;
  v_service_id uuid := nullif(coalesce(p #>> '{item,service_id}', p ->> 'service_id'), '')::uuid;
  v_kind text := coalesce(p #>> '{item,kind}', p ->> 'kind');
  v_provider_id uuid := nullif(coalesce(p #>> '{item,provider_id}', p ->> 'provider_id'), '')::uuid;
  v_quantity int := coalesce(nullif(coalesce(p #>> '{item,quantity}', p ->> 'quantity'), '')::int, 1);
  v_package packages%rowtype;
  v_organization_id uuid;
  v_lines jsonb := '[]';
  v_session jsonb;
begin
  if v_package_id is not null then
    select * into v_package from packages where id = v_package_id and active;
    if not found then
      raise exception 'This package isn''t available.' using errcode = 'P0002';
    end if;
    return jsonb_build_object(
      'organization_id', v_package.organization_id,
      'lines', jsonb_build_array(jsonb_build_object(
        'kind', 'package', 'package_id', v_package.id, 'amount_cents', v_package.price_cents))
    );
  end if;

  if v_kind = 'service' then
    select organization_id into v_organization_id from providers where id = v_provider_id;
    for i in 1 .. greatest(least(v_quantity, max_sessions_per_order()), 1) loop
      v_lines := v_lines || jsonb_build_object(
        'kind', 'lesson',
        'service_id', v_service_id,
        'provider_id', v_provider_id,
        'location_id', null,
        'amount_cents', coalesce(lesson_price_cents(v_service_id, v_provider_id), 0)
      );
    end loop;
    return jsonb_build_object('organization_id', v_organization_id, 'lines', v_lines);
  end if;

  for v_session in select * from jsonb_array_elements(coalesce(p -> 'sessions', '[]'::jsonb)) loop
    if v_organization_id is null then
      select organization_id into v_organization_id from providers where id = (v_session ->> 'provider_id')::uuid;
    end if;
    v_lines := v_lines || jsonb_build_object(
      'kind', 'lesson',
      'service_id', v_service_id,
      'provider_id', v_session ->> 'provider_id',
      'location_id', v_session ->> 'location_id',
      'amount_cents', coalesce(lesson_price_cents(v_service_id, (v_session ->> 'provider_id')::uuid), 0)
    );
  end loop;
  return jsonb_build_object('organization_id', v_organization_id, 'lines', v_lines);
end;
$$;

-- ─────────────────────────────────────────────
-- THE CHECKOUT
-- p: { service_id, provider_id, quantity, profile_id, payment_provider,
--      buyer, billing, notes, coupon_code }. Priced here, as
-- create_lesson_checkout prices sessions. Card: the order waits for payment
-- (confirm_checkout / fail_checkout handle it as they do any order). Check:
-- unpaid until the check arrives. A coupon to $0: paid now.
-- ─────────────────────────────────────────────
create or replace function create_service_checkout(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_service services%rowtype;
  v_payment text := p ->> 'payment_provider';
  v_profile_id uuid := nullif(p ->> 'profile_id', '')::uuid;
  v_provider_id uuid := nullif(p ->> 'provider_id', '')::uuid;
  v_quantity int;
  v_organization_id uuid;
  v_price int;
  v_total int;
  v_customer_id uuid;
  v_order orders%rowtype;
  v_billing jsonb := coalesce(p -> 'billing', '{}'::jsonb);
  v_quote jsonb;
  v_discount int := 0;
  v_free boolean := false;
begin
  if v_payment is null or v_payment not in ('authnet', 'stripe', 'check') then
    raise exception 'Choose a payment method.' using errcode = '22023';
  end if;
  begin
    v_quantity := coalesce(nullif(p ->> 'quantity', '')::int, 1);
  exception when others then
    raise exception 'Choose how many you want.' using errcode = '22023';
  end;
  if v_quantity < 1 then
    raise exception 'Choose how many you want.' using errcode = '22023';
  end if;
  if v_quantity > max_sessions_per_order() then
    raise exception 'You can order at most % at a time.', max_sessions_per_order() using errcode = '22023';
  end if;

  select s.* into v_service
    from services s
    join lesson_categories c on c.id = s.category_id
    join service_categories sc on sc.id = c.service_category_id
   where s.id = (p ->> 'service_id')::uuid and s.active and not s.restricted and not sc.scheduled;
  if not found then
    raise exception 'This service isn''t available to order.' using errcode = 'P0002';
  end if;

  select p2.organization_id into v_organization_id
    from providers p2 join organizations o on o.id = p2.organization_id
   where p2.id = v_provider_id and p2.active and o.active;
  v_price := lesson_price_cents(v_service.id, v_provider_id);
  if v_organization_id is null or v_price is null then
    raise exception '%: this service isn''t available from this provider.', v_service.name using errcode = '22023';
  end if;
  v_total := v_price * v_quantity;

  if nullif(trim(p ->> 'coupon_code'), '') is not null then
    v_quote := coupon_quote(p ->> 'coupon_code', v_organization_id, p -> 'buyer' ->> 'email',
                            checkout_coupon_lines(jsonb_build_object(
                              'kind', 'service', 'service_id', v_service.id,
                              'provider_id', v_provider_id, 'quantity', v_quantity)) -> 'lines');
    v_discount := (v_quote ->> 'discount_cents')::int;
    v_free := v_total - v_discount = 0;
  end if;

  v_customer_id := package_order_customer(p -> 'buyer');

  insert into orders (
    customer_id, profile_id, status, subtotal_cents, discount_cents, total_cents, payment_provider, notes, terms_accepted_at,
    paid_at, coupon_id, coupon_code, discount_reduces_commission,
    billing_first_name, billing_last_name, billing_company, billing_address_line1, billing_address_line2,
    billing_city, billing_state, billing_postal_code, billing_country, billing_phone, billing_email
  )
  values (
    v_customer_id, v_profile_id, case when v_free then 'paid' else 'pending' end,
    v_total, v_discount, v_total - v_discount, case when v_free then 'coupon' else v_payment end,
    nullif(trim(p ->> 'notes'), ''), now(),
    case when v_free then now() end,
    (v_quote ->> 'coupon_id')::uuid, v_quote ->> 'code', coalesce((v_quote ->> 'reduces_commission')::boolean, true),
    nullif(trim(v_billing ->> 'first_name'), ''), nullif(trim(v_billing ->> 'last_name'), ''),
    nullif(trim(v_billing ->> 'company'), ''), nullif(trim(v_billing ->> 'address_line1'), ''),
    nullif(trim(v_billing ->> 'address_line2'), ''), nullif(trim(v_billing ->> 'city'), ''),
    nullif(trim(v_billing ->> 'state'), ''), nullif(trim(v_billing ->> 'postal_code'), ''),
    nullif(trim(v_billing ->> 'country'), ''), nullif(trim(v_billing ->> 'phone'), ''),
    nullif(trim(v_billing ->> 'email'), '')
  )
  returning * into v_order;

  -- The line's discount is the sum of its units' (coupon_quote prices each).
  insert into order_items (order_id, service_id, provider_id, quantity, unit_price_cents, discount_cents)
  values (
    v_order.id, v_service.id, v_provider_id, v_quantity, v_price,
    coalesce((select sum(d::int) from jsonb_array_elements_text(v_quote -> 'line_discounts') d), 0)
  );

  return jsonb_build_object(
    'order_id', v_order.id,
    'order_number', v_order.order_number,
    'organization_id', v_organization_id,
    'subtotal_cents', v_total,
    'discount_cents', v_discount,
    'total_cents', v_total - v_discount,
    'paid', v_free,
    'booking_ids', '[]'::jsonb
  );
end;
$$;

revoke execute on function create_service_checkout(jsonb) from public, anon, authenticated;
grant execute on function create_service_checkout(jsonb) to service_role;

-- /order is the order page, so no website page may take it.
create or replace function reserved_page_slugs()
returns text[]
language sql
immutable
as $$
  select array[
    'account', 'admin', 'api', 'assets', 'auth', 'booking', 'calendar', 'cart',
    'check-payments', 'checkout', 'checkout-message', 'coach', 'provider', 'providers',
    'commissions', 'confirmation', 'coupons', 'customers', 'dashboard', 'events',
    'forgot-password', 'forms-qr-codes', 'forms-status', 'google-connect', 'lesson-pricing',
    'login', 'manage-riders', 'order', 'orders', 'organization-profile', 'packages', 'pages', 'payments',
    'required-forms-popup', 'required-forms-text',
    'scheduling', 'setup', 'sign-up', 'sign-up-success', 'update-password'
  ];
$$;
