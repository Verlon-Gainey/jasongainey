-- Working out which bookings a commission plan qualifies, and for how much.
--
-- commission_periods() turns a plan's schedule into dated windows, so the
-- generator, the screen and the scheduled run all agree on where a quarter
-- starts without any of them doing calendar arithmetic of their own.
--
-- commission_report_candidates() returns the qualifying bookings for one
-- window with the facts needed to price each: what was paid for the order,
-- how many bookings that order covered, and this booking's position in it.
-- The arithmetic itself stays in TypeScript, in _shared/commissions/math.ts,
-- shared with the PDF renderer — one implementation of the rounding, so what
-- the database stores and what the report prints can never disagree.
--
-- Qualification is AND across dimensions, OR within one, and an empty
-- dimension restricts nothing. All of it is plain indexed SQL.
--
-- The exception is price. A booking's commissionable amount is its order's
-- total divided across the bookings that order covered, so it isn't known
-- until after the division. The caller applies min_price_cents and
-- max_price_cents once it has worked the amount out; everything else is
-- filtered here.

-- ---------------------------------------------------------------------------
-- What the report prints in its description column
-- ---------------------------------------------------------------------------

-- The legacy Port Gamble report printed the lesson's category ("Group
-- Lesson"), not the product name, and the county reads it that way. A
-- commission on a coach's sales reads far better with the service name. So
-- it is the plan's to choose, defaulting to the behaviour that already
-- exists.
alter table commission_plans
  add column line_description_source text not null default 'category'
    check (line_description_source in ('category', 'service'));

comment on column commission_plans.line_description_source is
  'Whether a report line is described by the lesson category ("Group Lesson") '
  'or by the service name ("MTB Private Lesson").';

-- ---------------------------------------------------------------------------
-- Periods
-- ---------------------------------------------------------------------------

-- The window for one period of a plan, as a half-open [start, end) pair of
-- local dates, plus how it is labelled and numbered.
--   monthly   index 1-12   "August 2026"   PG-2026-8
--   quarterly index 1-4    "Q3 2026"       PG-2026-Q3
--   annually  index 1      "2026"          PG-2026
create or replace function commission_period(p_period text, p_year int, p_index int)
returns table (period_start date, period_end date, period_label text, invoice_suffix text)
language plpgsql
immutable
set search_path = public
as $$
begin
  if p_period = 'monthly' then
    if p_index < 1 or p_index > 12 then
      raise exception 'A month must be 1-12, got %.', p_index using errcode = '22023';
    end if;
    return query select
      make_date(p_year, p_index, 1),
      (make_date(p_year, p_index, 1) + interval '1 month')::date,
      to_char(make_date(p_year, p_index, 1), 'FMMonth YYYY'),
      p_index::text;

  elsif p_period = 'quarterly' then
    if p_index < 1 or p_index > 4 then
      raise exception 'A quarter must be 1-4, got %.', p_index using errcode = '22023';
    end if;
    return query select
      make_date(p_year, (p_index - 1) * 3 + 1, 1),
      (make_date(p_year, (p_index - 1) * 3 + 1, 1) + interval '3 months')::date,
      'Q' || p_index || ' ' || p_year,
      'Q' || p_index;

  elsif p_period = 'annually' then
    return query select
      make_date(p_year, 1, 1),
      make_date(p_year + 1, 1, 1),
      p_year::text,
      ''::text;

  else
    raise exception 'Unknown period %.', p_period using errcode = '22023';
  end if;
end;
$$;

comment on function commission_period(text, int, int) is
  'The half-open local-date window for one period of a plan, with its label '
  'and the suffix its invoice number uses. Calendar periods throughout: '
  'quarters are three-month boundaries and a year is a calendar year.';

-- ---------------------------------------------------------------------------
-- Candidates
-- ---------------------------------------------------------------------------

create or replace function commission_report_candidates(
  p_plan_id uuid,
  p_organization_id uuid,
  p_period_start date,
  p_period_end date
)
returns table (
  booking_id uuid,
  occurred_on date,
  order_ref text,
  description text,
  service_name text,
  category text,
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
  if not exists (
    select 1 from commission_enrolments
    where plan_id = p_plan_id and organization_id = p_organization_id
  ) then
    raise exception 'This organization is not on that commission plan.' using errcode = 'P0002';
  end if;
  -- A private plan is only ever about its own organization.
  if v_plan.organization_id is not null and v_plan.organization_id <> p_organization_id then
    raise exception 'That commission plan belongs to another organization.' using errcode = '42501';
  end if;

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
  ),
  -- The date that decides which period a booking belongs to. A sale-based
  -- plan uses the day the order was actually paid (migration 0044), which
  -- for a cheque is weeks after the lesson was booked.
  dated as (
    select
      b.id,
      case
        when v_plan.basis = 'sale_completed'
          then (o.paid_at at time zone v_plan.timezone)::date
        else (b.starts_at at time zone v_plan.timezone)::date
      end as on_date
    from bookings b
    join order_items oi on oi.id = b.order_item_id
    join orders o on o.id = oi.order_id
  )
  select
    b.id,
    d.on_date,
    coalesce(o.legacy_order_number, o.order_number)::text,
    case
      when v_plan.line_description_source = 'service' then s.name
      when s.name ilike '%group%' then 'Group Lesson'
      else 'Private Lesson'
    end,
    s.name,
    case when s.name ilike '%group%' then 'Group Lesson' else 'Private Lesson' end,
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
  join dated d on d.id = b.id
  left join package_bookings pb on pb.booking_id = b.id
  left join package_credits pc on pc.purchase_id = pb.purchase_id
  left join order_bookings ob on ob.booking_id = b.id
  left join riders_per_booking rb on rb.booking_id = b.id
  where c.organization_id = p_organization_id
    -- The period, on the plan's clock. A sale-based plan needs a payment
    -- date at all, which an unpaid cheque order does not have.
    and d.on_date is not null
    and d.on_date >= p_period_start
    and d.on_date < p_period_end
    and b.status <> 'cancelled'
    and o.status not in ('cancelled', 'failed')
    -- ---- qualification ----
    and (cardinality(v_plan.location_ids) = 0 or b.location_id = any (v_plan.location_ids))
    and (cardinality(v_plan.service_ids) = 0 or b.service_id = any (v_plan.service_ids))
    and (cardinality(v_plan.lesson_category_ids) = 0 or s.category_id = any (v_plan.lesson_category_ids))
    and (cardinality(v_plan.coach_ids) = 0 or b.coach_id = any (v_plan.coach_ids))
    and (cardinality(v_plan.package_ids) = 0 or pb.package_id = any (v_plan.package_ids))
    and (cardinality(v_plan.customer_emails) = 0 or lower(cu.email) = any (v_plan.customer_emails))
    and (v_plan.min_riders is null or coalesce(rb.riders, 0) >= v_plan.min_riders)
    and (v_plan.max_riders is null or coalesce(rb.riders, 0) <= v_plan.max_riders)
  order by d.on_date, b.id;
end;
$$;

comment on function commission_report_candidates(uuid, uuid, date, date) is
  'Bookings qualifying for one plan, one organization and one period, with the '
  'numerator, divisor and position needed to work out each one''s share. The '
  'price range is applied by the caller, once the share is known. Lines that '
  'cannot be worked out come back with problem set rather than being dropped.';

revoke execute on function commission_period(text, int, int) from public, anon;
grant execute on function commission_period(text, int, int) to service_role, authenticated;
revoke execute on function commission_report_candidates(uuid, uuid, date, date) from public, anon, authenticated;
grant execute on function commission_report_candidates(uuid, uuid, date, date) to service_role;
