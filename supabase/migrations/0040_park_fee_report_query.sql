-- The query behind a monthly park use-fee report.
--
-- park_fee_report_candidates() returns every lesson taught at one park, for
-- one organization, in one calendar month, along with the facts needed to
-- price it. It deliberately does NOT do the money arithmetic: splitting an
-- order across its lessons and rounding the fee happen in TypeScript, in
-- _shared/park-fees/math.ts, which is tested and shared with the PDF
-- renderer. Keeping one implementation of that arithmetic is the point —
-- the legacy script rounded rows for display but summed unrounded floats,
-- so its table didn't add up to its own total.
--
-- How a lesson is priced, matching the legacy system: take what was paid for
-- the order, divide by how many lessons that order included, regardless of
-- category or type. This function returns the numerator (source_total_cents),
-- the divisor (lesson_count) and a stable position (lesson_index); the caller
-- computes splitCents(source_total_cents, lesson_count)[lesson_index].
--
-- Two details that are easy to get wrong:
--
--   * The divisor counts every lesson the order included, not just the ones
--     at this park or in this month. A customer who books three sessions on
--     one order and rides one of them at Port Gamble owes a fee on a third
--     of the order, not on all of it.
--
--   * A package is divided by the credits it includes, not by the sessions
--     scheduled at checkout. A four-pack scheduled one-at-a-time creates its
--     later sessions on their own zero-dollar orders; dividing those by
--     their own order total would price them at nothing and underpay the
--     county. Unused credits are simply never billed, which is what the
--     legacy system did when it divided by the pack size in the product name.
--
-- Selection follows from the report being run after the month is over, so
-- anything still on the calendar is treated as a lesson that happened:
-- confirmed, completed and no_show all count. Only cancellations are
-- dropped — the booking itself, or its whole order (an order abandoned at
-- checkout becomes 'failed' and its bookings 'cancelled'). Whether the money
-- arrived is irrelevant; a check order sits unpaid for weeks and its lessons
-- still owe a fee.
--
-- Cancelled lessons stay in the DIVISOR even though they're dropped from the
-- report: three sessions bought for $750 are $250 each whether or not one was
-- later called off. That matches the legacy fixed pack-size division and
-- keeps the divisor stable, so re-running a month never re-prices it.

-- ---------------------------------------------------------------------------
-- Which clock decides what month a lesson falls in.
-- ---------------------------------------------------------------------------

-- Port Gamble is in Washington, but this table already holds parks in Central
-- time (Nashville, Lock 4, Bells Bend), so the month window can't assume
-- Pacific. It's the PARK's local day that matters, not the coach's: a coach
-- in another timezone teaching at Port Gamble is still teaching a Port Gamble
-- calendar day.
alter table park_fee_settings
  add column timezone text not null default 'America/Los_Angeles';

-- Rejects a typo now rather than silently shifting a month's boundary later.
-- A malformed timezone has produced 3am slots in this codebase before.
alter table park_fee_settings
  add constraint park_fee_settings_timezone_valid
  check (now() at time zone timezone is not null);

comment on column park_fee_settings.timezone is
  'The park''s own timezone. The report month is a calendar month on this '
  'clock, as a half-open range, so a lesson at 11:30pm on the last of the '
  'month is in that month and one at 12:10am on the 1st is in the next.';

-- ---------------------------------------------------------------------------
-- The candidates for one month's report.
-- ---------------------------------------------------------------------------

create or replace function park_fee_report_candidates(
  p_organization_id uuid,
  p_location_id uuid,
  p_year int,
  p_month int
)
returns table (
  booking_id uuid,
  lesson_date date,
  order_ref text,
  service_name text,
  category text,
  booking_status text,
  order_status text,
  source_total_cents int,
  lesson_count int,
  lesson_index int,
  is_package boolean,
  problem text
)
language plpgsql
stable
set search_path = public
as $$
declare
  v_timezone text;
  v_first date;
  v_starts_at timestamptz;
  v_ends_at timestamptz;
