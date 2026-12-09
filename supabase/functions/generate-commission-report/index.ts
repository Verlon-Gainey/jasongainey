// generate-commission-report
//
// Builds (or rebuilds) the draft commission report for one plan, one
// organization and one period, renders both PDFs, and asks the approver to
// look at it.
//
// POST { plan_id, organization_id, year, period_index }
//   period_index is the month (1-12), the quarter (1-4), or 1 for a year.
//
// Who may call it: staff who can manage that organization, or the scheduled
// job, which sends the shared COMMISSION_CRON_SECRET header instead of a
// login.
//
// Re-running is safe and is the normal way to pick up a corrected order:
//   no report yet          -> a draft is created
//   a draft already exists -> its lines, totals and PDFs are rebuilt
//   anything further along -> returned untouched, because whoever is owed
//                             may already hold that copy
//
// A rebuild deliberately keeps three things: the invoice date, set once so
// reprints are identical; any lines an admin excluded, matched back by
// booking; and the wording, if it has been edited for this report.
//
// The arithmetic lives in _shared/commissions — splitCents and feeCents for
// the per-booking share, calculate() for the method, tiers, minimum and cap.
// One implementation, shared with the PDF renderer, so what is stored and
// what is printed cannot disagree.

import { createClient, SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getStaffAccess, canManageOrganization } from '../_shared/staffAccess.ts';
import { getActorProfile, recordAuditEvent } from '../_shared/audit.ts';
import { escapeHtml, sendEmail } from '../_shared/email.ts';
import { getSiteUrl } from '../_shared/siteUrl.ts';
import { formatDate, formatUsd, invoiceNumber, splitCents, summarize } from '../_shared/commissions/math.ts';
import { calculate, withinPriceRange, type PlanCalculation, type PricedBooking } from '../_shared/commissions/calculate.ts';
import { renderInvoicePdf, renderReportPdf } from '../_shared/commissions/pdf.ts';
import { resolveCopy, type CopyTemplates } from '../_shared/commissions/copy.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const BUCKET = 'commissions';

interface Candidate {
  // external_event — the fee a host paid for a coach to work their event.
  // It is neither a booking nor an order: nobody bought anything here.
  kind: 'booking' | 'order' | 'external_event';
  booking_id: string | null;
  order_id: string | null;
  event_id: string | null;
  occurred_on: string;
  order_ref: string;
  description: string;
  service_name: string | null;
  category: string;
  rider_count: number;
  source_total_cents: number | null;
  booking_count: number | null;
  booking_index: number | null;
  is_package: boolean;
  problem: string | null;
}

interface IncomeCandidate {
  source_report_id: string;
  occurred_on: string;
  order_ref: string;
  description: string;
  amount_cents: number;
  problem: string | null;
}

interface StoredLine {
  kind: 'booking' | 'order' | 'income' | 'adjustment' | 'external_event';
  booking_id: string | null;
  order_id: string | null;
  event_id: string | null;
  source_report_id: string | null;
  occurred_on: string;
  order_ref: string;
  description: string;
  amount_cents: number;
  commission_cents: number;
  excluded: boolean;
  exclusion_note: string | null;
  problem: string | null;
}

/** Today where the plan is, so a run just after midnight UTC isn't dated a day ahead. */
function todayAt(timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(
    new Date(),
  );
}

