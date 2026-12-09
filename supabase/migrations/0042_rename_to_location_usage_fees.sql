-- Rename park fees to location usage fees.
--
-- Port Gamble Heritage Park happens to be a park, but nothing about the
-- feature is: it is a fee a venue charges for the lessons taught there, and
-- the next one could be a bike park, a private trail network or a fairground.
-- Naming the tables after the one venue that exists today would have made
-- every later one read as a special case.
--
-- Nothing here changes behaviour. Only names change, and only names that are
-- ours: the invoice prefix, the payee and the numbering the county's
-- QuickBooks history depends on are data, and are untouched.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

alter table park_fee_settings rename to location_usage_fee_settings;
alter table park_fee_reports rename to location_usage_fee_reports;
alter table park_fee_report_lines rename to location_usage_fee_report_lines;

-- Renaming a table leaves its constraints and indexes under the old names,
-- which then show up in error messages. Bring them along.
alter table location_usage_fee_settings
  rename constraint park_fee_settings_timezone_valid to location_usage_fee_settings_timezone_valid;
alter index park_fee_reports_recent_idx rename to location_usage_fee_reports_recent_idx;
alter index park_fee_report_lines_report_idx rename to location_usage_fee_report_lines_report_idx;

comment on table location_usage_fee_settings is
  'Per-organization, per-location usage fee setup. A row here is what makes a '
  'location chargeable for that organization; no row means no fee is owed.';
comment on table location_usage_fee_reports is
  'One monthly usage fee report per organization and location. Status moves '
  'draft -> approved -> sending -> sent; sending is claimed atomically so '
  'approving twice cannot send twice.';
comment on table location_usage_fee_report_lines is
  'Snapshot of the lessons on a report. A booking with no derivable price is '
  'still written here, flagged, so it blocks approval instead of silently '
  'vanishing.';

comment on column location_usage_fee_settings.timezone is
  'The location''s own timezone. The report month is a calendar month on this '
  'clock, as a half-open range, so a lesson at 11:30pm on the last of the '
  'month is in that month and one at 12:10am on the 1st is in the next.';

-- ---------------------------------------------------------------------------
-- The month's candidates
-- ---------------------------------------------------------------------------

drop function if exists park_fee_report_candidates(uuid, uuid, int, int);

create or replace function location_usage_fee_candidates(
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
  from location_usage_fee_settings s
  where s.organization_id = p_organization_id and s.location_id = p_location_id;

  if v_timezone is null then
    raise exception 'No usage fee settings for this organization and location.' using errcode = 'P0002';
  end if;

  v_first := make_date(p_year, p_month, 1);
  v_starts_at := v_first::timestamp at time zone v_timezone;
  v_ends_at := (v_first + interval '1 month')::timestamp at time zone v_timezone;

  return query
  with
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
  package_credits as (
    select ppi.purchase_id, sum(ppi.quantity)::int as credits
    from package_purchase_items ppi
    group by ppi.purchase_id
  ),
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
    coalesce(o.legacy_order_number, o.order_number)::text,
    s.name,
    case when s.name ilike '%group%' then 'Group Lesson' else 'Private Lesson' end,
    b.status,
    o.status,
    case when pb.booking_id is not null then pb.price_cents else o.total_cents end,
    case when pb.booking_id is not null then pc.credits else ob.lessons end,
    case when pb.booking_id is not null then pb.idx::int else ob.idx::int end,
    pb.booking_id is not null,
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

comment on function location_usage_fee_candidates(uuid, uuid, int, int) is
  'Lessons taught at one location, for one organization, in one calendar month '
  'on the location''s clock, with the numerator, divisor and position needed to '
  'price each one. Rows that cannot be priced come back with problem set '
  'rather than being dropped.';

revoke execute on function location_usage_fee_candidates(uuid, uuid, int, int) from public, anon, authenticated;
grant execute on function location_usage_fee_candidates(uuid, uuid, int, int) to service_role;

-- ---------------------------------------------------------------------------
-- The approval guard
-- ---------------------------------------------------------------------------

drop trigger if exists park_fee_reports_approvable on location_usage_fee_reports;
drop function if exists park_fee_report_approvable();

create or replace function location_usage_fee_report_approvable()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_unresolved int;
  v_first text;
begin
  if new.status <> 'approved' or old.status = 'approved' then
    return new;
  end if;

  select count(*), min(problem) into v_unresolved, v_first
  from location_usage_fee_report_lines
  where report_id = new.id and problem is not null and not excluded;

  if v_unresolved > 0 then
    raise exception
      'This report has % lesson(s) that could not be priced, so it cannot be approved. First: %',
      v_unresolved, v_first
      using errcode = '55000';
  end if;

  return new;
end;
$$;

create trigger location_usage_fee_reports_approvable
  before update on location_usage_fee_reports
  for each row
  execute function location_usage_fee_report_approvable();

revoke execute on function location_usage_fee_report_approvable() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Storage
-- ---------------------------------------------------------------------------

-- A new bucket, with anything already generated moved across. The old
-- 'park-fees' bucket is deliberately left behind: Storage refuses bucket
-- deletes from SQL (storage.protect_delete), so it has to be removed from
-- the dashboard, and an empty unused bucket is harmless until then.
insert into storage.buckets (id, name, public)
values ('usage-fees', 'usage-fees', false)
on conflict (id) do nothing;

update storage.objects set bucket_id = 'usage-fees' where bucket_id = 'park-fees';

-- ---------------------------------------------------------------------------
-- Audit events
-- ---------------------------------------------------------------------------

update audit_log set event_type = 'usage_fee' where event_type = 'park_fee';

alter table audit_log drop constraint audit_log_event_type_check;
alter table audit_log add constraint audit_log_event_type_check
  check (event_type in (
    'login', 'purchase', 'email', 'config_change', 'order_change',
    'calendar_sync', 'payment', 'usage_fee'
  ));
