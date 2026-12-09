-- Commission management.
--
-- Generalises the Port Gamble use fee into the thing it was always an
-- instance of: a commission somebody is owed on qualifying bookings, billed
-- on a schedule. A venue's cut of the lessons taught there is one shape of
-- that; a referral fee on what a coach sells is another.
--
-- Three levels, deliberately:
--
--   commission_plans       what the commission IS — who is owed, on what,
--                          how much, how often, and the default wording. A
--                          plan with organization_id null is global: a site
--                          admin defines it once and any organization can be
--                          switched on. A plan with organization_id set
--                          belongs to that organization alone and its own
--                          admins may change everything about it.
--
--   commission_enrolments  whether an organization is in, and the parts that
--                          are theirs: where the invoice goes, who reviews
--                          it, who approves it, and optional wording of
--                          their own.
--
--   commission_reports     one period's worth, per plan and organization,
--                          with its lines snapshotted. Unchanged in spirit
--                          from the usage fee reports it replaces.
--
-- Qualification is a set of plain columns rather than an expression
-- language. Each dimension is OR within itself and AND across the others,
-- and an empty one means "no restriction", so a plan with nothing set
-- matches every booking. Every one of them compares against a column that
-- already exists and is indexed — there is no parser here, and there should
-- never be one.
--
-- The one criterion that cannot be applied as a plain WHERE is price: a
-- booking's commissionable amount is its order's total divided across the
-- lessons that order covered, so it has to be worked out before it can be
-- compared. The report query applies the price range after that division;
-- everything else filters before it.

-- ---------------------------------------------------------------------------
-- Organization branding
-- ---------------------------------------------------------------------------

alter table organizations
  add column logo_path text;

comment on column organizations.logo_path is
  'Path in the commissions storage bucket to this organization''s logo, used '
  'on its reports and invoices. Null, missing or unreadable falls back to the '
  'bundled Dirt Craft MTB logo, so a broken image can never fail a run.';

-- ---------------------------------------------------------------------------
-- Plans
-- ---------------------------------------------------------------------------

