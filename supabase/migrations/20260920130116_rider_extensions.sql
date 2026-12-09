-- One more rider than the lesson allows.
--
-- The legacy site did this with a bespoke WooCommerce product per occurrence
-- — "Custom Private Lesson - Jim Brown - 4th Rider - $158", a fourth rider on
-- a three-rider $475 lesson, priced at $475 ÷ 3 — which is a product built by
-- hand for one customer, on one order, and forgotten about afterwards. It is
-- the same request every time, so it becomes a thing the system knows about.
--
-- The shape:
--
--   * An extension is an ORDER ITEM like any other, pointing at the booking
--     it extends. It is a sale — it has a price, it reaches the accounts and
--     the commission reports through the same path a lesson does, and it is
--     refunded and cancelled by the same machinery.
--   * It buys rider SLOTS, not lessons. No booking row, no second lesson, no
--     extra time on anybody's calendar: the coach teaches the lesson already
--     booked, with one more rider in it.
--   * The price is the service's price divided by the riders it allows —
--     what one seat on that lesson costs.
--   * A booking's capacity is therefore no longer its service's max_riders,
--     but that plus the slots bought for it. Both places that enforced
--     capacity are taught the difference below; nothing else may read
--     services.max_riders for a booking again.

-- ─────────────────────────────────────────────
-- The link
-- ─────────────────────────────────────────────
alter table order_items
  add column extends_booking_id uuid references bookings(id) on delete restrict;

comment on column order_items.extends_booking_id is
  'Set on an order item that buys extra rider slots on an existing booking '
  'rather than a lesson of its own. quantity is the number of slots; the item '
  'creates no booking, because no second lesson happens.';

create index idx_order_items_extends_booking
  on order_items (extends_booking_id) where extends_booking_id is not null;

-- An extension is a seat on one particular lesson, so it cannot be sold under
-- some other service: the price and the capacity both come from the extended
-- booking's service, and a mismatch would make one of them a lie. Checked by
-- trigger because the two rows live in different tables.
create or replace function enforce_order_item_extension() returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_service_id uuid;
begin
  if new.extends_booking_id is null then
    return new;
  end if;

  select service_id into v_service_id from bookings where id = new.extends_booking_id;
  if v_service_id is null then
    raise exception 'Booking % does not exist', new.extends_booking_id using errcode = 'P0002';
  end if;
  if new.service_id <> v_service_id then
    raise exception 'A rider extension must be sold under the same service as the lesson it extends'
      using errcode = 'P0001';
  end if;
  if coalesce(new.quantity, 0) < 1 then
    raise exception 'A rider extension has to buy at least one slot' using errcode = 'P0001';
  end if;
  if (
    select coalesce(sum(oi.quantity), 0)
    from order_items oi join orders o on o.id = oi.order_id
    where oi.extends_booking_id = new.extends_booking_id
      and oi.id <> new.id
      and o.status not in ('cancelled', 'failed', 'refunded')
  ) + new.quantity > max_extra_riders() then
    raise exception 'A lesson can take at most % extra riders', max_extra_riders() using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger trg_order_items_extension
  before insert or update of extends_booking_id, service_id, quantity on order_items
  for each row execute function enforce_order_item_extension();

-- ─────────────────────────────────────────────
-- What a seat costs
-- ─────────────────────────────────────────────
-- The lesson's price divided by the riders it is priced for.
--
-- The price is the one the LESSON is sold at — lesson_price_cents, which
-- reads organization_services — and not services.price_cents, which is only
-- the catalogue default and is not what any customer is charged. Nor is it
-- what this particular order paid: a lesson redeemed from a package credit
-- was created at zero, and dividing that would make the fourth rider free.
--
-- Rounded to the nearest cent, so three seats on a $475 lesson are $158.33
-- each rather than a third of a cent going missing.
create or replace function extra_rider_price_cents(p_service_id uuid, p_coach_id uuid)
returns integer
language sql
stable
set search_path = public
as $$
  select round(
    coalesce(lesson_price_cents(p_service_id, p_coach_id), s.price_cents)::numeric
    / greatest(s.max_riders, 1)
  )::int
  from services s where s.id = p_service_id;
$$;

-- The same figure for a booking that already exists, which is what both the
-- manage-riders page and the purchase function below actually have in hand.
create or replace function booking_extra_rider_price_cents(p_booking_id uuid)
returns integer
language sql
stable
set search_path = public
as $$
  select extra_rider_price_cents(b.service_id, b.coach_id)
  from bookings b where b.id = p_booking_id;
