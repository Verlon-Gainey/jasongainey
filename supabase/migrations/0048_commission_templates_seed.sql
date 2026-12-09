-- Two more commission templates.
--
-- Both are site-admin definitions: inert, never active, never billed against.
-- An organization copies one and owns the copy, so the rate, the criteria and
-- the recipients are all theirs to set from that point.
--
--   Platform commission — an organization pays Dirt Craft MTB a share of
--     what it sells through the site.
--   Webmaster commission — an organization pays the webmaster a share of the
--     same.
--
-- Both are on sale_completed rather than service_provided, because they are
-- owed on money received rather than on lessons delivered: the period a
-- booking counts in is the day its order was paid (migration 0044). An
-- unpaid check order has no payment date and so is not counted at all, which
-- is what "booked and paid" should mean.
--
-- Neither restricts anything — no location, service, coach or customer — so
-- every qualifying booking counts. That is deliberate: these are commissions
-- on the business, not on one venue.
--
-- Recipients and the approver are deliberately left empty. They are the
-- copying organization's to fill in, and real addresses do not belong in a
-- migration that also runs against production.

insert into commission_plans (
  organization_id, name, description, active, basis, period, timezone,
  payee, invoice_prefix, method, rate_bps,
  line_description_source,
  report_title_template, invoice_description_template,
  report_email_subject, report_email_body,
  invoice_email_subject, invoice_email_body
)
select
  null,
  'Platform commission (10%)',
  'A share of everything an organization sells through the site, paid to Dirt Craft MTB. '
    || 'Intended for organizations other than Dirt Craft MTB itself — a copy made by Dirt Craft MTB '
    || 'would have it paying itself.',
  false,
  'sale_completed',
  'monthly',
  'America/Los_Angeles',
  jsonb_build_object(
    'name', 'DirtCraftMTB',
    'lines', jsonb_build_array('2539 Aztec Dr. NW', 'Unit B', 'Olympia, WA 98502')
  ),
  'DCM',
  'percentage',
  1000,
  'service',
  '{{Organization}} Platform Commission – {{MonthYear}}',
  'Platform commission - {{MonthYear}}',
  'Platform Commission - {{MonthYear}}',
  'Please find the attached platform commission report for {{MonthYear}}.',
  'Invoice {{InvoiceNumber}} - Platform Commission - {{MonthYear}}',
  'Attached is the platform commission invoice for {{MonthYear}}.'
where not exists (select 1 from commission_plans where organization_id is null and name = 'Platform commission (10%)');

insert into commission_plans (
  organization_id, name, description, active, basis, period, timezone,
  payee, invoice_prefix, method, rate_bps,
  line_description_source,
  report_title_template, invoice_description_template,
  report_email_subject, report_email_body,
  invoice_email_subject, invoice_email_body
)
select
  null,
  'Webmaster commission (5%)',
  'A share of everything an organization sells through the site, paid to the webmaster. '
    || 'The payee address is left blank — fill it in on the copy before the first invoice goes out.',
  false,
  'sale_completed',
  'monthly',
  'America/Los_Angeles',
  jsonb_build_object('name', 'Verlon Gainey', 'lines', jsonb_build_array()),
  'WEB',
  'percentage',
  500,
  'service',
  '{{Organization}} Webmaster Commission – {{MonthYear}}',
  'Webmaster commission - {{MonthYear}}',
  'Webmaster Commission - {{MonthYear}}',
  'Please find the attached webmaster commission report for {{MonthYear}}.',
  'Invoice {{InvoiceNumber}} - Webmaster Commission - {{MonthYear}}',
  'Attached is the webmaster commission invoice for {{MonthYear}}.'
where not exists (select 1 from commission_plans where organization_id is null and name = 'Webmaster commission (5%)');
