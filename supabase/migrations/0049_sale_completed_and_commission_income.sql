-- Two corrections to what a sale-based commission counts.
--
-- 1. A SALE-BASED COMMISSION COUNTS ORDERS, NOT BOOKINGS.
--
-- Counting bookings is right for service_provided: a commission on lessons
-- delivered is owed per lesson. For sale_completed it is wrong, and quietly
-- so. A $1,000 four-pack paid in January produced $250 of commission in
-- January, $250 in March when a credit happened to be redeemed, and nothing
-- at all for the two credits nobody ever used — so $500 of received money
-- never generated commission, with no flagged line to show for it.
--
-- The commissionable event for a sale is the ORDER that was paid. One line
-- per paid order, dated by orders.paid_at, valued at the order total,
-- counted once, in the period the money arrived. There is nothing to divide,
-- so the unused-credit hole closes with it.
--
-- Booking-level criteria then say which ORDERS qualify: an order counts when
-- any of its bookings match. A sale-based plan filtered to one venue is
-- therefore slightly generous — an order with one session there and two
-- elsewhere counts in full — which is the right reading of "commission on
-- sales at this venue", and is in any case honest in a way the silent
-- undercount was not.
--
-- Zero-value orders are not sales. Package-credit redemptions are created
-- paid at zero, so they simply stop appearing; the package they came from is
-- already counted in full, on the day it was bought.
--
-- 2. COMMISSION RECEIVED IS REVENUE TOO.
--
-- When one organization pays another a commission through this system, that
-- is income to the organization receiving it, and a commission on all of an
-- organization's revenue should include it. Nothing recorded that, because
-- payee is free text — a name on an invoice, not a link to anything.
--
-- payee_organization_id makes the link, and include_commission_income turns
-- the behaviour on. A plan with it set also counts, as income, every
-- commission report for the same period whose plan is payable to this
-- organization.
--
-- Only reports that are approved or beyond count. A source report still in
-- draft is not yet a real debt, so counting it would be guessing — but
-- ignoring it silently would understate the period. It is returned as a
-- flagged line instead, which blocks approval until the source report is
-- approved, the same way an unpriceable booking does.

-- ---------------------------------------------------------------------------
-- Who the payee actually is, and whose income that makes it
-- ---------------------------------------------------------------------------

alter table commission_plans
  add column payee_organization_id uuid references organizations(id) on delete set null,
  add column include_commission_income boolean not null default false;

comment on column commission_plans.payee_organization_id is
  'Set when the payee is an organization in this system. What this plan bills '
  'then counts as that organization''s income for plans with '
  'include_commission_income set. Null for an outside payee such as a park '
  'authority, whose invoices are nobody''s income here.';
comment on column commission_plans.include_commission_income is
  'Also count commission this organization is owed by others in the same '
  'period. For a commission on all of an organization''s revenue, money taken '
  'from another organization is revenue like any other.';

-- ---------------------------------------------------------------------------
-- Line kinds
-- ---------------------------------------------------------------------------

alter table commission_report_lines
  add column order_id uuid references orders(id) on delete set null,
  add column source_report_id uuid references commission_reports(id) on delete set null;

comment on column commission_report_lines.order_id is
  'The paid order this line is for, on a sale-based plan.';
comment on column commission_report_lines.source_report_id is
  'The commission report whose amount this income line represents.';

alter table commission_report_lines drop constraint commission_report_lines_adjustment_shape;
alter table commission_report_lines drop constraint commission_report_lines_kind_check;

alter table commission_report_lines
  add constraint commission_report_lines_kind_check
  check (kind in ('booking', 'order', 'income', 'adjustment'));

-- An adjustment comes from the plan rather than from anything that happened,
-- so it can never be the thing that could not be worked out.
alter table commission_report_lines
  add constraint commission_report_lines_adjustment_shape
  check (kind <> 'adjustment' or (booking_id is null and order_id is null and problem is null));

comment on column commission_report_lines.kind is
  'booking — one lesson taught (service_provided). order — one paid order '
  '(sale_completed). income — commission owed to this organization by '
  'another. adjustment — a period-level minimum, cap or flat fee.';

