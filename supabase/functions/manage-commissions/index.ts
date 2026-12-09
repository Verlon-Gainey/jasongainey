// manage-commissions
//
// The Commissions screen: the plans, who is on them, the reports each period
// produces, and the decisions an admin makes on a draft. Generating a report
// is a separate function because the schedule calls that one too; everything
// here is only ever a person on the screen.
//
// Who may do what:
//   a TEMPLATE (organization_id null) is a site admin's to write. It is
//     inert — never active, never billed against — and exists so an
//     organization can start from it instead of from nothing.
//   a PLAN (organization_id set) is that organization's own, and its admins
//     own all of it: rate, criteria, recipients, wording. Copying a template
//     produces one. Later edits to the template never reach into the copy,
//     because a copy is somebody's agreed commercial terms.
//
// POST actions:
//   list           — { organization_id? } the organizations the caller
//                    manages, the plans available to the chosen one with its
//                    plans it owns, the templates it can start from, and
//                    its reports newest first.
//   save_plan      — { plan } create or update. Refused for a global plan
//                    unless the caller is a site admin.
//   delete_plan    — { plan_id } only while it has produced no reports.
//   use_template   — { template_id, organization_id } copy a template into a
//                    plan this organization owns.
//   get_report     — { report_id } one report, its lines, and short-lived
//                    signed links to both PDFs.
//   set_line       — { line_id, excluded, exclusion_note } leave a booking
//                    off a draft, or put it back. Totals are recomputed here
//                    so the screen and the database can't disagree.
//   save_copy      — { report_id, ...wording } the words this one report goes
//                    out with; marks it customized so a rebuild keeps it.
//   reset_copy     — { report_id } back to the plan's own wording.
//   approve        — { report_id } draft -> approved. Refused by the database
//                    if any line still could not be worked out.

