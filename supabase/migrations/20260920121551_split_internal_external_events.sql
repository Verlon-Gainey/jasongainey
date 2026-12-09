-- An event is two different businesses wearing one table.
--
--   INTERNAL — Dirt Craft hosts it. A fixed number of slots at a fixed price,
--              sold here until they run out. Registrations, capacity, money
--              in from each rider. This is what `events` has always modelled
--              and the only thing register-event knows how to do.
--
--   EXTERNAL — somebody else hosts it. A coach turns up and works it, and the
--              host pays ONE agreed fee for that. Attendance, sign-ups and
--              the riders' money are the host's business and never touch this
--              system: there is nobody to register, nothing to sell, and no
--              capacity to run out of.
--
-- Both are real in the history being imported from the legacy site: eight
-- separate orders for "FOCF Special Event — 1.5 Hour Race Craft Lesson —
-- August 8th" are eight riders buying slots, while the two orders for "Boise
-- Mtn Bike Festival Coaching" are one fee, twice, from a festival.
--
-- One table with a `kind` rather than two tables. They share everything that
-- makes an event an event — name, dates, location, organization, status —
-- and the public Events page lists both. What differs is expressed as check
-- constraints, so an internal event with a host fee or an external event with
-- capacity is not merely discouraged, it is unstorable.

-- ─────────────────────────────────────────────
-- The columns each kind needs
-- ─────────────────────────────────────────────
alter table events
  add column kind text not null default 'internal' check (kind in ('internal', 'external')),
  -- External only. Which coach works it: they are the thing being sold, the
  -- fee is earned by their being there, and the commission engine below pays
  -- them for it.
  add column coach_id uuid references coaches(id),
  -- External only. The single agreed fee, in cents like every other amount
  -- here, and the day it actually arrived — null until it does.
  add column fee_cents integer,
  add column fee_received_on date,
  -- External only. Who is running it, and where a rider should go to sign up,
  -- since they cannot sign up here.
  add column host_name text,
  add column host_url text;

comment on column events.kind is
  'internal — Dirt Craft hosts it and sells a fixed number of slots here. '
  'external — someone else hosts it, a coach works it, and the host pays one '
  'fixed fee. An external event has no capacity, no price and no '
  'registrations: the host manages attendance and collects from riders.';

-- Capacity and price are an internal event's whole shape and meaningless for
-- an external one, so they stop being required for every row and become
-- required for internal rows only, below.
alter table events alter column capacity drop not null;
alter table events alter column price_cents drop not null;

-- Every existing row predates the split and is the kind that existed: slots
-- sold here. The column default covers new inserts; this covers the rows
-- already in dev and production.
update events set kind = 'internal' where kind is distinct from 'internal';

alter table events
  add constraint events_internal_shape check (
    kind <> 'internal' or (
      capacity is not null and capacity > 0
      and price_cents is not null and price_cents >= 0
      and coach_id is null
      and fee_cents is null and fee_received_on is null
      and host_name is null and host_url is null
    )),
  add constraint events_external_shape check (
    kind <> 'external' or (
      capacity is null and price_cents is null
      and coach_id is not null
      and fee_cents is not null and fee_cents >= 0
      and btrim(coalesce(host_name, '')) <> ''
    )),
  -- 'sold_out' is a statement about slots. An external event has none, so the
  -- status would be a lie that the public page would then print.
  add constraint events_external_status check (
    kind <> 'external' or status in ('open', 'cancelled', 'completed'));

create index idx_events_coach on events (coach_id) where coach_id is not null;

-- ─────────────────────────────────────────────
-- Nobody registers for somebody else's event
-- ─────────────────────────────────────────────
-- The capacity trigger already stood between a rider and a full event. It now
-- also stands between a rider and an event we do not run — because the honest
-- answer to "how many slots are left" for an external event is not "none", it
-- is "that is not ours to say". Enforced here rather than only in
-- register-event: the endpoint that happens to write this table today is not
-- the only thing that ever will.
create or replace function enforce_event_capacity() returns trigger as $$
declare
  v_kind text;
  v_capacity int;
  v_current_count int;
begin
  select kind, capacity into v_kind, v_capacity from events where id = new.event_id;

  if v_kind = 'external' then
    raise exception 'Event % is hosted by someone else; its host manages attendance, so registrations cannot be recorded here', new.event_id;
  end if;

  select count(*) into v_current_count from event_registrations where event_id = new.event_id;
  if v_current_count >= v_capacity then
    raise exception 'Event % is at capacity (%)', new.event_id, v_capacity;
  end if;

  return new;
end;
$$ language plpgsql;