$$;

-- How many extra seats one lesson may sell. A coach can absorb a rider or
-- three beyond the lesson's size; a crowd is a different lesson, sold as one.
-- Named and centralised so raising it is a decision in one place rather than
-- a number edited in three.
create or replace function max_extra_riders()
returns integer
language sql
immutable
as $$ select 3; $$;

-- ─────────────────────────────────────────────
-- How many riders a booking may now have
-- ─────────────────────────────────────────────
-- The service's allowance plus every slot bought for this booking. A
-- cancelled, failed or refunded order buys nothing — but a pending one still
-- counts, because a check that has not cleared yet is still a sale, and a
-- rider who is standing at the trailhead should not be refused over it.
create or replace function booking_rider_allowance(p_booking_id uuid)
returns integer
language sql
stable
set search_path = public
as $$
  select s.max_riders + coalesce((
    select sum(oi.quantity)::int
    from order_items oi
    join orders o on o.id = oi.order_id
    where oi.extends_booking_id = b.id
      and o.status not in ('cancelled', 'failed', 'refunded')
  ), 0)
  from bookings b
  join services s on s.id = b.service_id
  where b.id = p_booking_id;
$$;

comment on function booking_rider_allowance(uuid) is
  'How many riders this booking may hold: its service''s max_riders plus any '
  'extra slots bought for it. Anything enforcing capacity must use this and '
  'not services.max_riders.';

revoke execute on function extra_rider_price_cents(uuid, uuid) from public;
grant execute on function extra_rider_price_cents(uuid, uuid) to authenticated, service_role;
revoke execute on function booking_extra_rider_price_cents(uuid) from public;
grant execute on function booking_extra_rider_price_cents(uuid) to anon, authenticated, service_role;
revoke execute on function max_extra_riders() from public;
grant execute on function max_extra_riders() to anon, authenticated, service_role;
revoke execute on function booking_rider_allowance(uuid) from public;
grant execute on function booking_rider_allowance(uuid) to authenticated, service_role;

-- ─────────────────────────────────────────────
-- Both capacity gates learn the difference
-- ─────────────────────────────────────────────
-- The trigger is the backstop: whatever inserts a rider, from the booking
-- flow to a hand-written admin query, passes through it. It read
-- services.max_riders directly, so an extension bought and paid for would
-- have been refused at the last moment with "booking is at max capacity".
create or replace function enforce_rider_rules() returns trigger as $$
declare
  v_allowance int;
  v_current_count int;
  v_is_primary boolean;
begin
  if tg_op = 'INSERT' then
    v_allowance := booking_rider_allowance(new.booking_id);

    select count(*) into v_current_count from riders where booking_id = new.booking_id;

    if v_allowance is null then
      raise exception 'Booking % does not exist', new.booking_id;
    end if;
    if v_current_count >= v_allowance then
      raise exception 'Booking % is at max capacity (%)', new.booking_id, v_allowance;
    end if;

    if v_current_count = 0 then
      new.is_primary := true;
    end if;

    return new;
  end if;

  if tg_op = 'DELETE' then
    select is_primary into v_is_primary from riders where id = old.id;
    if v_is_primary then
      raise exception 'The primary rider on a booking cannot be deleted.';
    end if;
    return old;
  end if;

  return null;
end;
$$ language plpgsql;

-- The manage-riders path, which checks the whole submitted list at once so it
-- can refuse the change rather than fill up halfway. Same correction: the
-- limit is the booking's allowance, not its service's.
create or replace function save_booking_riders(p_booking_id uuid, p_primary jsonb, p_additional jsonb)
returns setof riders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_allowance int;
  v_primary_id uuid;
  v_new_count int := jsonb_array_length(coalesce(p_additional, '[]'::jsonb));