begin
  if p_month < 1 or p_month > 12 then
    raise exception 'Month must be 1-12, got %.', p_month using errcode = '22023';
  end if;

  select s.timezone into v_timezone
  from park_fee_settings s
  where s.organization_id = p_organization_id and s.location_id = p_location_id;

  -- No settings row means this organization owes nothing at this park. That
  -- is a caller error rather than an empty report: generating a report for a
  -- park with no rate would quietly produce zero fees.
  if v_timezone is null then
    raise exception 'No park fee settings for this organization and location.' using errcode = 'P0002';
  end if;

  v_first := make_date(p_year, p_month, 1);
  -- Half-open [first of month, first of next month), built on the park's
  -- clock and then converted, so the boundaries land on local midnight
  -- rather than on UTC midnight. pg_cron runs in UTC.
  v_starts_at := v_first::timestamp at time zone v_timezone;
  v_ends_at := (v_first + interval '1 month')::timestamp at time zone v_timezone;

  return query
  with
  -- Every booking that belongs to a package purchase, so a purchase can be
  -- divided across all of its sessions wherever they were scheduled.
  package_bookings as (
    select
      b.id as booking_id,
      pp.id as purchase_id,
      pp.price_cents,
      row_number() over (partition by pp.id order by b.starts_at, b.id) - 1 as idx
    from bookings b
    join package_purchase_items ppi on ppi.id = b.package_purchase_item_id
    join package_purchases pp on pp.id = ppi.purchase_id
  ),
  -- Credits the package includes. This is the divisor for a package, and it
  -- can exceed the number of sessions actually booked.
  package_credits as (
    select ppi.purchase_id, sum(ppi.quantity)::int as credits
    from package_purchase_items ppi
    group by ppi.purchase_id
  ),
  -- Lessons per directly-bought order: every booking on the order, at any
  -- park, in any month, cancelled or not.
  order_bookings as (
    select
      b.id as booking_id,
      oi.order_id,
      row_number() over (partition by oi.order_id order by b.starts_at, b.id) - 1 as idx,
      count(*) over (partition by oi.order_id)::int as lessons
    from bookings b
    join order_items oi on oi.id = b.order_item_id
    where b.package_purchase_item_id is null
  )
  select
    b.id,
    (b.starts_at at time zone v_timezone)::date,
    -- The order as the customer knows it: the WooCommerce number when the
    -- order was migrated from the old site, otherwise our own.
    coalesce(o.legacy_order_number, o.order_number)::text,
    s.name,
    -- The report's Product column. The legacy script read this off the
    -- WooCommerce product name and so does this: rider counts don't say
    -- whether a lesson was sold as a group.
    case when s.name ilike '%group%' then 'Group Lesson' else 'Private Lesson' end,
    b.status,
    o.status,
    case when pb.booking_id is not null then pb.price_cents else o.total_cents end,
    case when pb.booking_id is not null then pc.credits else ob.lessons end,
    case when pb.booking_id is not null then pb.idx::int else ob.idx::int end,
    pb.booking_id is not null,
    -- A line that can't be priced is returned anyway, flagged, so it shows on
    -- the draft and blocks approval. The legacy script filtered failed
    -- lookups out and underpaid the county with no warning.
    case
      when b.status = 'pending_payment'
        then 'This lesson is still held for a checkout that was never finished.'
      when coalesce(
        case when pb.booking_id is not null then pc.credits else ob.lessons end, 0) < 1
        then 'No lessons could be counted on this order, so there is nothing to divide by.'
      when coalesce(
        case when pb.booking_id is not null then pb.price_cents else o.total_cents end, 0) < 1
        then 'This order has no amount to divide, so the lesson has no price.'
      else null
    end
  from bookings b
  join order_items oi on oi.id = b.order_item_id
  join orders o on o.id = oi.order_id
  join services s on s.id = b.service_id
  join coaches c on c.id = b.coach_id
  left join package_bookings pb on pb.booking_id = b.id
  left join package_credits pc on pc.purchase_id = pb.purchase_id
  left join order_bookings ob on ob.booking_id = b.id
  where b.location_id = p_location_id
    and c.organization_id = p_organization_id
    and b.starts_at >= v_starts_at
    and b.starts_at < v_ends_at
    and b.status <> 'cancelled'
    and o.status not in ('cancelled', 'failed')
  order by b.starts_at, b.id;
end;
$$;

comment on function park_fee_report_candidates(uuid, uuid, int, int) is
  'Lessons taught at one park, for one organization, in one calendar month on '
  'the park''s clock, with the numerator, divisor and position needed to price '
  'each one. Rows that cannot be priced come back with problem set rather than '
  'being dropped.';

-- Only the Edge Functions, on the service role, ever run this.
revoke execute on function park_fee_report_candidates(uuid, uuid, int, int) from public, anon, authenticated;
grant execute on function park_fee_report_candidates(uuid, uuid, int, int) to service_role;
