-- Coupons
--
-- A coupon is a code a customer enters at checkout for money off. Everything
-- about it is the organization's to set (Coupons page, manage-coupons):
--
--   what it takes off   a percentage (basis points), optionally capped at an
--                       amount; or a fixed amount, either once per order or
--                       off each line it applies to (each session, the
--                       package, each event registration)
--   what it applies to  lessons, packages and/or events; narrowed, when the
--                       lists are not empty, to particular lessons, lesson
--                       categories, packages, events, coaches or locations
--   who can use it      anyone, or only the customer emails listed
--   when                from starts_on to ends_on, inclusive, as dates in the
--                       selling organization's timezone
--   how often           a total number of uses, and a number per customer
--   minimum             the least the lines it applies to must come to
--   commission          whether commission reports work from the discounted
--                       amount (what was actually paid) or the full price
--
-- A coupon belongs to one organization, or (organization_id null, site
-- admins only) to every organization. An order is one organization's sale,
-- so it carries at most one coupon.
--
-- On the order the discount is its own line: subtotal, then the discount,
-- then the total — total = subtotal − discount, enforced below. The discount
-- is also spread over the order's lines (order_items.discount_cents, largest
-- remainder, so the lines add up to the order's discount exactly), which is
-- what QuickBooks and commission reports read per line.
--
-- A use is an order carrying the coupon that has not failed or been
-- cancelled: an abandoned checkout gives its use back. The limits are
-- enforced by a trigger on orders, under a lock on the coupon, so two
-- checkouts racing for the last use cannot both get it.
--
-- A coupon that takes an order to $0 needs no payment: the order is paid
-- there and then, with payment_provider 'coupon'.

-- ---------------------------------------------------------------------------
-- coupons
-- ---------------------------------------------------------------------------

create table coupons (
  id                            uuid primary key default gen_random_uuid(),
  organization_id               uuid references organizations(id) on delete cascade,
  code                          text not null check (code ~ '^[A-Za-z0-9_-]{3,40}$'),
  description                   text,
  active                        boolean not null default true,

  discount_type                 text not null check (discount_type in ('percent', 'amount')),
  percent_bps                   integer check (percent_bps between 1 and 10000),
  amount_cents                  integer check (amount_cents > 0),
  amount_per                    text not null default 'order' check (amount_per in ('order', 'item')),
  max_discount_cents            integer check (max_discount_cents > 0),
  min_subtotal_cents            integer not null default 0 check (min_subtotal_cents >= 0),

  applies_to_lessons            boolean not null default true,
  applies_to_packages           boolean not null default true,
  applies_to_events             boolean not null default true,
  service_ids                   uuid[] not null default '{}',
  lesson_category_ids           uuid[] not null default '{}',
  package_ids                   uuid[] not null default '{}',
  event_ids                     uuid[] not null default '{}',
  coach_ids                     uuid[] not null default '{}',
  location_ids                  uuid[] not null default '{}',
  customer_emails               text[] not null default '{}',

  starts_on                     date,
  ends_on                       date,
  max_uses                      integer check (max_uses > 0),
  max_uses_per_customer         integer check (max_uses_per_customer > 0),

  reduces_commission            boolean not null default true,

  created_at                    timestamptz not null default now(),
  updated_at                    timestamptz not null default now(),
  created_by                    uuid,

  constraint coupons_percent_has_rate check ((discount_type = 'percent') = (percent_bps is not null)),
  constraint coupons_amount_has_amount check ((discount_type = 'amount') = (amount_cents is not null)),
  constraint coupons_applies_to_something check (applies_to_lessons or applies_to_packages or applies_to_events),
  constraint coupons_dates_in_order check (ends_on is null or starts_on is null or ends_on >= starts_on),
  constraint coupons_emails_lowercase check (customer_emails = lower(customer_emails::text)::text[])
);

comment on table coupons is
  'Codes customers enter at checkout for money off. See migration coupons for every setting.';
comment on column coupons.organization_id is 'Whose sales it applies to. Null: every organization (site admins only).';
comment on column coupons.percent_bps is 'Percent off in basis points: 1000 = 10%.';
comment on column coupons.amount_per is
  'For an amount off: once per order (order) or off each line it applies to (item): each session, the package, each event registration.';
comment on column coupons.max_discount_cents is 'The most it can take off one order. Null: no cap.';
comment on column coupons.min_subtotal_cents is 'The least the lines it applies to must add up to.';
comment on column coupons.starts_on is 'First day it can be used, in the selling organization''s timezone.';
comment on column coupons.ends_on is 'Last day it can be used, inclusive, in the selling organization''s timezone.';
comment on column coupons.customer_emails is 'Only these buyers (lowercase) may use it. Empty: anyone.';
comment on column coupons.reduces_commission is
  'True: commission reports work from what was paid after the discount. False: from the full price, as if no coupon had been used.';