begin
  v_allowance := booking_rider_allowance(p_booking_id);
  if v_allowance is null then
    raise exception 'Booking not found' using errcode = 'P0002';
  end if;

  select id into v_primary_id
  from riders
  where booking_id = p_booking_id and is_primary
  order by created_at
  limit 1;
  if v_primary_id is null then
    raise exception 'Rider 1 is missing from this booking' using errcode = 'P0002';
  end if;

  if 1 + v_new_count > v_allowance then
    raise exception 'This lesson allows up to % riders', v_allowance using errcode = 'P0001';
  end if;

  if p_primary is not null then
    if nullif(trim(p_primary ->> 'name'), '') is null or nullif(trim(p_primary ->> 'email'), '') is null then
      raise exception 'Rider 1 needs a name and an email address' using errcode = 'P0001';
    end if;
    update riders
    set name = trim(p_primary ->> 'name'),
        email = lower(trim(p_primary ->> 'email')),
        phone = nullif(trim(p_primary ->> 'phone'), '')
    where id = v_primary_id;
  end if;

  delete from riders where booking_id = p_booking_id and not is_primary;

  insert into riders (booking_id, name, email, phone, is_minor, parent_name, parent_email)
  select
    p_booking_id,
    trim(r ->> 'name'),
    lower(trim(r ->> 'email')),
    nullif(trim(r ->> 'phone'), ''),
    coalesce((r ->> 'is_minor')::boolean, false),
    nullif(trim(r ->> 'parent_name'), ''),
    nullif(lower(trim(r ->> 'parent_email')), '')
  from jsonb_array_elements(coalesce(p_additional, '[]'::jsonb)) as r;

  return query select * from riders where booking_id = p_booking_id order by is_primary desc, created_at;
end;
$$;