-- ---------------------------------------------------------------------------
-- Candidates
-- ---------------------------------------------------------------------------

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
      (o.paid_at at time zone v_plan.timezone)::date,
      coalesce(o.legacy_order_number, o.order_number)::text,
      -- What the report prints: how many lessons the order covered, and what.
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
      -- Nothing to divide: the sale is the line.
      1,
      0,
      exists (select 1 from package_purchases pp where pp.order_id = o.id),
      null::text
    from orders o
    where o.paid_at is not null
      and (o.paid_at at time zone v_plan.timezone)::date >= p_period_start
      and (o.paid_at at time zone v_plan.timezone)::date < p_period_end
      and o.status not in ('cancelled', 'failed')
      -- A zero-value order is not a sale. Package-credit redemptions are
      -- created paid at zero; the package itself was already counted.
      and o.total_cents > 0
      -- The order is this organization's, and something on it qualifies.
      and exists (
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
    order by 4, 3;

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
    order by 4, 2;
  end if;
end;
$$;

comment on function commission_report_candidates(uuid, uuid, date, date) is
  'What one plan qualifies in one period. A sale-based plan returns one line '
  'per paid order, valued at the order total; a service-based plan returns one '
  'per lesson, with the numerator, divisor and position needed to work out its '
  'share. Lines that cannot be worked out come back with problem set rather '
  'than being dropped.';

-- ---------------------------------------------------------------------------
-- Commission received from other organizations
-- ---------------------------------------------------------------------------

create or replace function commission_income_candidates(
  p_plan_id uuid,
  p_organization_id uuid,
  p_period_start date,
  p_period_end date
)
returns table (
  source_report_id uuid,
  occurred_on date,
  order_ref text,
  description text,
  amount_cents int,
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
  if not found or not v_plan.include_commission_income then
    return;
  end if;

  return query
  select
    r.id,
    -- The period it was earned in, not the day the invoice happened to be
    -- raised: this report and that one cover the same stretch of time.
    least(r.period_end - 1, p_period_end - 1)::date,
    r.invoice_number,
    'Commission from ' || coalesce(payer.name, 'another organization') || ' — ' || r.period_label,
    r.total_commission_cents,
    case
      when r.status = 'draft'
        then 'The ' || p.name || ' report for ' || r.period_label || ' covering this income is still a draft. '
             || 'Approve it first, then rebuild this report.'
      else null
    end
  from commission_reports r
  join commission_plans p on p.id = r.plan_id
  left join organizations payer on payer.id = r.organization_id
  where p.payee_organization_id = p_organization_id
    -- Somebody else's commission to us, not our own report.
    and r.organization_id <> p_organization_id
    and r.period_start >= p_period_start
    and r.period_start < p_period_end
    and r.status <> 'failed'
  order by 2, 3;
end;
$$;

comment on function commission_income_candidates(uuid, uuid, date, date) is
  'Commission other organizations owe this one for the same period, for plans '
  'that count it as revenue. A source report still in draft comes back flagged '
  'rather than guessed at or silently left out.';

revoke execute on function commission_report_candidates(uuid, uuid, date, date) from public, anon, authenticated;
grant execute on function commission_report_candidates(uuid, uuid, date, date) to service_role;
revoke execute on function commission_income_candidates(uuid, uuid, date, date) from public, anon, authenticated;
grant execute on function commission_income_candidates(uuid, uuid, date, date) to service_role;

-- ---------------------------------------------------------------------------
-- Point the two new templates at their organizations
-- ---------------------------------------------------------------------------

update commission_plans
set payee_organization_id = (select id from organizations where name = 'Dirt Craft MTB')
where organization_id is null and name = 'Platform commission (10%)';

update commission_plans
set include_commission_income = true,
    description = 'A share of everything an organization sells through the site, paid to the webmaster. '
      || 'Includes commission received from other organizations, which is revenue like any other. '
      || 'The payee address is left blank — fill it in on the copy before the first invoice goes out.'
where organization_id is null and name = 'Webmaster commission (5%)';
