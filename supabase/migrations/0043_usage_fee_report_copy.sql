-- The wording each report goes out with.
--
-- Until now the report's title and the invoice's description were built in
-- code from the location's name, and the two emails came from templates on
-- the location's setup. That is the right default, but it is only a default:
-- one month may need a note the others don't, and a location's usual wording
-- shouldn't have to be edited and put back to say it.
--
-- So there are two levels:
--
--   * The location's setup holds a TEMPLATE, written generically with
--     placeholders — '{{Location}} Use Fee Report – {{MonthYear}}'. Nothing
--     about it names one particular venue, so a second location set up later
--     reads correctly without anything being rewritten.
--
--   * Each report holds the RESOLVED wording, filled in from that template
--     when its draft is first built, and editable from then on. That is what
--     actually goes out, and because it is stored on the report, a report
--     already sent can never be re-worded by a later change to the template.
--
-- A draft that nobody has edited keeps following its template, so fixing a
-- typo in the setup fixes every untouched draft. Once a report's wording has
-- been edited, rebuilding it leaves that wording alone — the edit was a
-- decision, and rebuilding is for picking up corrected orders, not for
-- discarding decisions.

-- ---------------------------------------------------------------------------
-- Templates, on the location's setup
-- ---------------------------------------------------------------------------

alter table location_usage_fee_settings
  add column report_title_template text not null
    default '{{Location}} Use Fee Report – {{MonthYear}}',
  add column invoice_description_template text not null
    default '{{Location}} use fees - {{MonthYear}}';

comment on column location_usage_fee_settings.report_title_template is
  'Heading printed across the top of the report PDF. Placeholders: '
  '{{Location}}, {{MonthYear}}, {{Organization}}, {{InvoiceNumber}}.';
comment on column location_usage_fee_settings.invoice_description_template is
  'The single line item on the invoice PDF. Same placeholders.';

-- ---------------------------------------------------------------------------
-- The wording this report actually uses
-- ---------------------------------------------------------------------------

alter table location_usage_fee_reports
  add column report_title text,
  add column invoice_description text,
  add column report_email_subject text,
  add column report_email_body text,
  add column invoice_email_subject text,
  add column invoice_email_body text,
  -- Set the moment someone edits any of the above. It is what stops a
  -- rebuild from quietly reverting their wording to the template.
  add column copy_customized boolean not null default false;

comment on column location_usage_fee_reports.report_title is
  'The heading this report prints, resolved from the location''s template when '
  'the draft was built and editable afterwards. Null on reports created '
  'before wording was stored, which fall back to the template.';
comment on column location_usage_fee_reports.copy_customized is
  'True once an admin has edited this report''s wording. A rebuild then leaves '
  'the wording alone instead of re-resolving it from the template.';

-- ---------------------------------------------------------------------------
-- Backfill
-- ---------------------------------------------------------------------------

-- Drafts that already exist get the wording they would have been given, so
-- every report has its own copy from here on and nothing has to special-case
-- a null. Reports already approved or sent are left exactly as they are.
update location_usage_fee_reports r
set report_title = replace(
      replace(s.report_title_template, '{{Location}}', l.name),
      '{{MonthYear}}', to_char(make_date(r.year, r.month, 1), 'FMMonth YYYY')),
    invoice_description = replace(
      replace(s.invoice_description_template, '{{Location}}', l.name),
      '{{MonthYear}}', to_char(make_date(r.year, r.month, 1), 'FMMonth YYYY')),
    report_email_subject = replace(s.report_email_subject, '{{MonthYear}}',
      to_char(make_date(r.year, r.month, 1), 'FMMonth YYYY')),
    report_email_body = replace(s.report_email_body, '{{MonthYear}}',
      to_char(make_date(r.year, r.month, 1), 'FMMonth YYYY')),
    invoice_email_subject = replace(s.invoice_email_subject, '{{MonthYear}}',
      to_char(make_date(r.year, r.month, 1), 'FMMonth YYYY')),
    invoice_email_body = replace(s.invoice_email_body, '{{MonthYear}}',
      to_char(make_date(r.year, r.month, 1), 'FMMonth YYYY'))
from location_usage_fee_settings s, locations l
where s.organization_id = r.organization_id
  and s.location_id = r.location_id
  and l.id = r.location_id
  and r.report_title is null;