/** The last day of a half-open period, for dating its adjustment lines. */
function lastDayOf(periodEnd: string): string {
  const date = new Date(`${periodEnd}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

/**
 * The organization's own logo (organizations.logo_path, a JPEG in the
 * commissions bucket), or none. A missing or unreadable file must never fail
 * a run — a report without a letterhead is a great deal better than no report.
 */
async function logoFor(logoPath: string | null): Promise<Uint8Array | undefined> {
  if (!logoPath) return undefined;
  try {
    const { data, error } = await supabase.storage.from(BUCKET).download(logoPath);
    if (error || !data) throw new Error(error?.message ?? 'not found');
    return new Uint8Array(await data.arrayBuffer());
  } catch (e) {
    console.error(`commission logo ${logoPath} unreadable, leaving it off:`, (e as Error).message);
    return undefined;
  }
}

async function uploadPdf(path: string, bytes: Uint8Array): Promise<string> {
  const { error } = await supabase.storage.from(BUCKET).upload(path, bytes, {
    contentType: 'application/pdf',
    upsert: true,
  });
  if (error) throw new Error(`Couldn't save ${path}: ${error.message}`);
  return path;
}

async function emailApprover(
  client: SupabaseClient,
  options: {
    to: string;
    planName: string;
    period: string;
    reportId: string;
    bookings: number;
    revenueCents: number;
    commissionCents: number;
    problems: number;
  },
) {
  const link = `${getSiteUrl()}/commissions/${options.reportId}`;
  const rows = [
    ['Qualifying bookings', String(options.bookings)],
    ['Revenue', formatUsd(options.revenueCents)],
    ['Commission owed', formatUsd(options.commissionCents)],
  ];
  const warning =
    options.problems > 0
      ? `<p style="margin:16px 0;padding:12px;border-left:4px solid #b45309;background:#fffbeb">
           <strong>${options.problems} line${options.problems === 1 ? '' : 's'} could not be worked out.</strong>
           The report can't be approved until ${options.problems === 1 ? 'it is' : 'they are'} sorted out.
         </p>`
      : '';

  const html = `
    <p>The ${escapeHtml(options.planName)} commission report for ${escapeHtml(options.period)} is ready for review.</p>
    ${warning}
    <table cellpadding="6" style="border-collapse:collapse;margin:12px 0">
      ${rows
        .map(([label, value]) => `<tr><td style="color:#555">${escapeHtml(label)}</td><td><strong>${escapeHtml(value)}</strong></td></tr>`)
        .join('')}
    </table>
    <p><a href="${link}">Review and approve the report</a></p>
    <p style="color:#555;font-size:13px">Nothing is sent until you approve it.</p>
  `;

  const text = [
    `The ${options.planName} commission report for ${options.period} is ready for review.`,
    options.problems > 0 ? `WARNING: ${options.problems} line(s) could not be worked out.` : '',
    `Qualifying bookings: ${options.bookings}`,
    `Revenue: ${formatUsd(options.revenueCents)}`,
    `Commission owed: ${formatUsd(options.commissionCents)}`,
    '',
    `Review and approve: ${link}`,
  ]
    .filter(Boolean)
    .join('\n');

  return await sendEmail(client, {
    to: options.to,
    subject: `Approval Needed – ${options.planName} (${options.period})`,
    html,
    text,
    emailType: 'commission_approval',
    label: 'Commission Approval',
    extraDetails: { report_id: options.reportId, period: options.period, unpriced_lines: options.problems },
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();
  if (req.method !== 'POST') return jsonError('Method not allowed', 405);

  const body = await req.json().catch(() => ({}));
  const { plan_id, organization_id, year, period_index } = body;

  const cronSecret = Deno.env.get('COMMISSION_CRON_SECRET');
  const fromCron = Boolean(cronSecret) && req.headers.get('x-commission-secret') === cronSecret;

  if (!fromCron) {
    const staff = await getStaffAccess(req, supabase);
    if (!canManageOrganization(staff, organization_id)) return jsonError('Not allowed', 403);
  }

  if (!plan_id || !organization_id) return jsonError('plan_id and organization_id are required', 400);
  if (!Number.isInteger(year) || !Number.isInteger(period_index)) {
    return jsonError('year and period_index are required', 400);
  }

  // ---------- plan and organization ----------
  const { data: plan, error: planError } = await supabase
    .from('commission_plans')
    .select('*')
    .eq('id', plan_id)
    .maybeSingle();
  if (planError) return jsonError(planError.message, 500);
  if (!plan) return jsonError('Commission plan not found.', 404);
  // A template is inert: it exists to be copied, never to be billed against.
  if (!plan.organization_id) {
    return jsonError('That commission is a template. Copy it to this organization before reporting on it.', 409);
  }
  if (plan.organization_id !== organization_id) {
    return jsonError('That commission belongs to another organization.', 403);
  }
  if (!plan.active) return jsonError('This commission is switched off.', 409);

  const { data: organization } = await supabase
    .from('organizations')
    .select('name, billing_name, billing_address_lines, logo_path')
    .eq('id', organization_id)
    .maybeSingle();
  if (!organization) return jsonError('Organization not found', 404);
  const brandName = (organization.billing_name as string | null) ?? (organization.name as string);

  // ---------- the period ----------
  const { data: periods, error: periodError } = await supabase.rpc('commission_period', {
    p_period: plan.period,
    p_year: year,
    p_index: period_index,
  });
  if (periodError) return jsonError(periodError.message, 400);
  const period = (periods ?? [])[0];
  if (!period) return jsonError('That period could not be worked out.', 400);

  // {{Location}} is only meaningful when a plan is about one place. With
  // several, or none, the plan's own name is what reads correctly.
  const locationIds = (plan.location_ids ?? []) as string[];
  let locationName = plan.name as string;
  if (locationIds.length === 1) {
    const { data: location } = await supabase.from('locations').select('name').eq('id', locationIds[0]).maybeSingle();
    locationName = location?.name ?? (plan.name as string);
  }

  // ---------- an existing report decides what happens next ----------
  const { data: existing } = await supabase
    .from('commission_reports')
    .select('id, status, invoice_date, copy_customized, report_title, invoice_description')
    .eq('plan_id', plan_id)
    .eq('organization_id', organization_id)
    .eq('period_start', period.period_start)
    .maybeSingle();

  if (existing && existing.status !== 'draft') {
    return jsonSuccess({ report_id: existing.id, status: existing.status, regenerated: false });
  }

  // ---------- qualifying bookings ----------
  const { data: candidates, error: candidatesError } = await supabase.rpc('commission_report_candidates', {
    p_plan_id: plan_id,
    p_organization_id: organization_id,
    p_period_start: period.period_start,
    p_period_end: period.period_end,
  });
  if (candidatesError) return jsonError(candidatesError.message, 500);

  // Each booking's share of its order, then the plan's price range — which
  // can only be applied now, because the share is what it tests.
  type Priced = PricedBooking & {
    kind: StoredLine['kind'];
    booking_id: string | null;
    order_id: string | null;
    event_id: string | null;
    source_report_id: string | null;
    problem: string | null;
  };
  const priced: Priced[] = [];
  let belowPrice = 0;
  for (const candidate of (candidates ?? []) as Candidate[]) {
    const base = {
      kind: candidate.kind,
      booking_id: candidate.booking_id,
      order_id: candidate.order_id,
      event_id: candidate.event_id,
      source_report_id: null,
      lessonDate: candidate.occurred_on,
      orderRef: candidate.order_ref,
      category: candidate.description,
    };
    if (candidate.problem) {
      priced.push({ ...base, unitPriceCents: 0, problem: candidate.problem });
      continue;
    }
    const total = candidate.source_total_cents ?? 0;
    const count = candidate.booking_count ?? 0;
    const index = candidate.booking_index ?? 0;
    if (!Number.isInteger(total) || !Number.isInteger(count) || count < 1 || index < 0 || index >= count) {
      priced.push({
        ...base,
        unitPriceCents: 0,
        problem: `This booking's share of its order could not be worked out (${total} split ${count} ways, position ${index}).`,
      });
      continue;
    }
    const amount = splitCents(total, count)[index];
    // Not a failure — it simply doesn't qualify, so it isn't a line.
    if (!withinPriceRange(amount, plan.min_price_cents, plan.max_price_cents)) {
      belowPrice += 1;
      continue;
    }
    priced.push({ ...base, unitPriceCents: amount, problem: null });
  }

  // ---------- commission other organizations owe us ----------
  // For a plan counting all of an organization's revenue, money taken from
  // another organization is revenue like any other. A source report still in
  // draft comes back flagged, so it blocks approval rather than being
  // guessed at or quietly left out.
  const { data: income, error: incomeError } = await supabase.rpc('commission_income_candidates', {
    p_plan_id: plan_id,
    p_organization_id: organization_id,
    p_period_start: period.period_start,
    p_period_end: period.period_end,
  });
  if (incomeError) return jsonError(incomeError.message, 500);

  for (const line of (income ?? []) as IncomeCandidate[]) {
    priced.push({
      kind: 'income',
      booking_id: null,
      order_id: null,
      event_id: null,
      source_report_id: line.source_report_id,
      lessonDate: line.occurred_on,
      orderRef: line.order_ref,
      category: line.description,
      // A flagged line is worth nothing until its source is approved.
      unitPriceCents: line.problem ? 0 : line.amount_cents,
      problem: line.problem,
    });
  }

  // ---------- exclusions an admin already made ----------
  const keptExclusions = new Map<string, string | null>();
  if (existing) {
    const { data: previous } = await supabase
      .from('commission_report_lines')
      .select('booking_id, order_id, source_report_id, exclusion_note')
      .eq('report_id', existing.id)
      .eq('excluded', true);
    for (const line of previous ?? []) {
      const key = line.booking_id ?? line.order_id ?? line.source_report_id;
      if (key) keptExclusions.set(key, line.exclusion_note);
    }
  }

  // What identifies a line across a rebuild: its booking, its order, or the
  // report its income came from.
  const keyOf = (line: { booking_id: string | null; order_id: string | null; source_report_id: string | null }) =>
    line.booking_id ?? line.order_id ?? line.source_report_id ?? '';
  const billable = priced.filter((line) => !keptExclusions.has(keyOf(line)) && !line.problem);
  const result = calculate(billable, plan as unknown as PlanCalculation, lastDayOf(period.period_end as string));

  // Every candidate is stored, including the ones left off and the ones that
  // couldn't be worked out — a line that vanishes is how the legacy script
  // underpaid without anyone noticing.
  const owed = new Map(result.lines.map((line) => [`${line.lessonDate}|${line.orderRef}|${line.unitPriceCents}`, line.feeCents]));
  const storedLines: StoredLine[] = priced.map((line) => {
    const excluded = keptExclusions.has(keyOf(line));
    return {
      kind: line.kind,
      booking_id: line.booking_id,
      order_id: line.order_id,
      event_id: line.event_id,
      source_report_id: line.source_report_id,
      occurred_on: line.lessonDate,
      order_ref: line.orderRef,
      description: line.category,
      amount_cents: line.unitPriceCents,
      commission_cents:
        excluded || line.problem ? 0 : owed.get(`${line.lessonDate}|${line.orderRef}|${line.unitPriceCents}`) ?? 0,
      excluded,
      exclusion_note: excluded ? keptExclusions.get(keyOf(line)) ?? null : null,
      problem: line.problem,
    };
  });
  for (const line of result.adjustments) {
    storedLines.push({
      kind: 'adjustment',
      booking_id: null,
      order_id: null,
      event_id: null,
      source_report_id: null,
      occurred_on: line.lessonDate,
      order_ref: '',
      description: line.category,
      amount_cents: 0,
      commission_cents: line.feeCents,
      excluded: false,
      exclusion_note: null,
      problem: null,
    });
  }

  const unresolved = storedLines.filter((line) => line.problem && !line.excluded).length;
  const summary = summarize(result.lines);

  const invoiceNo = invoiceNumber(plan.invoice_prefix as string, year, period.invoice_suffix as string);
  const invoiceDate = (existing?.invoice_date as string | undefined) ?? todayAt(plan.timezone as string);

  // ---------- wording ----------
  const resolved = resolveCopy(plan as unknown as CopyTemplates, {
    location: locationName,
    monthYear: period.period_label as string,
    organization: brandName,
    invoiceNumber: invoiceNo,
  });
  const copy = existing?.copy_customized
    ? {
        report_title: (existing.report_title as string | null) ?? resolved.report_title,
        invoice_description: (existing.invoice_description as string | null) ?? resolved.invoice_description,
      }
    : resolved;

  // ---------- the report row ----------
  const reportRow = {
    plan_id,
    organization_id,
    period_start: period.period_start,
    period_end: period.period_end,
    period_label: period.period_label,
    year,
    period_index,
    invoice_number: invoiceNo,
    invoice_date: invoiceDate,
    total_bookings: summary.totalLessons,
    total_revenue_cents: result.totalRevenueCents,
    total_commission_cents: result.totalCommissionCents,
    method: plan.method,
    rate_bps: result.effectiveRateBps,
    amount_cents: plan.amount_cents,
    status: 'draft',
    last_error: null,
    ...(existing?.copy_customized ? {} : resolved),
  };

  const { data: report, error: reportError } = existing
    ? await supabase.from('commission_reports').update(reportRow).eq('id', existing.id).select('id').single()
    : await supabase.from('commission_reports').insert(reportRow).select('id').single();
  if (reportError) return jsonError(reportError.message, 500);
  const reportId = report.id as string;

  await supabase.from('commission_report_lines').delete().eq('report_id', reportId);
  if (storedLines.length > 0) {
    const { error: linesError } = await supabase
      .from('commission_report_lines')
      .insert(storedLines.map((line) => ({ report_id: reportId, ...line })));
    if (linesError) return jsonError(linesError.message, 500);
  }

  // ---------- the PDFs ----------
  let reportPath: string;
  let invoicePath: string;
  try {
    const folder = `${organization_id}/${plan_id}/${period.period_start}`;
    // What the documents print: the booking lines that are being billed,
    // plus the period adjustments, so the table adds up to its own total.
    const printed = [...result.lines, ...result.adjustments];
    const reportPdf = await renderReportPdf({
      brandName,
      title: copy.report_title,
      summary: { ...summary, totalFeesCents: result.totalCommissionCents },
      lines: printed,
      logoJpg: await logoFor(organization.logo_path as string | null),
    });
    const invoicePdf = await renderInvoicePdf({
      from: plan.payee as { name: string; lines: string[] },
      billTo: { name: brandName, lines: (organization.billing_address_lines as string[]) ?? [] },
      invoiceNumber: invoiceNo,
      invoiceDate,
      period: period.period_label as string,
      description: copy.invoice_description,
      amountCents: result.totalCommissionCents,
    });
    reportPath = await uploadPdf(`${folder}/report.pdf`, reportPdf);
    invoicePath = await uploadPdf(`${folder}/invoice.pdf`, invoicePdf);
  } catch (e) {
    const message = (e as Error).message;
    await supabase.from('commission_reports').update({ last_error: message }).eq('id', reportId);
    return jsonError(`The report was built but its PDFs could not be made: ${message}`, 500);
  }

  await supabase
    .from('commission_reports')
    .update({ report_pdf_path: reportPath, invoice_pdf_path: invoicePath })
    .eq('id', reportId);

  // ---------- tell the approver ----------
  let approvalEmail: 'sent' | 'failed' | 'skipped' = 'skipped';
  if (plan.approver_email) {
    approvalEmail = await emailApprover(supabase, {
      to: plan.approver_email,
      planName: plan.name,
      period: period.period_label as string,
      reportId,
      bookings: summary.totalLessons,
      revenueCents: result.totalRevenueCents,
      commissionCents: result.totalCommissionCents,
      problems: unresolved,
    });
  }

  const staff = fromCron ? null : await getStaffAccess(req, supabase);
  const actor = await getActorProfile(supabase, staff?.userId ?? null);
  await recordAuditEvent(supabase, {
    event_type: 'commission',
    summary: `${invoiceNo} draft ${existing ? 'rebuilt' : 'generated'} — ${summary.totalLessons} booking(s), ${formatUsd(
      result.totalCommissionCents,
    )} owed`,
    actor_user_id: staff?.userId ?? null,
    actor_role: staff?.role === 'admin' || staff?.role === 'provider' ? staff.role : null,
    actor_name: actor.name,
    actor_email: actor.email,
    details: {
      report_id: reportId,
      invoice_number: invoiceNo,
      plan: plan.name,
      period: period.period_label,
      triggered_by: fromCron ? 'schedule' : 'staff',
      method: plan.method,
      effective_rate_bps: result.effectiveRateBps,
      total_bookings: summary.totalLessons,
      total_revenue_cents: result.totalRevenueCents,
      total_commission_cents: result.totalCommissionCents,
      unpriced_lines: unresolved,
      excluded_lines: keptExclusions.size,
      below_price_range: belowPrice,
      approval_email: approvalEmail,
    },
  });

  return jsonSuccess({
    report_id: reportId,
    status: 'draft',
    regenerated: Boolean(existing),
    invoice_number: invoiceNo,
    invoice_date: invoiceDate,
    period: period.period_label,
    total_bookings: summary.totalLessons,
    total_revenue_cents: result.totalRevenueCents,
    total_commission_cents: result.totalCommissionCents,
    effective_rate_bps: result.effectiveRateBps,
    unpriced_lines: unresolved,
    below_price_range: belowPrice,
    approval_email: approvalEmail,
    lines: storedLines.map((line) => ({
      kind: line.kind,
      occurred_on: formatDate(line.occurred_on),
      order_ref: line.order_ref,
      description: line.description,
      amount_cents: line.amount_cents,
      commission_cents: line.commission_cents,
      excluded: line.excluded,
      problem: line.problem,
    })),
  });
});
