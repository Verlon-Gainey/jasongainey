-- Monthly park use-fee reporting, replacing the legacy Google Apps Script.
--
-- Dirt Craft MTB owes Kitsap County Parks 10% of lesson revenue earned at
-- Port Gamble Heritage Park. Once the month is over, a report (one row per
-- lesson, sent to the county) and an internal invoice (sent into QuickBooks)
-- are generated, approved by an org admin, and emailed.
--
-- What this migration sets up:
--   park_fee_settings     — per (organization, location): the rate, the
--     invoice prefix, who is billed, who is emailed and what those emails
--     say. Locations are shared across organizations, so fee settings cannot
--     live on the location itself. A missing row means that organization
--     owes no fee at that park, which is how every park but Port Gamble and
--     every organization but Dirt Craft MTB stays out of this entirely.
--   park_fee_reports      — one per (organization, location, month), moving
--     draft -> approved -> sending -> sent, with failed for a delivery that
--     broke partway. report_sent_at and invoice_sent_at are separate so a
--     retry only re-sends the half that didn't go.
--   park_fee_report_lines — a snapshot of the lessons a report covered.
--     Editing an order later never rewrites a report that already exists.
--   organizations.billing_name / billing_address_lines — the Bill To block on
--     the invoice. It's the organization's own identity, so it lives here
--     rather than being repeated in every park's settings.
--
-- Money is integer cents throughout and the fee rate is basis points
-- (1000 = 10%), so no float ever touches a total — the legacy script summed
-- unrounded floats and its table didn't always add up to its own total.
--
-- Per-lesson price is NOT stored on the booking. It's derived when the
-- report is generated, the way the legacy system did it: the order's total
-- divided by the number of lessons that order included. For a package, the
-- divisor is the credits the package includes (package_purchase_items), not
-- just the sessions scheduled at checkout — otherwise the sessions redeemed
-- later would be priced at zero and the county would be underpaid.

-- ---------------------------------------------------------------------------
-- The invoice's Bill To block.
-- ---------------------------------------------------------------------------

alter table organizations
  add column billing_name text,
  add column billing_address_lines text[] not null default '{}';

comment on column organizations.billing_name is
  'Legal/billing name for the Bill To block on park use-fee invoices. '
  'Falls back to organizations.name when not set.';
comment on column organizations.billing_address_lines is
  'Address lines for the Bill To block, in display order.';

-- ---------------------------------------------------------------------------
-- Per-organization, per-park fee settings.
-- ---------------------------------------------------------------------------

create table park_fee_settings (
  organization_id uuid not null references organizations(id) on delete cascade,
  location_id uuid not null references locations(id) on delete cascade,

  -- 1000 = 10%. Basis points so the rate is exact and the arithmetic stays
  -- in integers.
  rate_bps integer not null check (rate_bps >= 0 and rate_bps <= 10000),

  -- Invoice numbers are '{prefix}-{year}-{month}' with an UNPADDED month
  -- ('PG-2026-8'). QuickBooks history is keyed on this exact shape, so it
  -- must not be "tidied up" to a padded month.
  invoice_prefix text not null check (btrim(invoice_prefix) <> ''),

  -- Who the invoice is from: { "name": "Kitsap County Parks",
  --   "lines": ["Att Scott Snively", "614 Division Street MS-1", ...] }
  payee jsonb not null check (
    jsonb_typeof(payee -> 'lines') = 'array'
    and btrim(coalesce(payee ->> 'name', '')) <> ''
  ),

  -- The county representatives who receive the report. A list: the report
  -- used to go to one person and now goes to several.
  report_recipients text[] not null default '{}',
  report_email_subject text not null,
  report_email_body text not null,

  -- The QuickBooks inbound email address the invoice is sent to.
  invoice_recipient text,
  invoice_email_subject text not null,
  invoice_email_body text not null,

  -- Who is asked to approve the draft before anything is sent.
  approver_email text,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  primary key (organization_id, location_id)
);

comment on table park_fee_settings is
  'Per-organization, per-park use-fee setup. A row here is what makes a park '
  'chargeable for that organization; no row means no fee is owed.';