-- ─────────────────────────────────────────────
-- An external event's fee is commissionable income
-- ─────────────────────────────────────────────
-- A coach who works a festival earned the fee the host paid for them, and a
-- commission plan covering their work should say so. The fee is not an order
-- — nobody bought anything here, there is no customer row and no line item —
-- so it enters the report as its own kind of line rather than by pretending
-- to be a sale.
alter table commission_report_lines
  add column event_id uuid references events(id) on delete set null;

comment on column commission_report_lines.event_id is
  'The external event whose host fee this line is for.';

alter table commission_report_lines drop constraint commission_report_lines_kind_check;
alter table commission_report_lines drop constraint commission_report_lines_adjustment_shape;

alter table commission_report_lines
  add constraint commission_report_lines_kind_check
  check (kind in ('booking', 'order', 'income', 'adjustment', 'external_event'));

alter table commission_report_lines
  add constraint commission_report_lines_adjustment_shape
  check (kind <> 'adjustment' or (booking_id is null and order_id is null and event_id is null and problem is null));

-- event_id belongs to exactly one kind of line, in both directions.
alter table commission_report_lines
  add constraint commission_report_lines_event_shape
  check ((kind = 'external_event') = (event_id is not null));

comment on column commission_report_lines.kind is
  'booking — one lesson taught (service_provided). order — one paid order '
  '(sale_completed). external_event — the fee a host paid for a coach to work '
  'their event. income — commission owed to this organization by another. '
  'adjustment — a period-level minimum, cap or flat fee.';

-- ---------------------------------------------------------------------------
-- Which plans an external event can qualify under
-- ---------------------------------------------------------------------------
-- A plan's criteria divide cleanly in two. Location and coach are questions an
-- external event can answer. Service, lesson category, package, customer email
-- and rider counts are not: an external event has no service, no package, no
-- customer of ours and an attendance only the host knows.
--
-- A plan that names any of those is describing lessons sold through this
-- system, so a festival fee is excluded from it rather than waved through on
-- the grounds that the criterion "doesn't apply". Silently counting a fee
-- under a plan that says "MTB Private Lessons only" would be the kind of
-- generosity nobody asked for and nobody could later explain.
create or replace function external_event_matches_plan(
  p_plan commission_plans,
  p_location_id uuid,
  p_coach_id uuid
)
returns boolean
language sql
immutable
as $$
  select (cardinality(p_plan.location_ids) = 0 or p_location_id = any (p_plan.location_ids))
     and (cardinality(p_plan.coach_ids) = 0 or p_coach_id = any (p_plan.coach_ids))
     and cardinality(p_plan.service_ids) = 0
     and cardinality(p_plan.lesson_category_ids) = 0
     and cardinality(p_plan.package_ids) = 0
     and cardinality(p_plan.customer_emails) = 0
     and p_plan.min_riders is null
     and p_plan.max_riders is null;
$$;

-- ---------------------------------------------------------------------------
-- Candidates
-- ---------------------------------------------------------------------------
-- Rebuilt rather than replaced: the returned table gains event_id, and a new
-- column is a new signature, not a replacement.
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

    -- ---------- …plus the host fees that arrived in the period ----------
    -- Dated by the day the money came in, exactly as an order is dated by
    -- paid_at. A fee not yet received is not yet a sale, and appears in the
    -- period it is finally paid — the same silence an unpaid order gets.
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

    -- ---------- …plus the events worked in the period ----------
    -- Dated by the day the coach was there, because that is when the service
    -- was provided. Whether the host has paid yet is a question about the
    -- host, not about whether the work happened — so unlike the sale basis,
    -- this does not wait for the money.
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

comment on function commission_report_candidates(uuid, uuid, date, date) is
  'What one plan qualifies in one period. A sale-based plan returns one line '
  'per paid order, valued at the order total, plus one per external-event fee '
  'received; a service-based plan returns one per lesson, with the numerator, '
  'divisor and position needed to work out its share, plus one per external '
  'event worked. Lines that cannot be worked out come back with problem set '
  'rather than being dropped.';

-- Dropping a function drops its grants with it, so they are restated here.
-- Both are admin machinery reached only by generate-commission-report on the
-- service role; PUBLIC gets execute by default and is revoked deliberately.
revoke execute on function external_event_matches_plan(commission_plans, uuid, uuid) from public, anon, authenticated;
grant execute on function external_event_matches_plan(commission_plans, uuid, uuid) to service_role;
revoke execute on function commission_report_candidates(uuid, uuid, date, date) from public, anon, authenticated;
grant execute on function commission_report_candidates(uuid, uuid, date, date) to service_role;