import { createClient, SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { canManageOrganization, getStaffAccess, type StaffAccess } from '../_shared/staffAccess.ts';
import { ConfigChange, getActorProfile, recordAuditEvent } from '../_shared/audit.ts';
import { formatUsd } from '../_shared/commissions/math.ts';
import { resolveCopy, type CopyTemplates } from '../_shared/commissions/copy.ts';
import { organizationTimezone } from '../_shared/siteSettings.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const BUCKET = 'commissions';
const SIGNED_URL_SECONDS = 300;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const COPY_FIELDS = [
  'report_title',
  'invoice_description',
  'report_email_subject',
  'report_email_body',
  'invoice_email_subject',
  'invoice_email_body',
] as const;

const REPORT_COLUMNS = `id, plan_id, organization_id, period_start, period_end, period_label, year, period_index,
  invoice_number, invoice_date, total_bookings, total_revenue_cents, total_commission_cents,
  method, rate_bps, amount_cents, status, report_pdf_path, invoice_pdf_path,
  approved_at, report_sent_at, invoice_sent_at, last_error, created_at,
  report_title, invoice_description, report_email_subject, report_email_body,
  invoice_email_subject, invoice_email_body, copy_customized,
  commission_plans(name, payee, invoice_prefix, period, basis)`;

const trimmedOrNull = (value: unknown): string | null => {
  const text = String(value ?? '').trim();
  return text === '' ? null : text;
};
const toLines = (value: unknown): string[] =>
  (Array.isArray(value) ? value : []).map((v) => String(v ?? '').trim()).filter(Boolean);

// Email addresses the way people actually paste them. Outlook and Gmail hand
// over a whole row of recipients as "Name <addr>, Name <addr>" on one line,
// so commas and semicolons separate addresses as surely as newlines do — but
// only outside quotes and angle brackets, since a display name may hold one.
//
// Outlook also writes "Last, First <addr>" without the quotes RFC 5322 asks
// for, so a fragment with no @ is rejoined to a bracketed address after it.
// It is only rejoined when that next fragment is bracketed: "typo.example,
// real@b.com" then stays two entries and the typo is refused, rather than
// being swallowed as somebody's name.
interface ParsedAddress {
  address: string; // what the mail server routes on, and all we ever compare
  full: string; // what we store and send: `Name <address>`, or just the address
}

const splitEntries = (text: string): string[] => {
  const fragments: string[] = [];
  let current = '';
  let quoted = false;
  let angled = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === '<') angled = true;
    else if (!quoted && ch === '>') angled = false;
    else if (!quoted && !angled && (ch === ',' || ch === ';' || ch === '\n')) {
      fragments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  fragments.push(current);

  const joined: string[] = [];
  for (const fragment of fragments) {
    const previous = joined[joined.length - 1];
    if (previous !== undefined && previous.trim() && !previous.includes('@') && fragment.includes('<')) {
      joined[joined.length - 1] = `${previous},${fragment}`;
    } else {
      joined.push(fragment);
    }
  }
  return joined;
};

// A name is quoted back only when it would otherwise re-parse as two entries,
// so the stored form survives a round trip through this same parser.
const formatAddress = (name: string, address: string): string => {
  if (!name) return address;
  const clean = name.replace(/"/g, '').trim();
  if (!clean) return address;
  return `${/[,;<>]/.test(clean) ? `"${clean}"` : clean} <${address}>`;
};

const parseAddresses = (value: unknown): ParsedAddress[] => {
  const entries = Array.isArray(value) ? value : [value];
  const seen = new Set<string>();
  const parsed: ParsedAddress[] = [];
  for (const entry of entries) {
    for (const fragment of splitEntries(String(entry ?? ''))) {
      const bracketed = fragment.match(/<([^<>]*)>/);
      const address = (bracketed ? bracketed[1] : fragment).trim();
      if (!address || seen.has(address.toLowerCase())) continue;
      seen.add(address.toLowerCase());
      const name = bracketed ? fragment.slice(0, fragment.indexOf('<')).trim() : '';
      parsed.push({ address, full: formatAddress(name, address) });
    }
  }
  return parsed;
};

const toIds = (value: unknown): string[] => (Array.isArray(value) ? value : []).map(String).filter(Boolean);
const toIntOrNull = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) ? n : null;
};

async function signedUrl(path: string | null): Promise<string | null> {
  if (!path) return null;
  const { data } = await supabase.storage.from(BUCKET).createSignedUrl(path, SIGNED_URL_SECONDS);
  return data?.signedUrl ?? null;
}

/** A site admin manages every organization, so has no organization of their own. */
const isSiteAdmin = (staff: StaffAccess) => staff.role === 'admin' && !staff.organizationId;

/** Totals always come from the lines actually being billed. */
async function recomputeTotals(client: SupabaseClient, reportId: string) {
  const { data: lines } = await client
    .from('commission_report_lines')
    .select('kind, amount_cents, commission_cents, excluded')
    .eq('report_id', reportId);

  const live = (lines ?? []).filter((line: any) => !line.excluded);
  const totals = {
    total_bookings: live.filter((line: any) => line.kind === 'booking').length,
    total_revenue_cents: live.reduce((sum: number, line: any) => sum + line.amount_cents, 0),
    total_commission_cents: live.reduce((sum: number, line: any) => sum + line.commission_cents, 0),
  };
  await client.from('commission_reports').update(totals).eq('id', reportId);
  return totals;
}