-- A code is unique within its organization, and among the every-organization
-- ones, ignoring case. An organization's own code wins over an
-- every-organization one with the same text (coupon_quote).
create unique index coupons_code_unique
  on coupons (coalesce(organization_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(code));

alter table coupons enable row level security;
grant select, insert, update, delete on coupons to service_role;

-- ---------------------------------------------------------------------------
-- The discount on orders and their lines
-- ---------------------------------------------------------------------------

alter table orders
  add column coupon_id uuid references coupons(id) on delete restrict,
  add column coupon_code text,
  add column discount_cents integer not null default 0,
  add column discount_reduces_commission boolean not null default true;

comment on column orders.coupon_code is 'The code as the customer entered it, kept as it was when the order was made.';
comment on column orders.discount_cents is 'Taken off the subtotal by the coupon: total = subtotal − discount.';
comment on column orders.discount_reduces_commission is
  'The coupon''s commission setting when the order was made: whether commission works from the discounted total.';

alter table orders
  add constraint orders_discount_valid
    check (discount_cents = 0 or (discount_cents > 0 and discount_cents <= subtotal_cents)),
  add constraint orders_discount_has_coupon
    check ((coupon_id is null) = (coupon_code is null) and (discount_cents = 0 or coupon_id is not null)),
  -- Imported orders keep the old site's figures, which follow other rules.
  add constraint orders_total_is_subtotal_less_discount
    check (imported_from is not null or total_cents = subtotal_cents - discount_cents);

alter table orders drop constraint orders_payment_provider_check;
alter table orders add constraint orders_payment_provider_check
  check (payment_provider = any (array['authnet', 'stripe', 'check', 'package_credit', 'coupon']));

create index orders_coupon_idx on orders (coupon_id) where coupon_id is not null;

alter table order_items
  add column discount_cents integer not null default 0;
alter table order_items
  add constraint order_items_discount_valid
    check (discount_cents = 0 or (discount_cents > 0 and discount_cents <= quantity * unit_price_cents));
comment on column order_items.discount_cents is
  'This line''s share of the order''s coupon discount. An order''s lines add up to its discount_cents.';

-- An order with lines has its discount spread over them, exactly. Checked at
-- commit: the order is written before its lines.
create or replace function enforce_order_discount_lines()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_order_id uuid;
  v_discount integer;
  v_lines integer;
  v_line_discount integer;
begin
  if tg_table_name = 'orders' then
    v_order_id := new.id;
  elsif tg_op = 'DELETE' then
    v_order_id := old.order_id;
  else
    v_order_id := new.order_id;
  end if;

  select discount_cents into v_discount from orders where id = v_order_id;
  if not found then
    return null;
  end if;
  select count(*), coalesce(sum(discount_cents), 0) into v_lines, v_line_discount
  from order_items where order_id = v_order_id;
  if v_lines > 0 and v_line_discount <> v_discount then
    raise exception 'Order % has a discount of % cents but its lines carry % cents.', v_order_id, v_discount, v_line_discount
      using errcode = '23514';
  end if;
  return null;
end;
$$;

create constraint trigger trg_orders_discount_lines
  after insert or update of discount_cents on orders
  deferrable initially deferred
  for each row execute function enforce_order_discount_lines();

create constraint trigger trg_order_items_discount_lines
  after insert or update of discount_cents, order_id or delete on order_items
  deferrable initially deferred
  for each row execute function enforce_order_discount_lines();

-- ---------------------------------------------------------------------------
-- Uses
-- ---------------------------------------------------------------------------

-- How many times a coupon has been used, and by this buyer.
create or replace function coupon_uses(p_coupon_id uuid, p_buyer_email text, p_except_order_id uuid default null)
returns table (total integer, by_buyer integer)
language sql
stable
set search_path = public
as $$
  select
    count(*)::integer,
    count(*) filter (where lower(c.email) = lower(trim(p_buyer_email)))::integer
  from orders o
  join customers c on c.id = o.customer_id
  where o.coupon_id = p_coupon_id
    and o.status not in ('failed', 'cancelled')
    and o.id is distinct from p_except_order_id;
$$;

-- The limits, at the moment an order takes a use: when it is made with the
-- coupon, or a failed or cancelled one comes back to life.
create or replace function enforce_coupon_limits()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_coupon coupons%rowtype;
  v_email text;
  v_uses record;
begin
  if new.coupon_id is null or new.status in ('failed', 'cancelled') then
    return new;
  end if;
  if tg_op = 'UPDATE'
     and old.coupon_id is not distinct from new.coupon_id
     and old.status not in ('failed', 'cancelled') then
    return new;
  end if;

  -- Serializes every order taking a use of this coupon.
  select * into v_coupon from coupons where id = new.coupon_id for update;
  select email into v_email from customers where id = new.customer_id;
  select * into v_uses from coupon_uses(new.coupon_id, v_email, new.id);

  if v_coupon.max_uses is not null and v_uses.total >= v_coupon.max_uses then
    raise exception 'The coupon % has been used up.', upper(v_coupon.code) using errcode = '22023';
  end if;
  if v_coupon.max_uses_per_customer is not null and v_uses.by_buyer >= v_coupon.max_uses_per_customer then
    raise exception 'You''ve already used the coupon % as many times as it allows.', upper(v_coupon.code) using errcode = '22023';
  end if;
  return new;
end;
$$;

create trigger trg_orders_coupon_limits
  before insert or update of coupon_id, status on orders
  for each row execute function enforce_coupon_limits();

-- ---------------------------------------------------------------------------
-- Pricing a coupon
-- ---------------------------------------------------------------------------

-- p_total split over p_weights in proportion, by largest remainder, so the
-- shares add up to p_total exactly. No share exceeds its weight while p_total
-- is at most the weights' sum.
create or replace function allocate_cents(p_total integer, p_weights integer[])
returns integer[]
language plpgsql
immutable
set search_path = public
as $$
declare
  v_n integer := coalesce(array_length(p_weights, 1), 0);
  v_sum bigint := 0;
  v_out integer[] := '{}';
  v_rem numeric[] := '{}';
  v_exact numeric;
  v_left integer;
  v_best integer;
  i integer;
begin
  if v_n = 0 then
    return v_out;
  end if;
  for i in 1..v_n loop
    v_sum := v_sum + greatest(p_weights[i], 0);
  end loop;
  if v_sum = 0 or p_total <= 0 then
    return array_fill(0, array[v_n]);
  end if;
  v_left := p_total;
  for i in 1..v_n loop
    v_exact := p_total::numeric * greatest(p_weights[i], 0) / v_sum;
    v_out[i] := floor(v_exact);
    v_rem[i] := v_exact - floor(v_exact);
    v_left := v_left - v_out[i];
  end loop;
  while v_left > 0 loop
    v_best := null;
    for i in 1..v_n loop
      if p_weights[i] > 0 and v_rem[i] >= 0 and (v_best is null or v_rem[i] > v_rem[v_best]) then
        v_best := i;
      end if;
    end loop;
    exit when v_best is null;
    v_out[v_best] := v_out[v_best] + 1;
    v_rem[v_best] := -1;
    v_left := v_left - 1;
  end loop;
  return v_out;
end;
$$;

-- What a coupon takes off an order, or why it can't be used (22023, worded
-- for the customer).
--
--   p_lines: [{ kind: 'lesson' | 'package' | 'event', amount_cents,
--               service_id?, package_id?, event_id?, coach_id?, location_id? }]
--
-- Returns { coupon_id, code, discount_cents, reduces_commission,
--           line_discounts: [cents per line, in p_lines' order], description }.
--
-- Lessons are matched by lesson, lesson category, coach and location; a
-- package by package; an event by event, coach and location. A list left
-- empty on the coupon doesn't narrow anything.
create or replace function coupon_quote(p_code text, p_organization_id uuid, p_buyer_email text, p_lines jsonb)
returns jsonb
language plpgsql
stable
set search_path = public
as $$
declare
  v_coupon coupons%rowtype;
  v_today date;
  v_uses record;
  v_line jsonb;
  v_n integer := jsonb_array_length(coalesce(p_lines, '[]'::jsonb));
  v_amounts integer[] := '{}';
  v_weights integer[] := '{}';
  v_eligible_total integer := 0;
  v_discount integer;
  v_shares integer[];
  v_kind text;
  v_ok boolean;
  v_category uuid;
  i integer := 0;
  v_invalid constant text := 'That coupon code isn''t valid.';
begin
  if nullif(trim(p_code), '') is null then
    raise exception 'Enter a coupon code.' using errcode = '22023';
  end if;

  -- The organization's own code first, then an every-organization one.
  select * into v_coupon
  from coupons
  where lower(code) = lower(trim(p_code))
    and (organization_id = p_organization_id or organization_id is null)
  order by organization_id nulls last
  limit 1;
  if not found or not v_coupon.active then
    raise exception '%', v_invalid using errcode = '22023';
  end if;
  if cardinality(v_coupon.customer_emails) > 0
     and not (lower(trim(coalesce(p_buyer_email, ''))) = any (v_coupon.customer_emails)) then
    raise exception '%', v_invalid using errcode = '22023';
  end if;

  v_today := (now() at time zone coalesce(
    (select timezone from organizations where id = p_organization_id),
    (select default_timezone from site_settings)
  ))::date;
  if v_coupon.starts_on is not null and v_today < v_coupon.starts_on then
    raise exception 'That coupon can be used from %.', to_char(v_coupon.starts_on, 'FMMonth FMDD, YYYY') using errcode = '22023';
  end if;
  if v_coupon.ends_on is not null and v_today > v_coupon.ends_on then
    raise exception 'That coupon expired on %.', to_char(v_coupon.ends_on, 'FMMonth FMDD, YYYY') using errcode = '22023';
  end if;

  select * into v_uses from coupon_uses(v_coupon.id, p_buyer_email);
  if v_coupon.max_uses is not null and v_uses.total >= v_coupon.max_uses then
    raise exception 'That coupon has been used up.' using errcode = '22023';
  end if;
  if v_coupon.max_uses_per_customer is not null and v_uses.by_buyer >= v_coupon.max_uses_per_customer then
    raise exception 'You''ve already used that coupon as many times as it allows.' using errcode = '22023';
  end if;

  for v_line in select * from jsonb_array_elements(coalesce(p_lines, '[]'::jsonb)) loop
    i := i + 1;
    v_kind := v_line ->> 'kind';
    v_amounts[i] := greatest(coalesce((v_line ->> 'amount_cents')::integer, 0), 0);
    if v_kind = 'lesson' then
      select category_id into v_category from services where id = (v_line ->> 'service_id')::uuid;
      v_ok := v_coupon.applies_to_lessons
        and (cardinality(v_coupon.service_ids) = 0 or (v_line ->> 'service_id')::uuid = any (v_coupon.service_ids))
        and (cardinality(v_coupon.lesson_category_ids) = 0 or v_category = any (v_coupon.lesson_category_ids))
        and (cardinality(v_coupon.coach_ids) = 0 or (v_line ->> 'coach_id')::uuid = any (v_coupon.coach_ids))
        and (cardinality(v_coupon.location_ids) = 0 or (v_line ->> 'location_id')::uuid = any (v_coupon.location_ids));
    elsif v_kind = 'package' then
      v_ok := v_coupon.applies_to_packages
        and (cardinality(v_coupon.package_ids) = 0 or (v_line ->> 'package_id')::uuid = any (v_coupon.package_ids));
    elsif v_kind = 'event' then
      v_ok := v_coupon.applies_to_events
        and (cardinality(v_coupon.event_ids) = 0 or (v_line ->> 'event_id')::uuid = any (v_coupon.event_ids))
        and (cardinality(v_coupon.coach_ids) = 0 or (v_line ->> 'coach_id')::uuid = any (v_coupon.coach_ids))
        and (cardinality(v_coupon.location_ids) = 0 or (v_line ->> 'location_id')::uuid = any (v_coupon.location_ids));
    else
      v_ok := false;
    end if;
    v_weights[i] := case when coalesce(v_ok, false) then v_amounts[i] else 0 end;
    v_eligible_total := v_eligible_total + v_weights[i];
  end loop;

  if v_eligible_total = 0 then
    raise exception 'That coupon doesn''t apply to anything in your order.' using errcode = '22023';
  end if;
  if v_eligible_total < v_coupon.min_subtotal_cents then
    raise exception 'That coupon needs at least $% of eligible purchases in your order.',
      to_char(v_coupon.min_subtotal_cents / 100.0, 'FM999,999,990.00') using errcode = '22023';
  end if;

  if v_coupon.discount_type = 'percent' then
    v_discount := round(v_eligible_total::numeric * v_coupon.percent_bps / 10000);
    if v_coupon.max_discount_cents is not null then
      v_discount := least(v_discount, v_coupon.max_discount_cents);
    end if;
    v_shares := allocate_cents(v_discount, v_weights);
  elsif v_coupon.amount_per = 'order' then
    v_discount := least(v_coupon.amount_cents, v_eligible_total);
    if v_coupon.max_discount_cents is not null then
      v_discount := least(v_discount, v_coupon.max_discount_cents);
    end if;
    v_shares := allocate_cents(v_discount, v_weights);
  else
    -- So much off each line it applies to, never more than the line.
    v_shares := '{}';
    v_discount := 0;
    for i in 1..v_n loop
      v_shares[i] := case when v_weights[i] > 0 then least(v_coupon.amount_cents, v_weights[i]) else 0 end;
      v_discount := v_discount + v_shares[i];
    end loop;
    if v_coupon.max_discount_cents is not null and v_discount > v_coupon.max_discount_cents then
      v_discount := v_coupon.max_discount_cents;
      v_shares := allocate_cents(v_discount, v_shares);
    end if;
  end if;

  return jsonb_build_object(
    'coupon_id', v_coupon.id,
    'code', upper(v_coupon.code),
    'discount_cents', v_discount,
    'reduces_commission', v_coupon.reduces_commission,
    'line_discounts', to_jsonb(coalesce(v_shares, '{}')),
    'description', coupon_description(v_coupon)
  );
end;
$$;

-- "20% off", "$10 off each session", "15% off, up to $50".
create or replace function coupon_description(c coupons)
returns text
language sql
immutable
set search_path = public
as $$
  select
    case
      when c.discount_type = 'percent'
        then trim(trailing '.' from trim(trailing '0' from to_char(c.percent_bps / 100.0, 'FM990.00'))) || '% off'
      else '$' || to_char(c.amount_cents / 100.0, 'FM999,990.00') || ' off'
        || case when c.amount_per = 'item' then ' each' else '' end
    end
    || case when c.max_discount_cents is not null
         then ', up to $' || to_char(c.max_discount_cents / 100.0, 'FM999,990.00') else '' end;
$$;

-- The lines of a checkout as the coupon sees them, priced by the server:
-- one per session of a lesson, or the package. Takes the checkout function's
-- own payload ({ item: {kind, service_id | package_id}, sessions }) or the
-- create functions' ({ service_id | package_id, sessions }).
create or replace function checkout_coupon_lines(p jsonb)
returns jsonb
language plpgsql
stable
set search_path = public
as $$
declare
  v_package_id uuid := nullif(coalesce(p #>> '{item,package_id}', p ->> 'package_id'), '')::uuid;
  v_service_id uuid := nullif(coalesce(p #>> '{item,service_id}', p ->> 'service_id'), '')::uuid;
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

  for v_session in select * from jsonb_array_elements(coalesce(p -> 'sessions', '[]'::jsonb)) loop
    if v_organization_id is null then
      select organization_id into v_organization_id from coaches where id = (v_session ->> 'coach_id')::uuid;
    end if;
    v_lines := v_lines || jsonb_build_object(
      'kind', 'lesson',
      'service_id', v_service_id,
      'coach_id', v_session ->> 'coach_id',
      'location_id', v_session ->> 'location_id',
      'amount_cents', coalesce(lesson_price_cents(v_service_id, (v_session ->> 'coach_id')::uuid), 0)
    );
  end loop;
  return jsonb_build_object('organization_id', v_organization_id, 'lines', v_lines);
end;
$$;

-- The checkout page's preview: what the coupon would take off this cart.
create or replace function checkout_coupon_quote(p jsonb)
returns jsonb
language plpgsql
stable
set search_path = public
as $$
declare
  v_cart jsonb := checkout_coupon_lines(p);
  v_quote jsonb;
  v_subtotal integer;
begin
  v_quote := coupon_quote(p ->> 'coupon_code', (v_cart ->> 'organization_id')::uuid, p #>> '{buyer,email}', v_cart -> 'lines');
  select coalesce(sum((l ->> 'amount_cents')::integer), 0) into v_subtotal from jsonb_array_elements(v_cart -> 'lines') l;
  return v_quote || jsonb_build_object('subtotal_cents', v_subtotal, 'total_cents', v_subtotal - (v_quote ->> 'discount_cents')::integer);
end;
$$;

-- An event registration: one rider at the event's price.
create or replace function event_coupon_quote(p_event_id uuid, p_code text, p_buyer_email text)
returns jsonb
language plpgsql
stable
set search_path = public
as $$
declare
  v_event events%rowtype;
  v_quote jsonb;
begin
  select * into v_event from events where id = p_event_id;
  if not found then
    raise exception 'Event not found.' using errcode = 'P0002';
  end if;
  v_quote := coupon_quote(p_code, v_event.organization_id, p_buyer_email, jsonb_build_array(jsonb_build_object(
    'kind', 'event', 'event_id', v_event.id, 'coach_id', v_event.coach_id, 'location_id', v_event.location_id,
    'amount_cents', coalesce(v_event.price_cents, 0))));
  return v_quote || jsonb_build_object(
    'subtotal_cents', coalesce(v_event.price_cents, 0),
    'total_cents', coalesce(v_event.price_cents, 0) - (v_quote ->> 'discount_cents')::integer
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Checkout with a coupon
-- ---------------------------------------------------------------------------

-- Lessons: p gains coupon_code. With one, the order carries the discount and
-- each session's line its share. An order the coupon takes to $0 is paid now.
create or replace function public.create_lesson_checkout(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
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
  v_booking_id uuid;
  v_billing jsonb := coalesce(p -> 'billing', '{}'::jsonb);
  v_quote jsonb;
  v_discount int := 0;
  v_free boolean := false;
  v_index int := 0;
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

  if nullif(trim(p ->> 'coupon_code'), '') is not null then
    v_quote := coupon_quote(p ->> 'coupon_code', v_organization_id, p -> 'buyer' ->> 'email',
                            checkout_coupon_lines(p) -> 'lines');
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
    v_total, v_discount, v_total - v_discount, case when v_free then 'coupon' else v_provider end,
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

  for v_session in select * from jsonb_array_elements(v_sessions) loop
    v_booking_id := lesson_session_insert(
      v_order.id,
      v_service.id,
      lesson_price_cents(v_service.id, (v_session ->> 'coach_id')::uuid),
      v_session,
      case when v_is_check or v_free then 'confirmed' else 'pending_payment' end
    );
    v_booking_ids := v_booking_ids || v_booking_id;
    if v_quote is not null then
      update order_items set discount_cents = (v_quote -> 'line_discounts' ->> v_index)::int
      where id = (select order_item_id from bookings where id = v_booking_id);
    end if;
    v_index := v_index + 1;
  end loop;

  return jsonb_build_object(
    'order_id', v_order.id,
    'order_number', v_order.order_number,
    'organization_id', v_organization_id,
    'subtotal_cents', v_total,
    'discount_cents', v_discount,
    'total_cents', v_total - v_discount,
    'paid', v_free,
    'booking_ids', to_jsonb(v_booking_ids)
  );
end;
$function$;

-- Packages: the same, with the whole discount on the package's line. The
-- purchase records what was paid for the package.
create or replace function public.create_package_checkout(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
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
  v_quote jsonb;
  v_discount int := 0;
  v_free boolean := false;
  v_book_now boolean;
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

  if nullif(trim(p ->> 'coupon_code'), '') is not null then
    v_quote := coupon_quote(p ->> 'coupon_code', v_package.organization_id, p -> 'buyer' ->> 'email',
                            checkout_coupon_lines(p) -> 'lines');
    v_discount := (v_quote ->> 'discount_cents')::int;
    v_free := v_package.price_cents - v_discount = 0;
  end if;
  v_book_now := v_is_check or v_free;

  v_customer_id := package_order_customer(p -> 'buyer');

  insert into orders (
    customer_id, profile_id, status, subtotal_cents, discount_cents, total_cents, payment_provider, notes, terms_accepted_at,
    paid_at, coupon_id, coupon_code, discount_reduces_commission,
    billing_first_name, billing_last_name, billing_company, billing_address_line1, billing_address_line2,
    billing_city, billing_state, billing_postal_code, billing_country, billing_phone, billing_email
  )
  values (
    v_customer_id, v_profile_id, case when v_free then 'paid' else 'pending' end,
    v_package.price_cents, v_discount, v_package.price_cents - v_discount,
    case when v_free then 'coupon' else v_provider end,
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

  if v_book_now then
    v_expires_at := now() + make_interval(days => v_validity);
  end if;

  insert into package_purchases (package_id, organization_id, order_id, profile_id, package_name, price_cents,
                                 status, purchased_at, expires_at)
  values (v_package.id, v_package.organization_id, v_order.id, v_profile_id, v_package.name,
          v_package.price_cents - v_discount,
          case when v_book_now then 'active' else 'pending' end,
          case when v_book_now then now() end, v_expires_at)
  returning id into v_purchase_id;

  insert into package_purchase_items (purchase_id, service_id, quantity, min_at_checkout)
  select v_purchase_id, service_id, quantity, min_at_checkout
  from package_services where package_id = v_package.id;

  insert into order_items (order_id, package_purchase_id, quantity, unit_price_cents, discount_cents)
  values (v_order.id, v_purchase_id, 1, v_package.price_cents, v_discount);

  for v_session in select * from jsonb_array_elements(coalesce(p -> 'sessions', '[]'::jsonb))
  loop
    select id into v_item_id from package_purchase_items
    where purchase_id = v_purchase_id and service_id = (v_session ->> 'service_id')::uuid;
    if v_book_now and (v_session ->> 'starts_at')::timestamptz >= v_expires_at then
      raise exception 'A session is after this package expires.' using errcode = '22023';
    end if;
    v_booking_ids := v_booking_ids || package_session_insert(
      v_order.id, v_item_id, (v_session ->> 'service_id')::uuid, v_session,
      case when v_book_now then 'confirmed' else 'pending_payment' end
    );
  end loop;

  return jsonb_build_object(
    'order_id', v_order.id,
    'order_number', v_order.order_number,
    'purchase_id', v_purchase_id,
    'price_cents', v_package.price_cents - v_discount,
    'subtotal_cents', v_package.price_cents,
    'discount_cents', v_discount,
    'total_cents', v_package.price_cents - v_discount,
    'paid', v_free,
    'expires_at', v_expires_at,
    'organization_id', v_package.organization_id,
    'booking_ids', to_jsonb(v_booking_ids)
  );
end;
$function$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------

revoke all on function coupon_uses(uuid, text, uuid) from public, anon, authenticated;
revoke all on function allocate_cents(integer, integer[]) from public, anon, authenticated;
revoke all on function coupon_quote(text, uuid, text, jsonb) from public, anon, authenticated;
revoke all on function coupon_description(coupons) from public, anon, authenticated;
revoke all on function checkout_coupon_lines(jsonb) from public, anon, authenticated;
revoke all on function checkout_coupon_quote(jsonb) from public, anon, authenticated;
revoke all on function event_coupon_quote(uuid, text, text) from public, anon, authenticated;
revoke all on function enforce_order_discount_lines() from public, anon, authenticated;
revoke all on function enforce_coupon_limits() from public, anon, authenticated;

grant execute on function coupon_uses(uuid, text, uuid) to service_role;
grant execute on function allocate_cents(integer, integer[]) to service_role;
grant execute on function checkout_coupon_lines(jsonb) to service_role;
grant execute on function coupon_quote(text, uuid, text, jsonb) to service_role;
grant execute on function coupon_description(coupons) to service_role;
grant execute on function checkout_coupon_quote(jsonb) to service_role;
grant execute on function event_coupon_quote(uuid, text, text) to service_role;

-- The Coupons page is at /coupons, so no website page may take that address.
create or replace function reserved_page_slugs()
returns text[]
language sql
immutable
as $$
  select array[
    'account', 'admin', 'api', 'assets', 'auth', 'booking', 'calendar', 'cart',
    'check-payments', 'checkout', 'checkout-message', 'coach', 'coaches',
    'commissions', 'confirmation', 'coupons', 'customers', 'dashboard', 'events',
    'forgot-password', 'forms-qr-codes', 'forms-status', 'google-connect', 'lesson-pricing',
    'login', 'manage-riders', 'orders', 'organization-profile', 'packages', 'pages', 'payments',
    'required-forms-popup', 'required-forms-text',
    'scheduling', 'setup', 'sign-up', 'sign-up-success', 'update-password'
  ];
$$;

-- ---------------------------------------------------------------------------
-- Commission reports
-- ---------------------------------------------------------------------------
--
-- An order's commissionable amount is what was paid, or, when the coupon on
-- it was set not to reduce commission, what would have been paid without it:
-- total + discount. A package's is what was paid for it, likewise. Otherwise
-- unchanged from its last definition.

create or replace function public.commission_report_candidates(p_plan_id uuid, p_organization_id uuid, p_period_start date, p_period_end date)
 RETURNS TABLE(kind text, booking_id uuid, order_id uuid, event_id uuid, occurred_on date, order_ref text, description text, rider_count integer, source_total_cents integer, booking_count integer, booking_index integer, is_package boolean, problem text)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
declare
  v_plan commission_plans%rowtype;
begin
  select * into v_plan from commission_plans where id = p_plan_id;
  if not found then
    raise exception 'Commission plan not found.' using errcode = 'P0002';
  end if;
  if v_plan.organization_id is null then
    raise exception 'That commission is a template. Copy it to this organization before reporting on it.'
      using errcode = '55000';
  end if;
  if v_plan.organization_id <> p_organization_id then
    raise exception 'That commission belongs to another organization.' using errcode = '42501';
  end if;

  -- ---------- sale_completed: one line per paid order ----------
  if v_plan.basis = 'sale_completed' then
    return query
    select
      'order'::text,
      null::uuid,
      o.id,
      null::uuid,
      (o.paid_at at time zone v_plan.timezone)::date,
      coalesce(o.legacy_order_number, o.order_number)::text,
      (
        select count(*)::text || ' × ' || string_agg(distinct s.name, ', ')
        from bookings b2
        join order_items oi2 on oi2.id = b2.order_item_id
        join services s on s.id = b2.service_id
        where oi2.order_id = o.id and b2.status <> 'cancelled'
      ),
      coalesce((
        select count(*)::int from riders r
        join bookings b3 on b3.id = r.booking_id
        join order_items oi3 on oi3.id = b3.order_item_id
        where oi3.order_id = o.id and b3.status <> 'cancelled'
      ), 0),
      (o.total_cents + case when o.discount_reduces_commission then 0 else o.discount_cents end),
      1,
      0,
      exists (select 1 from package_purchases pp where pp.order_id = o.id),
      null::text
    from orders o
    where o.paid_at is not null
      and (o.paid_at at time zone v_plan.timezone)::date >= p_period_start
      and (o.paid_at at time zone v_plan.timezone)::date < p_period_end
      and o.status not in ('cancelled', 'failed')
      and (o.total_cents + case when o.discount_reduces_commission then 0 else o.discount_cents end) > 0
      and (
        exists (
          select 1
          from bookings b
          join order_items oi on oi.id = b.order_item_id
          join services s on s.id = b.service_id
          join coaches c on c.id = b.coach_id
          join customers cu on cu.id = o.customer_id
          left join package_purchase_items ppi on ppi.id = b.package_purchase_item_id
          left join package_purchases pp on pp.id = ppi.purchase_id
          left join (select r.booking_id, count(*)::int as riders from riders r group by r.booking_id) rb
            on rb.booking_id = b.id
          where oi.order_id = o.id
            and b.status <> 'cancelled'
            and c.organization_id = p_organization_id
            and (cardinality(v_plan.location_ids) = 0 or b.location_id = any (v_plan.location_ids))
            and (cardinality(v_plan.service_ids) = 0 or b.service_id = any (v_plan.service_ids))
            and (cardinality(v_plan.lesson_category_ids) = 0 or s.category_id = any (v_plan.lesson_category_ids))
            and (cardinality(v_plan.coach_ids) = 0 or b.coach_id = any (v_plan.coach_ids))
            and (cardinality(v_plan.package_ids) = 0 or pp.package_id = any (v_plan.package_ids))
            and (cardinality(v_plan.customer_emails) = 0 or lower(cu.email) = any (v_plan.customer_emails))
            and (v_plan.min_riders is null or coalesce(rb.riders, 0) >= v_plan.min_riders)
            and (v_plan.max_riders is null or coalesce(rb.riders, 0) <= v_plan.max_riders)
        )
        -- NEW: or the order sells extra rider slots on a booking that does.
        or exists (
          select 1
          from order_items ext
          where ext.order_id = o.id
            and ext.extends_booking_id is not null
            and booking_matches_plan(v_plan, ext.extends_booking_id)
        )
      )

    union all
    select
      'external_event'::text,
      null::uuid,
      null::uuid,
      e.id,
      e.fee_received_on,
      left(e.id::text, 8),
      e.host_name || ' — ' || e.name,
      0,
      e.fee_cents,
      1,
      0,
      false,
      null::text
    from events e
    join coaches c on c.id = e.coach_id
    where e.kind = 'external'
      and e.status <> 'cancelled'
      and e.fee_received_on is not null
      and e.fee_received_on >= p_period_start
      and e.fee_received_on < p_period_end
      and e.fee_cents > 0
      and coalesce(e.organization_id, c.organization_id) = p_organization_id
      and external_event_matches_plan(v_plan, e.location_id, e.coach_id)
    order by 5, 3;

  -- ---------- service_provided: one line per lesson taught ----------
  else
    return query
    with
    package_bookings as (
      select
        b.id as booking_id,
        pp.id as purchase_id,
        pp.package_id,
        -- What was paid for the package, or its full price when the coupon
        -- used on it leaves commission alone (migration coupons).
        pp.price_cents + coalesce((
          select case when o.discount_reduces_commission then 0 else oi.discount_cents end
          from order_items oi join orders o on o.id = oi.order_id
          where oi.package_purchase_id = pp.id
          limit 1
        ), 0) as price_cents,
        row_number() over (partition by pp.id order by b.starts_at, b.id) - 1 as idx
      from bookings b
      join package_purchase_items ppi on ppi.id = b.package_purchase_item_id
      join package_purchases pp on pp.id = ppi.purchase_id
    ),
    package_credits as (
      select ppi.purchase_id, sum(ppi.quantity)::int as credits
      from package_purchase_items ppi
      group by ppi.purchase_id
    ),
    order_bookings as (
      select
        b.id as booking_id,
        row_number() over (partition by oi.order_id order by b.starts_at, b.id) - 1 as idx,
        count(*) over (partition by oi.order_id)::int as bookings
      from bookings b
      join order_items oi on oi.id = b.order_item_id
      where b.package_purchase_item_id is null
    ),
    riders_per_booking as (
      select r.booking_id, count(*)::int as riders from riders r group by r.booking_id
    )
    select
      'booking'::text,
      b.id,
      oi.order_id,
      null::uuid,
      (b.starts_at at time zone v_plan.timezone)::date,
      coalesce(o.legacy_order_number, o.order_number)::text,
      case
        when v_plan.line_description_source = 'service' then s.name
        when s.name ilike '%group%' then 'Group Lesson'
        else 'Private Lesson'
      end,
      coalesce(rb.riders, 0),
      case when pb.booking_id is not null then pb.price_cents else (o.total_cents + case when o.discount_reduces_commission then 0 else o.discount_cents end) end,
      case when pb.booking_id is not null then pc.credits else ob.bookings end,
      case when pb.booking_id is not null then pb.idx::int else ob.idx::int end,
      pb.booking_id is not null,
      case
        when b.status = 'pending_payment'
          then 'This lesson is still held for a checkout that was never finished.'
        when coalesce(case when pb.booking_id is not null then pc.credits else ob.bookings end, 0) < 1
          then 'No bookings could be counted on this order, so there is nothing to divide by.'
        when coalesce(case when pb.booking_id is not null then pb.price_cents else (o.total_cents + case when o.discount_reduces_commission then 0 else o.discount_cents end) end, 0) < 1
          then 'This order has no amount to divide, so the booking has no value.'
        else null
      end
    from bookings b
    join order_items oi on oi.id = b.order_item_id
    join orders o on o.id = oi.order_id
    join services s on s.id = b.service_id
    join coaches c on c.id = b.coach_id
    join customers cu on cu.id = o.customer_id
    left join package_bookings pb on pb.booking_id = b.id
    left join package_credits pc on pc.purchase_id = pb.purchase_id
    left join order_bookings ob on ob.booking_id = b.id
    left join riders_per_booking rb on rb.booking_id = b.id
    where c.organization_id = p_organization_id
      and (b.starts_at at time zone v_plan.timezone)::date >= p_period_start
      and (b.starts_at at time zone v_plan.timezone)::date < p_period_end
      and b.status <> 'cancelled'
      and o.status not in ('cancelled', 'failed')
      and (cardinality(v_plan.location_ids) = 0 or b.location_id = any (v_plan.location_ids))
      and (cardinality(v_plan.service_ids) = 0 or b.service_id = any (v_plan.service_ids))
      and (cardinality(v_plan.lesson_category_ids) = 0 or s.category_id = any (v_plan.lesson_category_ids))
      and (cardinality(v_plan.coach_ids) = 0 or b.coach_id = any (v_plan.coach_ids))
      and (cardinality(v_plan.package_ids) = 0 or pb.package_id = any (v_plan.package_ids))
      and (cardinality(v_plan.customer_emails) = 0 or lower(cu.email) = any (v_plan.customer_emails))
      and (v_plan.min_riders is null or coalesce(rb.riders, 0) >= v_plan.min_riders)
      and (v_plan.max_riders is null or coalesce(rb.riders, 0) <= v_plan.max_riders)

    union all
    select
      'external_event'::text,
      null::uuid,
      null::uuid,
      e.id,
      (e.starts_at at time zone v_plan.timezone)::date,
      left(e.id::text, 8),
      e.host_name || ' — ' || e.name,
      0,
      e.fee_cents,
      1,
      0,
      false,
      null::text
    from events e
    join coaches c on c.id = e.coach_id
    where e.kind = 'external'
      and e.status <> 'cancelled'
      and (e.starts_at at time zone v_plan.timezone)::date >= p_period_start
      and (e.starts_at at time zone v_plan.timezone)::date < p_period_end
      and e.fee_cents > 0
      and coalesce(e.organization_id, c.organization_id) = p_organization_id
      and external_event_matches_plan(v_plan, e.location_id, e.coach_id)
    order by 5, 2;
  end if;
end;
$function$;

-- ---------------------------------------------------------------------------
-- QuickBooks
-- ---------------------------------------------------------------------------
--
-- A sale's lines are posted net of their share of the coupon, with the code
-- in the description, so they still add up to the order's total.

create or replace function public.quickbooks_sale_lines(p_order_id uuid)
 RETURNS TABLE(source_type text, source_id uuid, item_name text, description text, service_date date, quantity integer, amount_cents integer)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with tz as (select order_timezone(p_order_id) as zone)
  select * from (
    select
      case when oi.package_purchase_id is not null then 'package' else 'service' end as source_type,
      coalesce(pp.package_id, oi.service_id) as source_id,
      coalesce(pp.package_name, s.name) as item_name,
      case
        when oi.description is not null then oi.description
        when oi.package_purchase_id is not null then pp.package_name
        when oi.extends_booking_id is not null then
          s.name || ', extra rider, ' || to_char(xb.starts_at at time zone tz.zone, 'Dy Mon FMDD, YYYY FMHH12:MI AM')
        else s.name || coalesce(', ' || to_char(b.starts_at at time zone tz.zone, 'Dy Mon FMDD, YYYY FMHH12:MI AM'), '')
      end
        || case when oi.discount_cents > 0 then ' (coupon ' || o.coupon_code || ')' else '' end as description,
      coalesce((b.starts_at at time zone tz.zone)::date, (xb.starts_at at time zone tz.zone)::date) as service_date,
      oi.quantity as quantity,
      oi.quantity * oi.unit_price_cents - oi.discount_cents as amount_cents
    from order_items oi
    join orders o on o.id = oi.order_id
    cross join tz
    left join package_purchases pp on pp.id = oi.package_purchase_id
    left join services s on s.id = oi.service_id
    left join lateral (
      select starts_at from bookings where order_item_id = oi.id order by starts_at limit 1
    ) b on true
    left join bookings xb on xb.id = oi.extends_booking_id
    where oi.order_id = p_order_id
      and oi.quantity * oi.unit_price_cents - oi.discount_cents <> 0

    union all

    select
      'event',
      e.id,
      e.name,
      e.name || ', ' || to_char(e.starts_at at time zone tz.zone, 'Dy Mon FMDD, YYYY')
        || case when count(*) > 1 then ' (' || count(*) || ' riders)' else '' end
        || case when o.discount_cents > 0 then ' (coupon ' || o.coupon_code || ')' else '' end,
      (e.starts_at at time zone tz.zone)::date,
      count(*)::integer,
      o.total_cents
    from event_registrations er
    join events e on e.id = er.event_id
    join orders o on o.id = er.order_id
    cross join tz
    where er.order_id = p_order_id
      and o.total_cents <> 0
      and not exists (select 1 from order_items where order_id = p_order_id)
    group by e.id, e.name, e.starts_at, tz.zone, o.total_cents, o.discount_cents, o.coupon_code
  ) lines
  order by service_date nulls first, item_name;
$function$;