revoke execute on function save_booking_riders(uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function save_booking_riders(uuid, jsonb, jsonb) to service_role;

-- ─────────────────────────────────────────────
-- Selling one
-- ─────────────────────────────────────────────
-- The slot and the rider in one statement, because a slot bought with nobody
-- in it is an accounting entry nobody can explain, and a rider without a slot
-- is refused by the trigger above. The caller supplies an order it has
-- already created and taken payment for through the normal checkout path;
-- this does not touch money.
--
-- The rider defaults to the buyer, which is the usual case — somebody paying
-- to join a lesson that is already full — but a parent booking for a child
-- can name them instead.
create or replace function add_rider_extension(p_booking_id uuid, p_order_id uuid, p_rider jsonb)
returns riders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking bookings%rowtype;
  v_customer customers%rowtype;
  v_price int;
  v_rider riders;
  v_name text;
  v_email text;
begin
  select * into v_booking from bookings where id = p_booking_id;
  if not found then
    raise exception 'Booking not found' using errcode = 'P0002';
  end if;
  if v_booking.status = 'cancelled' then
    raise exception 'That lesson was cancelled' using errcode = 'P0001';
  end if;

  select c.* into v_customer
  from orders o join customers c on c.id = o.customer_id
  where o.id = p_order_id;
  if not found then
    raise exception 'Order not found' using errcode = 'P0002';
  end if;

  -- Named rider, or the person who paid.
  v_name := coalesce(nullif(trim(p_rider ->> 'name'), ''), v_customer.name);
  v_email := lower(coalesce(nullif(trim(p_rider ->> 'email'), ''), v_customer.email));
  if v_name is null or v_email is null or v_name = '' or v_email = '' then
    raise exception 'An extra rider needs a name and an email address' using errcode = 'P0001';
  end if;

  v_price := booking_extra_rider_price_cents(p_booking_id);

  -- The slot first: the riders trigger reads the allowance this creates, so
  -- the other order would refuse its own rider.
  insert into order_items (order_id, service_id, quantity, unit_price_cents, extends_booking_id)
  values (p_order_id, v_booking.service_id, 1, v_price, p_booking_id);

  insert into riders (booking_id, name, email, phone, is_minor, parent_name, parent_email)
  values (
    p_booking_id, v_name, v_email,
    nullif(trim(p_rider ->> 'phone'), ''),
    coalesce((p_rider ->> 'is_minor')::boolean, false),
    nullif(trim(p_rider ->> 'parent_name'), ''),
    nullif(lower(trim(p_rider ->> 'parent_email')), '')
  )
  returning * into v_rider;

  return v_rider;
end;
$$;

comment on function add_rider_extension(uuid, uuid, jsonb) is
  'Sells one extra rider slot on an existing booking and puts a rider in it, '
  'in one transaction. The order must already exist and have been paid for '
  'through the normal checkout; this function moves no money.';

revoke execute on function add_rider_extension(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function add_rider_extension(uuid, uuid, jsonb) to service_role;

-- ─────────────────────────────────────────────
-- An extension is a sale, so it has to reach the commission reports
-- ─────────────────────────────────────────────
-- A sale-based plan qualifies an order by looking for a booking ON that order
-- that matches the plan's criteria. An extension order has no booking of its
-- own — that is the whole point of it — so without this it would be paid for,
-- delivered, and silently worth nothing to the coach who taught it.
--
-- Service-based plans need no change and get none: the lesson is already
-- counted once, and the coach taught one lesson, not two. The extra rider is
-- revenue, which is what a sale-based plan is about.
--
-- The criteria are asked of the EXTENDED booking, through a helper rather
-- than a fourth copy of the filter block. Deliberately not used to rewrite
-- the existing clauses: this is money, and the version that works stays as it
-- is.
create or replace function booking_matches_plan(p_plan commission_plans, p_booking_id uuid)
returns boolean
language sql
stable
set search_path = public
as $$
  select exists (
    select 1
    from bookings b
    join services s on s.id = b.service_id
    join coaches c on c.id = b.coach_id
    join order_items oi on oi.id = b.order_item_id
    join orders o on o.id = oi.order_id
    join customers cu on cu.id = o.customer_id
    left join package_purchase_items ppi on ppi.id = b.package_purchase_item_id
    left join package_purchases pp on pp.id = ppi.purchase_id
    left join (select r.booking_id, count(*)::int as riders from riders r group by r.booking_id) rb
      on rb.booking_id = b.id
    where b.id = p_booking_id
      and b.status <> 'cancelled'
      and c.organization_id = p_plan.organization_id
      and (cardinality(p_plan.location_ids) = 0 or b.location_id = any (p_plan.location_ids))
      and (cardinality(p_plan.service_ids) = 0 or b.service_id = any (p_plan.service_ids))
      and (cardinality(p_plan.lesson_category_ids) = 0 or s.category_id = any (p_plan.lesson_category_ids))
      and (cardinality(p_plan.coach_ids) = 0 or b.coach_id = any (p_plan.coach_ids))
      and (cardinality(p_plan.package_ids) = 0 or pp.package_id = any (p_plan.package_ids))
      and (cardinality(p_plan.customer_emails) = 0 or lower(cu.email) = any (p_plan.customer_emails))
      and (p_plan.min_riders is null or coalesce(rb.riders, 0) >= p_plan.min_riders)
      and (p_plan.max_riders is null or coalesce(rb.riders, 0) <= p_plan.max_riders)
  );
$$;

revoke execute on function booking_matches_plan(commission_plans, uuid) from public, anon, authenticated;
grant execute on function booking_matches_plan(commission_plans, uuid) to service_role;

-- Same body as the version in 20260920121551, with one addition marked below.
drop function if exists commission_report_candidates(uuid, uuid, date, date);

create or replace function commission_report_candidates(
  p_plan_id uuid,
  p_organization_id uuid,
  p_period_start date,
  p_period_end date
)
returns table (
  kind text,
  booking_id uuid,
  order_id uuid,
  event_id uuid,
  occurred_on date,
  order_ref text,
  description text,
  rider_count int,
  source_total_cents int,
  booking_count int,
  booking_index int,
  is_package boolean,
  problem text
)
language plpgsql
stable
set search_path = public
as $$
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
      o.total_cents,
      1,
      0,
      exists (select 1 from package_purchases pp where pp.order_id = o.id),
      null::text
    from orders o
    where o.paid_at is not null
      and (o.paid_at at time zone v_plan.timezone)::date >= p_period_start
      and (o.paid_at at time zone v_plan.timezone)::date < p_period_end
      and o.status not in ('cancelled', 'failed')
      and o.total_cents > 0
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
        pp.price_cents,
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
      case when pb.booking_id is not null then pb.price_cents else o.total_cents end,
      case when pb.booking_id is not null then pc.credits else ob.bookings end,
      case when pb.booking_id is not null then pb.idx::int else ob.idx::int end,
      pb.booking_id is not null,
      case
        when b.status = 'pending_payment'
          then 'This lesson is still held for a checkout that was never finished.'
        when coalesce(case when pb.booking_id is not null then pc.credits else ob.bookings end, 0) < 1
          then 'No bookings could be counted on this order, so there is nothing to divide by.'
        when coalesce(case when pb.booking_id is not null then pb.price_cents else o.total_cents end, 0) < 1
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
$$;

revoke execute on function commission_report_candidates(uuid, uuid, date, date) from public, anon, authenticated;
grant execute on function commission_report_candidates(uuid, uuid, date, date) to service_role;