async function audit(
  staff: StaffAccess,
  event: { summary: string; details: Record<string, unknown>; type?: 'commission' | 'config_change' },
) {
  const actor = await getActorProfile(supabase, staff.userId);
  await recordAuditEvent(supabase, {
    event_type: event.type ?? 'commission',
    summary: event.summary,
    actor_user_id: staff.userId,
    actor_role: staff.role === 'admin' || staff.role === 'provider' ? staff.role : null,
    actor_name: actor.name,
    actor_email: actor.email,
    details: event.details,
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();
  if (req.method !== 'POST') return jsonError('Method not allowed', 405);

  const staff = await getStaffAccess(req, supabase);
  if (!staff || staff.role === 'service' || !staff.isOrgAdmin) return jsonError('Org admin access required', 403);

  const body = await req.json().catch(() => ({}));

  let organizationsQuery = supabase.from('organizations').select('id, name').order('name');
  if (staff.organizationId) organizationsQuery = organizationsQuery.eq('id', staff.organizationId);
  const { data: organizations, error: organizationsError } = await organizationsQuery;
  if (organizationsError) return jsonError(organizationsError.message, 500);

  // ---------- list ----------
  if (!body.action || body.action === 'list') {
    const organizationId = body.organization_id ?? organizations?.[0]?.id;
    if (!organizationId) {
      return jsonSuccess({ organizations: [], plans: [], templates: [], reports: [], can_edit_global: isSiteAdmin(staff) });
    }
    if (!canManageOrganization(staff, organizationId)) return jsonError('Not allowed', 403);

    // This organization's own plans, and the templates it can start from.
    const { data: plans, error: plansError } = await supabase
      .from('commission_plans')
      .select('*')
      .eq('organization_id', organizationId)
      .order('name');
    if (plansError) return jsonError(plansError.message, 500);

    const { data: templates, error: templatesError } = await supabase
      .from('commission_plans')
      .select('*')
      .is('organization_id', null)
      .order('name');
    if (templatesError) return jsonError(templatesError.message, 500);

    const { data: organization } = await supabase
      .from('organizations')
      .select('id, name, billing_name, billing_address_lines, logo_path')
      .eq('id', organizationId)
      .maybeSingle();

    const { data: reports, error: reportsError } = await supabase
      .from('commission_reports')
      .select(REPORT_COLUMNS)
      .eq('organization_id', organizationId)
      .order('period_start', { ascending: false });
    if (reportsError) return jsonError(reportsError.message, 500);

    // Everything the criteria pickers need, in one round trip.
    const [locations, services, categories, coaches, packages] = await Promise.all([
      supabase.from('locations').select('id, name').order('name'),
      supabase.from('services').select('id, name').order('name'),
      supabase.from('lesson_categories').select('id, name').order('sort_order'),
      supabase.from('providers').select('id, name').eq('organization_id', organizationId).order('name'),
      supabase.from('packages').select('id, name').eq('organization_id', organizationId).order('name'),
    ]);

    return jsonSuccess({
      organizations,
      organization,
      can_edit_global: isSiteAdmin(staff),
      plans: plans ?? [],
      templates: templates ?? [],
      reports: reports ?? [],
      choices: {
        locations: locations.data ?? [],
        services: services.data ?? [],
        lesson_categories: categories.data ?? [],
        coaches: coaches.data ?? [],
        packages: packages.data ?? [],
      },
    });
  }

  // ---------- save_plan ----------
  if (body.action === 'save_plan') {
    const plan = body.plan ?? {};
    const owner = trimmedOrNull(plan.organization_id);

    // A global plan is every organization's business, so only a site admin
    // may write one. A private plan is its own organization's.
    if (!owner && !isSiteAdmin(staff)) {
      return jsonError('Only a site admin can create or change a commission template.', 403);
    }
    if (owner && !canManageOrganization(staff, owner)) return jsonError('Not allowed', 403);

    if (!trimmedOrNull(plan.name)) return jsonError('The plan needs a name.', 400);
    if (!trimmedOrNull(plan.invoice_prefix)) {
      return jsonError('An invoice prefix is required — it is part of every invoice number.', 400);
    }
    if (!['service_provided', 'sale_completed'].includes(plan.basis)) return jsonError('Choose when commission is earned.', 400);
    if (!['monthly', 'quarterly', 'annually'].includes(plan.period)) return jsonError('Choose how often it runs.', 400);
    if (!['percentage', 'per_booking', 'per_period'].includes(plan.method)) return jsonError('Choose how it is worked out.', 400);

    const rateBps = toIntOrNull(plan.rate_bps);
    const amountCents = toIntOrNull(plan.amount_cents);
    const tiers = Array.isArray(plan.tiers) && plan.tiers.length > 0 ? plan.tiers : null;
    if (plan.method === 'percentage' && rateBps === null && !tiers) {
      return jsonError('A percentage plan needs a rate, or bands to pick one from.', 400);
    }
    if (plan.method !== 'percentage' && amountCents === null) {
      return jsonError('A flat plan needs an amount.', 400);
    }

    const payee = { name: trimmedOrNull(plan.payee?.name) ?? '', lines: toLines(plan.payee?.lines) };
    if (!payee.name) return jsonError('Say who is owed — it goes on the invoice.', 400);

    const reportRecipients = parseAddresses(plan.report_recipients);
    const invoiceRecipients = parseAddresses(plan.invoice_recipient);
    const approverEmails = parseAddresses(plan.approver_email);
    const customerEmails = parseAddresses(plan.customer_emails);

    // These two hold one address each, so a pasted list is a mistake worth
    // naming rather than quietly keeping the first name on it.
    for (const [addresses, label] of [
      [invoiceRecipients, 'invoice address'],
      [approverEmails, 'approver address'],
    ] as const) {
      if (addresses.length > 1) return jsonError(`The ${label} takes a single address, not ${addresses.length}.`, 400);
    }
    // Only the address is checked; the display name around it is free text.
    for (const [addresses, label] of [
      [reportRecipients, 'report recipients'],
      [invoiceRecipients, 'invoice address'],
      [approverEmails, 'approver address'],
      [customerEmails, 'qualifying customer list'],
    ] as const) {
      const bad = addresses.find((entry) => !EMAIL_PATTERN.test(entry.address));
      if (bad) return jsonError(`"${bad.full}" in the ${label} is not a valid email address.`, 400);
    }

    const row = {
      organization_id: owner,
      name: trimmedOrNull(plan.name),
      description: trimmedOrNull(plan.description),
      active: owner ? plan.active !== false : false,
      basis: plan.basis,
      period: plan.period,
      // Blank: the plan works in its organization's timezone (a global plan, the site's).
      timezone: trimmedOrNull(plan.timezone) ?? (await organizationTimezone(supabase, owner)),
      payee,
      invoice_prefix: trimmedOrNull(plan.invoice_prefix),
      method: plan.method,
      rate_bps: plan.method === 'percentage' ? rateBps : null,
      tiers,
      amount_cents: plan.method === 'percentage' ? null : amountCents,
      minimum_cents: toIntOrNull(plan.minimum_cents),
      cap_cents: toIntOrNull(plan.cap_cents),
      location_ids: toIds(plan.location_ids),
      service_ids: toIds(plan.service_ids),
      lesson_category_ids: toIds(plan.lesson_category_ids),
      provider_ids: toIds(plan.provider_ids),
      package_ids: toIds(plan.package_ids),
      // Bare and lowercased: the candidate queries match on
      // lower(customers.email), which no display name could ever equal.
      customer_emails: customerEmails.map((entry) => entry.address.toLowerCase()),
      min_riders: toIntOrNull(plan.min_riders),
      max_riders: toIntOrNull(plan.max_riders),
      min_price_cents: toIntOrNull(plan.min_price_cents),
      max_price_cents: toIntOrNull(plan.max_price_cents),
      line_description_source: plan.line_description_source === 'service' ? 'service' : 'category',
      report_title_template: trimmedOrNull(plan.report_title_template) ?? '{{Organization}} Commission Report – {{MonthYear}}',
      invoice_description_template: trimmedOrNull(plan.invoice_description_template) ?? 'Commission - {{MonthYear}}',
      report_email_subject: trimmedOrNull(plan.report_email_subject) ?? 'Commission Report - {{MonthYear}}',
      report_email_body: trimmedOrNull(plan.report_email_body) ?? 'Please find the attached commission report.',
      invoice_email_subject: trimmedOrNull(plan.invoice_email_subject) ?? 'Invoice {{InvoiceNumber}} - {{MonthYear}}',
      invoice_email_body: trimmedOrNull(plan.invoice_email_body) ?? 'Attached is the invoice for this period.',
      run_day: (() => {
        const day = toIntOrNull(plan.run_day) ?? 4;
        return day >= 1 && day <= 28 ? day : 4;
      })(),
      payee_organization_id: trimmedOrNull(plan.payee_organization_id),
      include_commission_income: Boolean(plan.include_commission_income),
      report_recipients: reportRecipients.map((entry) => entry.full),
      invoice_recipient: invoiceRecipients[0]?.full ?? null,
      approver_email: approverEmails[0]?.full ?? null,
      updated_at: new Date().toISOString(),
    };

    const existingId = trimmedOrNull(plan.id);
    if (existingId) {
      const { data: before } = await supabase.from('commission_plans').select('*').eq('id', existingId).maybeSingle();
      if (!before) return jsonError('Plan not found', 404);
      if (!before.organization_id && !isSiteAdmin(staff)) {
        return jsonError('Only a site admin can change a commission template.', 403);
      }
      if (before.organization_id && !canManageOrganization(staff, before.organization_id)) {
        return jsonError('Not allowed', 403);
      }
      const { error } = await supabase.from('commission_plans').update(row).eq('id', existingId);
      if (error) return jsonError(error.message, 400);

      const changes: ConfigChange[] = [];
      for (const key of Object.keys(row)) {
        if (key === 'updated_at') continue;
        if (JSON.stringify((before as any)[key] ?? null) !== JSON.stringify((row as any)[key] ?? null)) {
          changes.push({ field: key, from: (before as any)[key] ?? null, to: (row as any)[key] ?? null });
        }
      }
      if (changes.length > 0) {
        await audit(staff, {
          type: 'config_change',
          summary: `Commission plan "${row.name}" updated`,
          details: { area: 'commissions', plan_id: existingId, changes },
        });
      }
      return jsonSuccess({ plan_id: existingId, saved: true, changes: changes.length });
    }

    const { data: created, error } = await supabase.from('commission_plans').insert(row).select('id').single();
    if (error) return jsonError(error.message, 400);

    await audit(staff, {
      type: 'config_change',
      summary: `Commission ${owner ? 'plan' : 'template'} "${row.name}" created`,
      details: { area: 'commissions', plan_id: created.id, template: !owner },
    });
    return jsonSuccess({ plan_id: created.id, saved: true, created: true });
  }

  // ---------- delete_plan ----------
  if (body.action === 'delete_plan') {
    const { data: plan } = await supabase
      .from('commission_plans')
      .select('id, name, organization_id')
      .eq('id', body.plan_id ?? '')
      .maybeSingle();
    if (!plan) return jsonError('Plan not found', 404);
    if (!plan.organization_id && !isSiteAdmin(staff)) {
      return jsonError('Only a site admin can remove a commission template.', 403);
    }
    if (plan.organization_id && !canManageOrganization(staff, plan.organization_id)) return jsonError('Not allowed', 403);

    const { count } = await supabase
      .from('commission_reports')
      .select('id', { count: 'exact', head: true })
      .eq('plan_id', plan.id);
    if ((count ?? 0) > 0) {
      return jsonError(
        `"${plan.name}" has ${count} report(s) and can't be deleted — switch it off instead, which keeps the history.`,
        409,
      );
    }

    const { error } = await supabase.from('commission_plans').delete().eq('id', plan.id);
    if (error) return jsonError(error.message, 500);
    await audit(staff, {
      type: 'config_change',
      summary: `Commission plan "${plan.name}" deleted`,
      details: { area: 'commissions', plan_id: plan.id },
    });
    return jsonSuccess({ deleted: true });
  }

  // ---------- use_template ----------
  if (body.action === 'use_template') {
    const { template_id, organization_id } = body;
    if (!canManageOrganization(staff, organization_id)) return jsonError('Not allowed', 403);

    const { data: template } = await supabase
      .from('commission_plans')
      .select('*')
      .eq('id', template_id ?? '')
      .is('organization_id', null)
      .maybeSingle();
    if (!template) return jsonError('Template not found', 404);

    // A copy, not a link. The organization owns every field from here, and
    // later edits to the template deliberately do not reach into it.
    const { id: _id, created_at: _created, updated_at: _updated, ...rest } = template as Record<string, unknown>;
    const { data: created, error } = await supabase
      .from('commission_plans')
      .insert({
        ...rest,
        organization_id,
        template_id: template.id,
        // Switched off until somebody has checked the rate and said where it goes.
        active: false,
        report_recipients: [],
        invoice_recipient: null,
        approver_email: null,
      })
      .select('id')
      .single();
    if (error) return jsonError(error.message, 400);

    await audit(staff, {
      type: 'config_change',
      summary: `Commission "${template.name}" started from a template`,
      details: { area: 'commissions', plan_id: created.id, template_id: template.id, organization_id },
    });
    return jsonSuccess({ plan_id: created.id, created: true });
  }

  // ---------- get_report ----------
  if (body.action === 'get_report') {
    const { data: report, error } = await supabase
      .from('commission_reports')
      .select(REPORT_COLUMNS)
      .eq('id', body.report_id ?? '')
      .maybeSingle();
    if (error) return jsonError(error.message, 500);
    if (!report || !canManageOrganization(staff, report.organization_id)) return jsonError('Report not found', 404);

    const { data: lines } = await supabase
      .from('commission_report_lines')
      .select('*')
      .eq('report_id', report.id)
      .order('kind')
      .order('occurred_on')
      .order('order_ref');

    const { data: plan } = await supabase
      .from('commission_plans')
      .select('report_recipients, invoice_recipient, approver_email')
      .eq('id', report.plan_id)
      .maybeSingle();

    return jsonSuccess({
      report,
      lines: lines ?? [],
      enrolment: plan,
      report_pdf_url: await signedUrl(report.report_pdf_path),
      invoice_pdf_url: await signedUrl(report.invoice_pdf_path),
    });
  }

  // ---------- set_line ----------
  if (body.action === 'set_line') {
    const { data: line } = await supabase
      .from('commission_report_lines')
      .select('id, report_id, kind, order_ref, occurred_on, commission_r:commission_reports!commission_report_lines_report_id_fkey(organization_id, status)')
      .eq('id', body.line_id ?? '')
      .maybeSingle();
    const report = (line as any)?.commission_r;
    if (!line || !report || !canManageOrganization(staff, report.organization_id)) {
      return jsonError('Line not found', 404);
    }
    if (report.status !== 'draft') {
      return jsonError('Only a draft can be changed. This report has already been approved.', 409);
    }
    // An adjustment is produced by the plan rather than by anything that
    // happened, so it isn't a thing that can be left off on its own.
    if (line.kind === 'adjustment') {
      return jsonError("That line is worked out from the plan, so it can't be left off on its own.", 400);
    }

    const excluded = Boolean(body.excluded);
    const note = trimmedOrNull(body.exclusion_note);
    if (excluded && !note) return jsonError('Say why this booking is being left off the report.', 400);

    const { error } = await supabase
      .from('commission_report_lines')
      .update({ excluded, exclusion_note: excluded ? note : null })
      .eq('id', line.id);
    if (error) return jsonError(error.message, 500);

    const totals = await recomputeTotals(supabase, line.report_id);
    await audit(staff, {
      summary: excluded
        ? `Booking on ${line.occurred_on} (order ${line.order_ref}) left off a commission report — ${note}`
        : `Booking on ${line.occurred_on} (order ${line.order_ref}) put back on a commission report`,
      details: { report_id: line.report_id, line_id: line.id, excluded, exclusion_note: note, ...totals },
    });
    return jsonSuccess({ updated: true, ...totals, pdfs_stale: true });
  }

  // ---------- save_copy / reset_copy ----------
  if (body.action === 'save_copy' || body.action === 'reset_copy') {
    const { data: report } = await supabase
      .from('commission_reports')
      .select('id, plan_id, organization_id, status, invoice_number, period_label, commission_plans(name, location_ids)')
      .eq('id', body.report_id ?? '')
      .maybeSingle();
    if (!report || !canManageOrganization(staff, report.organization_id)) return jsonError('Report not found', 404);
    if (report.status !== 'draft') {
      return jsonError('Only a draft can be re-worded. This report has already been approved.', 409);
    }

    let next: Record<string, unknown>;

    if (body.action === 'reset_copy') {
      const { data: plan } = await supabase.from('commission_plans').select('*').eq('id', report.plan_id).maybeSingle();
      if (!plan) return jsonError('Plan not found', 404);

      const { data: organization } = await supabase
        .from('organizations')
        .select('name, billing_name')
        .eq('id', report.organization_id)
        .maybeSingle();

      const locationIds = (plan.location_ids ?? []) as string[];
      let locationName = plan.name as string;
      if (locationIds.length === 1) {
        const { data: location } = await supabase.from('locations').select('name').eq('id', locationIds[0]).maybeSingle();
        locationName = location?.name ?? (plan.name as string);
      }

      next = {
        ...resolveCopy(plan as unknown as CopyTemplates, {
          location: locationName,
          monthYear: report.period_label,
          organization: organization?.billing_name ?? organization?.name ?? '',
          invoiceNumber: report.invoice_number,
        }),
        copy_customized: false,
      };
    } else {
      const edited: Record<string, string> = {};
      for (const field of COPY_FIELDS) {
        const value = String(body[field] ?? '').trim();
        if (!value) return jsonError(`${field.replaceAll('_', ' ')} can't be empty.`, 400);
        edited[field] = value;
      }
      next = { ...edited, copy_customized: true };
    }

    const { error } = await supabase.from('commission_reports').update(next).eq('id', report.id);
    if (error) return jsonError(error.message, 500);

    await audit(staff, {
      summary:
        body.action === 'reset_copy'
          ? `${report.invoice_number} wording reset to the plan's`
          : `${report.invoice_number} wording edited for this report only`,
      details: { report_id: report.id, ...next },
    });
    return jsonSuccess({ saved: true, pdfs_stale: true, copy: next });
  }

  // ---------- approve ----------
  if (body.action === 'approve') {
    const { data: report } = await supabase
      .from('commission_reports')
      .select('id, organization_id, status, invoice_number, total_commission_cents, total_bookings')
      .eq('id', body.report_id ?? '')
      .maybeSingle();
    if (!report || !canManageOrganization(staff, report.organization_id)) return jsonError('Report not found', 404);
    if (report.status === 'approved') return jsonSuccess({ approved: true, already: true });
    if (report.status !== 'draft') {
      return jsonError(`A report that is already ${report.status} can't be approved again.`, 409);
    }

    const { data: approved, error } = await supabase
      .from('commission_reports')
      .update({ status: 'approved', approved_by: staff.userId, approved_at: new Date().toISOString(), last_error: null })
      .eq('id', report.id)
      .eq('status', 'draft')
      .select('id')
      .maybeSingle();
    // The trigger refuses approval while a line has no figure; its message is
    // written for the person reading it.
    if (error) return jsonError(error.message, 409);
    if (!approved) return jsonError('This report was just changed by someone else. Reload and try again.', 409);

    await audit(staff, {
      summary: `${report.invoice_number} approved — ${report.total_bookings} booking(s), ${formatUsd(
        report.total_commission_cents,
      )} owed`,
      details: { report_id: report.id, invoice_number: report.invoice_number },
    });
    return jsonSuccess({ approved: true });
  }

  return jsonError('Unknown action', 400);
});