comment on column park_fee_settings.report_email_subject is
  'Supports the placeholder {{MonthYear}}, e.g. "August 2026".';
comment on column park_fee_settings.report_email_body is
  'Plain text, supports {{MonthYear}}. The greeting is part of the body so '
  'it can be changed now that several county representatives are on it.';

alter table park_fee_settings enable row level security;

-- ---------------------------------------------------------------------------
-- One report per organization, park and month.
-- ---------------------------------------------------------------------------

create table park_fee_reports (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id),
  location_id uuid not null references locations(id),

  -- The report period, as a calendar month in the park's local time.
  year integer not null check (year between 2000 and 2999),
  month integer not null check (month between 1 and 12),

  invoice_number text not null,
  -- Set once, when the draft is first generated, so a reprint is identical.
  invoice_date date not null,

  -- Totals are sums of the ROUNDED per-lesson fees, so the table on the PDF
  -- always adds up to the total it prints.
  total_lessons integer not null default 0 check (total_lessons >= 0),
  total_revenue_cents integer not null default 0 check (total_revenue_cents >= 0),
  total_fees_cents integer not null default 0 check (total_fees_cents >= 0),
  -- Snapshot of the rate used, so changing the rate later can't silently
  -- reinterpret a report that was already sent.
  rate_bps integer not null,

  status text not null default 'draft'
    check (status in ('draft', 'approved', 'sending', 'sent', 'failed')),

  report_pdf_path text,
  invoice_pdf_path text,

  approved_by uuid references auth.users(id) on delete set null,
  approved_at timestamptz,
  -- Tracked separately: if the county email lands and the QuickBooks one
  -- fails, a retry must not send the county a second copy.
  report_sent_at timestamptz,
  invoice_sent_at timestamptz,
  last_error text,

  created_at timestamptz not null default now(),

  unique (organization_id, location_id, year, month)
);

comment on table park_fee_reports is
  'One monthly park use-fee report per organization and park. Status moves '
  'draft -> approved -> sending -> sent; sending is claimed atomically so '
  'approving twice cannot send twice.';
comment on column park_fee_reports.invoice_number is
  'Legacy format, unpadded month: PG-2026-8. QuickBooks history depends on it.';

create index park_fee_reports_recent_idx
  on park_fee_reports (organization_id, location_id, year desc, month desc);

alter table park_fee_reports enable row level security;

-- ---------------------------------------------------------------------------
-- The lessons a report covered, frozen at generation time.
-- ---------------------------------------------------------------------------

create table park_fee_report_lines (
  id uuid primary key default gen_random_uuid(),
  report_id uuid not null references park_fee_reports(id) on delete cascade,
  -- Kept for traceability only. Everything the report prints is snapshotted
  -- in the columns below, so a later edit to the booking, its order or its
  -- service name cannot change a report that already exists.
  booking_id uuid references bookings(id) on delete set null,

  -- The lesson's local calendar date at the park, not a timestamp: this is
  -- what decides which month the lesson falls in, and it must not be able to
  -- shift under a timezone conversion once stored.
  lesson_date date not null,
  -- The order as the customer knows it: the legacy WooCommerce number when
  -- the order was migrated, otherwise the site's own order number.
  order_ref text not null,
  -- The service name at the time, for reference when a line is queried.
  service_name text,
  -- 'Group Lesson' or 'Private Lesson', decided from the service name.
  category text not null,

  unit_price_cents integer not null check (unit_price_cents >= 0),
  fee_cents integer not null check (fee_cents >= 0),

  -- An admin can drop a line from a draft, with a reason. Excluded lines are
  -- kept and shown, never deleted, so the report explains itself.
  excluded boolean not null default false,
  exclusion_note text,
  check (not excluded or btrim(coalesce(exclusion_note, '')) <> ''),

  created_at timestamptz not null default now()
);

comment on table park_fee_report_lines is
  'Snapshot of the lessons on a report. A booking with no derivable price is '
  'still written here, flagged, so it blocks approval instead of silently '
  'vanishing the way the legacy script dropped failed lookups.';