create table commission_plans (
  id uuid primary key default gen_random_uuid(),

  -- Null: a global plan, defined by a site admin and offered to every
  -- organization. Set: private to that organization, theirs to change.
  organization_id uuid references organizations(id) on delete cascade,

  name text not null check (btrim(name) <> ''),
  description text,
  active boolean not null default true,

  -- Which date decides the period a booking falls in.
  --   service_provided — when the lesson was taught (bookings.starts_at)
  --   sale_completed   — when the order was paid (orders.paid_at, 0044)
  basis text not null default 'service_provided'
    check (basis in ('service_provided', 'sale_completed')),

  period text not null default 'monthly'
    check (period in ('monthly', 'quarterly', 'annually')),

  -- Periods are calendar periods on this clock: quarters are three-month
  -- boundaries and a year is a calendar year.
  timezone text not null default 'America/Los_Angeles',
  constraint commission_plans_timezone_valid check (now() at time zone timezone is not null),

  -- Who is owed: { "name": "...", "lines": ["...", "..."] }
  payee jsonb not null default '{"name": "", "lines": []}'::jsonb
    check (jsonb_typeof(payee -> 'lines') = 'array'),

  -- Invoice numbers: PREFIX-2026-8 monthly, PREFIX-2026-Q3 quarterly,
  -- PREFIX-2026 annually. The monthly form is unpadded and must stay that
  -- way where an existing accounts history depends on it.
  invoice_prefix text not null check (btrim(invoice_prefix) <> ''),

  -- ---- how much ----
  --   percentage  — rate_bps of the commissionable amount, or, when tiers is
  --                 set, the rate whose band the period's total revenue falls
  --                 in. The tier is chosen once for the whole period, so the
  --                 per-line arithmetic is unaffected and the lines still add
  --                 up to the total.
  --   per_booking — amount_cents for each qualifying booking.
  --   per_period  — amount_cents once, whatever the volume.
  method text not null default 'percentage'
    check (method in ('percentage', 'per_booking', 'per_period')),
  rate_bps integer check (rate_bps >= 0 and rate_bps <= 10000),
  -- [{"min_revenue_cents": 0, "rate_bps": 1000}, {"min_revenue_cents": 500000, "rate_bps": 800}]
  tiers jsonb check (tiers is null or jsonb_typeof(tiers) = 'array'),
  amount_cents integer check (amount_cents >= 0),

  -- Applied to the period as a whole, as their own visible lines on the
  -- report rather than by quietly bending the total.
  minimum_cents integer check (minimum_cents >= 0),
  cap_cents integer check (cap_cents >= 0),
  constraint commission_plans_minimum_below_cap
    check (minimum_cents is null or cap_cents is null or minimum_cents <= cap_cents),

  -- A percentage plan needs a rate or tiers; a flat one needs an amount.
  constraint commission_plans_method_configured check (
    (method = 'percentage' and (rate_bps is not null or tiers is not null))
    or (method in ('per_booking', 'per_period') and amount_cents is not null)
  ),

  -- ---- what qualifies ----
  -- Empty array means this dimension doesn't restrict anything.
  location_ids uuid[] not null default '{}',
  service_ids uuid[] not null default '{}',
  lesson_category_ids uuid[] not null default '{}',
  coach_ids uuid[] not null default '{}',
  package_ids uuid[] not null default '{}',
  -- Lowercased. Customers are not deduplicated — every order writes a new
  -- customers row — so a person is identified by their email, not by an id.
  customer_emails text[] not null default '{}',

  min_riders integer check (min_riders >= 0),
  max_riders integer check (max_riders >= 0),
  constraint commission_plans_rider_range check (min_riders is null or max_riders is null or min_riders <= max_riders),

  -- Against the booking's commissionable amount, after the order is divided.
  min_price_cents integer check (min_price_cents >= 0),
  max_price_cents integer check (max_price_cents >= 0),
  constraint commission_plans_price_range
    check (min_price_cents is null or max_price_cents is null or min_price_cents <= max_price_cents),

  -- ---- default wording ----
  -- Written generically. Placeholders: {{Location}}, {{MonthYear}},
  -- {{Organization}}, {{InvoiceNumber}}.
  report_title_template text not null default '{{Organization}} Commission Report – {{MonthYear}}',
  invoice_description_template text not null default 'Commission - {{MonthYear}}',
  report_email_subject text not null default 'Commission Report - {{MonthYear}}',
  report_email_body text not null default 'Please find the attached commission report.',
  invoice_email_subject text not null default 'Invoice {{InvoiceNumber}} - {{MonthYear}}',
  invoice_email_body text not null default 'Attached is the invoice for this period.',

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table commission_plans is
  'What a commission is: who is owed, on which bookings, how much and how '
  'often. organization_id null means a global plan offered to every '
  'organization; set means it belongs to that organization alone.';

create index commission_plans_scope_idx on commission_plans (organization_id, active);

alter table commission_plans enable row level security;

-- ---------------------------------------------------------------------------
-- Enrolments
-- ---------------------------------------------------------------------------

create table commission_enrolments (
  plan_id uuid not null references commission_plans(id) on delete cascade,
  organization_id uuid not null references organizations(id) on delete cascade,

  -- Off by default: a global plan being offered to an organization is not
  -- the same as that organization owing it.
  enabled boolean not null default false,

  report_recipients text[] not null default '{}',
  invoice_recipient text,
  approver_email text,

  -- Null means use the plan's. An organization that wants its own voice can
  -- set any of these without affecting anyone else on the same plan.
  report_title_template text,
  invoice_description_template text,
  report_email_subject text,
  report_email_body text,
  invoice_email_subject text,
  invoice_email_body text,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  primary key (plan_id, organization_id)
);

comment on table commission_enrolments is
  'Whether an organization is on a plan, and the parts that are theirs: where '
  'the report and invoice go, who approves, and optional wording of their own.';

alter table commission_enrolments enable row level security;

-- ---------------------------------------------------------------------------
-- Reports
-- ---------------------------------------------------------------------------

create table commission_reports (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid not null references commission_plans(id),
  organization_id uuid not null references organizations(id),

  -- Half-open [period_start, period_end), worked out on the plan's clock.
  period_start date not null,
  period_end date not null,
  constraint commission_reports_period_order check (period_end > period_start),
  -- "August 2026", "Q3 2026", "2026" — printed, and used for {{MonthYear}}.
  period_label text not null,
  -- For the invoice number: the month, the quarter, or 1 for a year.
  year integer not null check (year between 2000 and 2999),
  period_index integer not null check (period_index between 1 and 12),

  invoice_number text not null,
  invoice_date date not null,

  total_bookings integer not null default 0 check (total_bookings >= 0),
  total_revenue_cents integer not null default 0,
  total_commission_cents integer not null default 0,

  -- What the plan said at the time, so changing a plan later can never
  -- reinterpret a report that has already gone out.
  method text not null,
  rate_bps integer,
  amount_cents integer,

  status text not null default 'draft'
    check (status in ('draft', 'approved', 'sending', 'sent', 'failed')),

  report_pdf_path text,
  invoice_pdf_path text,

  approved_by uuid references auth.users(id) on delete set null,
  approved_at timestamptz,
  report_sent_at timestamptz,
  invoice_sent_at timestamptz,
  last_error text,

  -- The wording this report actually goes out with.
  report_title text,
  invoice_description text,
  report_email_subject text,
  report_email_body text,
  invoice_email_subject text,
  invoice_email_body text,
  copy_customized boolean not null default false,

  created_at timestamptz not null default now(),

  unique (plan_id, organization_id, period_start)
);

comment on table commission_reports is
  'One period of one plan for one organization. draft -> approved -> sending '
  '-> sent, with sending claimed atomically so approving twice cannot send '
  'twice. Report and invoice delivery are tracked separately so a retry only '
  're-sends what did not go.';

create index commission_reports_recent_idx
  on commission_reports (organization_id, plan_id, period_start desc);

alter table commission_reports enable row level security;

-- ---------------------------------------------------------------------------
-- Report lines
-- ---------------------------------------------------------------------------

create table commission_report_lines (
  id uuid primary key default gen_random_uuid(),
  report_id uuid not null references commission_reports(id) on delete cascade,

  --   booking    — one qualifying booking
  --   adjustment — a period-level minimum or cap, shown as its own line so
  --                the figures in the table still add up to the total
  --                printed under them
  kind text not null default 'booking' check (kind in ('booking', 'adjustment')),

  booking_id uuid references bookings(id) on delete set null,

  -- The local date that put this in the period: the lesson's date, or the
  -- day the order was paid. A date, not a timestamp, so nothing can shift it
  -- across a period boundary later.
  occurred_on date not null,
  order_ref text not null default '',
  -- What the report prints in its description column.
  description text not null,

  amount_cents integer not null default 0,
  commission_cents integer not null default 0,

  excluded boolean not null default false,
  exclusion_note text,
  check (not excluded or btrim(coalesce(exclusion_note, '')) <> ''),
  -- Why this line could not be worked out. Blocks approval until an admin
  -- fixes the order and rebuilds, or leaves the line off with a reason.
  problem text,
  -- An adjustment is produced by the plan, not by a booking, so it can never
  -- be the thing that is unpriceable.
  constraint commission_report_lines_adjustment_shape
    check (kind = 'booking' or (booking_id is null and problem is null)),

  created_at timestamptz not null default now()
);

create index commission_report_lines_report_idx
  on commission_report_lines (report_id, occurred_on, order_ref);

alter table commission_report_lines enable row level security;

-- No RLS policies on any of these: every table in this schema is
-- deny-by-default and all admin access goes through Edge Functions on the
-- service role, as orders and payments do.

-- ---------------------------------------------------------------------------
-- Approval guard
-- ---------------------------------------------------------------------------

create or replace function commission_report_approvable()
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
  from commission_report_lines
  where report_id = new.id and problem is not null and not excluded;

  if v_unresolved > 0 then
    raise exception
      'This report has % line(s) that could not be worked out, so it cannot be approved. First: %',
      v_unresolved, v_first
      using errcode = '55000';
  end if;

  return new;
end;
$$;

create trigger commission_reports_approvable
  before update on commission_reports
  for each row
  execute function commission_report_approvable();

revoke execute on function commission_report_approvable() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Storage
-- ---------------------------------------------------------------------------

-- Generated PDFs, and organization logos under logos/.
insert into storage.buckets (id, name, public)
values ('commissions', 'commissions', false)
on conflict (id) do nothing;

update storage.objects set bucket_id = 'commissions' where bucket_id = 'usage-fees';

-- ---------------------------------------------------------------------------
-- Carry the usage fee setup across
-- ---------------------------------------------------------------------------

-- Whatever each environment had configured comes with it — dev keeps the
-- addresses that were entered there, and nothing has to be typed again.
-- Test addresses deliberately aren't written into this file, so nothing
-- environment-specific rides along to production.
do $$
declare
  v_setting record;
  v_plan_id uuid;
begin
  if to_regclass('public.location_usage_fee_settings') is null then
    return;
  end if;

  for v_setting in
    execute 'select s.*, l.name as location_name from location_usage_fee_settings s join locations l on l.id = s.location_id'
  loop
    -- One global plan per location, so another organization teaching at the
    -- same venue can simply be enrolled.
    insert into commission_plans (
      organization_id, name, description, active, basis, period, timezone,
      payee, invoice_prefix, method, rate_bps,
      location_ids,
      report_title_template, invoice_description_template,
      report_email_subject, report_email_body, invoice_email_subject, invoice_email_body
    )
    values (
      null,
      v_setting.location_name || ' Use Fee',
      'Venue use fee on lessons taught at ' || v_setting.location_name || '.',
      true, 'service_provided', 'monthly', v_setting.timezone,
      v_setting.payee, v_setting.invoice_prefix, 'percentage', v_setting.rate_bps,
      array[v_setting.location_id],
      v_setting.report_title_template, v_setting.invoice_description_template,
      v_setting.report_email_subject, v_setting.report_email_body,
      v_setting.invoice_email_subject, v_setting.invoice_email_body
    )
    returning id into v_plan_id;

    insert into commission_enrolments (
      plan_id, organization_id, enabled, report_recipients, invoice_recipient, approver_email
    )
    values (
      v_plan_id, v_setting.organization_id, true,
      v_setting.report_recipients, v_setting.invoice_recipient, v_setting.approver_email
    );
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Retire the usage fee tables
-- ---------------------------------------------------------------------------

drop trigger if exists location_usage_fee_reports_approvable on location_usage_fee_reports;
drop function if exists location_usage_fee_report_approvable();
drop function if exists location_usage_fee_candidates(uuid, uuid, int, int);

drop table if exists location_usage_fee_report_lines;
drop table if exists location_usage_fee_reports;
drop table if exists location_usage_fee_settings;

-- ---------------------------------------------------------------------------
-- Audit events
-- ---------------------------------------------------------------------------

update audit_log set event_type = 'commission' where event_type = 'usage_fee';

alter table audit_log drop constraint audit_log_event_type_check;
alter table audit_log add constraint audit_log_event_type_check
  check (event_type in (
    'login', 'purchase', 'email', 'config_change', 'order_change',
    'calendar_sync', 'payment', 'commission'
  ));