create index park_fee_report_lines_report_idx
  on park_fee_report_lines (report_id, lesson_date, order_ref);

alter table park_fee_report_lines enable row level security;

-- No RLS policies on any of the three tables. Every table in this schema is
-- deny-by-default and all admin access goes through Edge Functions using the
-- service role, which bypasses RLS — the same pattern as orders and payments.

-- ---------------------------------------------------------------------------
-- Storage for the generated PDFs.
-- ---------------------------------------------------------------------------

-- Private bucket, laid out as
-- {organization_id}/{location_id}/{year}-{month}/report.pdf (and invoice.pdf).
-- Read back through short-lived signed URLs generated server-side, as the
-- signed-documents bucket does (migration 0003). No storage.objects policies:
-- the service role is the only thing that should ever touch it.
insert into storage.buckets (id, name, public)
values ('park-fees', 'park-fees', false)
on conflict (id) do nothing;

-- ---------------------------------------------------------------------------
-- Audit events for park fee activity.
-- ---------------------------------------------------------------------------

-- Generating, approving and sending a report are business events worth their
-- own audit type; the emails themselves are already recorded as 'email'.
alter table audit_log drop constraint audit_log_event_type_check;
alter table audit_log add constraint audit_log_event_type_check
  check (event_type in (
    'login', 'purchase', 'email', 'config_change', 'order_change',
    'calendar_sync', 'payment', 'park_fee'
  ));

-- ---------------------------------------------------------------------------
-- Seed: Port Gamble Heritage Park for Dirt Craft MTB.
-- ---------------------------------------------------------------------------

-- Looked up by name rather than by hard-coded id, because the ids differ
-- between local, dev and production. 'Dirt Craft MTB' matches exactly, so the
-- 'Dirt Craft MTB (Stripe test)' organization is deliberately left out.
do $$
declare
  v_org_id uuid;
  v_location_id uuid;
begin
  select id into v_org_id from organizations where name = 'Dirt Craft MTB';
  select id into v_location_id from locations where name = 'Port Gamble Heritage Park';

  if v_org_id is null or v_location_id is null then
    -- A warning, not an error: an environment without this data (a fresh
    -- test database) must still be able to run every migration.
    raise warning 'Park fee seed skipped: organization %, location %',
      coalesce(v_org_id::text, 'NOT FOUND'), coalesce(v_location_id::text, 'NOT FOUND');
    return;
  end if;

  update organizations
  set billing_name = coalesce(billing_name, 'DirtCraftMTB'),
      billing_address_lines = case
        when billing_address_lines = '{}' then array['2539 Aztec Dr. NW', 'Unit B', 'Olympia, WA 98502']
        else billing_address_lines
      end
  where id = v_org_id;

  insert into park_fee_settings (
    organization_id, location_id, rate_bps, invoice_prefix, payee,
    report_recipients, report_email_subject, report_email_body,
    invoice_recipient, invoice_email_subject, invoice_email_body,
    approver_email
  )
  values (
    v_org_id,
    v_location_id,
    1000,
    'PG',
    jsonb_build_object(
      'name', 'Kitsap County Parks',
      'lines', jsonb_build_array('Att Scott Snively', '614 Division Street MS-1', 'Port Orchard, WA 98366')
    ),
    -- Filled in from the dashboard: the county representatives, the
    -- QuickBooks inbound address and the approver are real addresses and
    -- don't belong in version control.
    '{}',
    'DirtCraftMTB Port Gamble Heritage Park Use Fee Report - {{MonthYear}}',
    'Hi all,' || chr(10) || chr(10) ||
    'Please review the attached DirtCraftMTB use fee report and let me know if you have any questions. ' ||
    'A check is being processed today for the required amount.' || chr(10) || chr(10) ||
    'Thanks,' || chr(10) || 'Jason',
    null,
    'Invoice - Port Gamble Fees - {{MonthYear}}',
    'Attached is the internal invoice for Port Gamble fees.',
    null
  )
  on conflict (organization_id, location_id) do nothing;
end $$;
