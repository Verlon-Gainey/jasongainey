// deliver-commission-report
//
// Sends an approved commission report: the report and its PDF to whoever is
// owed, and the invoice and its PDF to the organization's own books.
//
// POST { report_id }
//
// Who may call it: staff who can manage that organization, or the scheduled
// job with the shared COMMISSION_CRON_SECRET header.
//
// The whole point of this function is that it cannot send anything twice.
// Three things arrange that:
//
//   1. The report is CLAIMED atomically — approved -> sending, conditional on
//      it still being approved. A second call finds nothing to claim and
//      stops. No locks, no coordination, nothing to leak if a worker dies.
//
//   2. The two sends are tracked SEPARATELY. If the report reaches whoever is
//      owed and the invoice then fails, a retry sends only the invoice. The
//      legacy script re-sent the county's copy every time the QuickBooks half
//      failed, which is how the same report went out three times.
//
//   3. A failure leaves the report in `failed` with the reason, alongside
//      whichever half did go. Retrying picks up exactly where it stopped.
//
// A report already `sent` is returned unchanged rather than treated as an
// error: whoever asked wanted it delivered, and it is.

import { createClient, SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { canManageOrganization, getStaffAccess } from '../_shared/staffAccess.ts';
import { getActorProfile, recordAuditEvent } from '../_shared/audit.ts';
import { escapeHtml, sendEmail, toBase64 } from '../_shared/email.ts';
import { formatUsd } from '../_shared/commissions/math.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const BUCKET = 'commissions';

async function download(path: string | null, what: string): Promise<Uint8Array> {
  if (!path) throw new Error(`The ${what} PDF has not been generated. Rebuild the report first.`);
  const { data, error } = await supabase.storage.from(BUCKET).download(path);
  if (error || !data) throw new Error(`The ${what} PDF could not be read: ${error?.message ?? 'not found'}`);
  return new Uint8Array(await data.arrayBuffer());
}

/** Plain text as simple HTML, with the author's line breaks kept. */
function asHtml(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
}

const fileName = (invoiceNumber: string, what: string) =>
  `${invoiceNumber.replace(/[^A-Za-z0-9-]/g, '')}-${what}.pdf`;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();
  if (req.method !== 'POST') return jsonError('Method not allowed', 405);

  const body = await req.json().catch(() => ({}));
  const reportId = body.report_id;
  if (!reportId) return jsonError('report_id is required', 400);

  const cronSecret = Deno.env.get('COMMISSION_CRON_SECRET');
  const fromCron = Boolean(cronSecret) && req.headers.get('x-commission-secret') === cronSecret;

  // Authorization comes before anything is looked up, and a report that
  // isn't yours is answered exactly like one that doesn't exist — otherwise
  // the two replies would tell an anonymous caller which ids are real.
  const staff = fromCron ? null : await getStaffAccess(req, supabase);
  if (!fromCron && (!staff || staff.role === 'service' || !staff.isOrgAdmin)) {
    return jsonError('Org admin access required', 403);
  }

  const { data: report, error: reportError } = await supabase
    .from('commission_reports')
    .select(
      `id, plan_id, organization_id, status, invoice_number, period_label,
       total_bookings, total_revenue_cents, total_commission_cents,
       report_pdf_path, invoice_pdf_path, report_sent_at, invoice_sent_at,
       report_email_subject, report_email_body, invoice_email_subject, invoice_email_body`,
    )
    .eq('id', reportId)
    .maybeSingle();
  if (reportError) return jsonError(reportError.message, 500);
  if (!report || (!fromCron && !canManageOrganization(staff, report.organization_id))) {
    return jsonError('Report not found', 404);
  }

  // Already done. Asking again is not an error.
  if (report.status === 'sent') {
    return jsonSuccess({ sent: true, already: true, report_sent: true, invoice_sent: true });
  }
  if (report.status === 'draft') {
    return jsonError('This report has not been approved yet.', 409);
  }

  const { data: plan } = await supabase
    .from('commission_plans')
    .select('name, report_recipients, invoice_recipient')
    .eq('id', report.plan_id)
    .maybeSingle();
  if (!plan) return jsonError('Commission plan not found', 404);

  const recipients = (plan.report_recipients ?? []) as string[];
  const invoiceTo = plan.invoice_recipient as string | null;
  // Checked before anything is claimed, so a misconfigured plan doesn't leave
  // a report stuck in `sending`.
  if (!report.report_sent_at && recipients.length === 0) {
    return jsonError('Nobody is set to receive this report. Add recipients to the commission first.', 409);
  }
  if (!report.invoice_sent_at && !invoiceTo) {
    return jsonError('The invoice has nowhere to go. Set an invoice address on the commission first.', 409);
  }

  // ---------- claim it ----------
  // Conditional on the status we read: two callers race here and exactly one
  // wins. `failed` is claimable too, which is what makes a retry work.
  const claimable = report.status === 'approved' || report.status === 'failed';
  if (!claimable) {
    return jsonError('This report is already being sent. Give it a moment and reload.', 409);
  }
  const { data: claimed } = await supabase
    .from('commission_reports')
    .update({ status: 'sending', last_error: null })
    .eq('id', report.id)
    .eq('status', report.status)
    .select('id')
    .maybeSingle();
  if (!claimed) {
    return jsonError('This report was just picked up by someone else. Reload to see where it got to.', 409);
  }

  const summaryRows = [
    ['Period', report.period_label],
    ['Qualifying items', String(report.total_bookings)],
    ['Revenue', formatUsd(report.total_revenue_cents)],
    ['Commission', formatUsd(report.total_commission_cents)],
  ];
  const summaryTable = `
    <table cellpadding="6" style="border-collapse:collapse;margin:12px 0">
      ${summaryRows
        .map(([label, value]) => `<tr><td style="color:#555">${escapeHtml(label)}</td><td><strong>${escapeHtml(value)}</strong></td></tr>`)
        .join('')}
    </table>`;

  let reportSent = Boolean(report.report_sent_at);
  let invoiceSent = Boolean(report.invoice_sent_at);
  let failure: string | null = null;

  // ---------- the report, to whoever is owed ----------
  if (!reportSent) {
    try {
      const pdf = await download(report.report_pdf_path, 'report');
      const outcome = await sendEmail(supabase, {
        to: recipients,
        subject: report.report_email_subject ?? `Commission Report - ${report.period_label}`,
        html: `${asHtml(report.report_email_body ?? '')}${summaryTable}`,
        text: report.report_email_body ?? '',
        emailType: 'commission_report',
        label: 'Commission Report',
        attachments: [{ filename: fileName(report.invoice_number, 'report'), content: toBase64(pdf), contentType: 'application/pdf' }],
        extraDetails: { report_id: report.id, invoice_number: report.invoice_number },
      });
      if (outcome === 'failed') throw new Error('The email provider would not accept the report.');
      // Recorded the moment it lands, so a later failure can never cause it
      // to be sent a second time.
      await supabase.from('commission_reports').update({ report_sent_at: new Date().toISOString() }).eq('id', report.id);
      reportSent = true;
    } catch (e) {
      failure = (e as Error).message;
    }
  }

  // ---------- the invoice, to the organization's books ----------
  if (!failure && !invoiceSent) {
    try {
      const pdf = await download(report.invoice_pdf_path, 'invoice');
      const outcome = await sendEmail(supabase, {
        to: invoiceTo!,
        subject: report.invoice_email_subject ?? `Invoice ${report.invoice_number}`,
        html: asHtml(report.invoice_email_body ?? ''),
        text: report.invoice_email_body ?? '',
        emailType: 'commission_invoice',
        label: 'Commission Invoice',
        attachments: [{ filename: fileName(report.invoice_number, 'invoice'), content: toBase64(pdf), contentType: 'application/pdf' }],
        extraDetails: { report_id: report.id, invoice_number: report.invoice_number },
      });
      if (outcome === 'failed') throw new Error('The email provider would not accept the invoice.');
      await supabase.from('commission_reports').update({ invoice_sent_at: new Date().toISOString() }).eq('id', report.id);
      invoiceSent = true;
    } catch (e) {
      failure = (e as Error).message;
    }
  }

  const done = reportSent && invoiceSent;
  await supabase
    .from('commission_reports')
    .update({ status: done ? 'sent' : 'failed', last_error: done ? null : failure })
    .eq('id', report.id);

  const actor = await getActorProfile(supabase, staff?.userId ?? null);
  await recordAuditEvent(supabase, {
    event_type: 'commission',
    summary: done
      ? `${report.invoice_number} sent — ${formatUsd(report.total_commission_cents)} to ${plan.name}`
      : `${report.invoice_number} delivery failed — ${failure}`,
    actor_user_id: staff?.userId ?? null,
    actor_role: staff?.role === 'admin' || staff?.role === 'provider' ? staff.role : null,
    actor_name: actor.name,
    actor_email: actor.email,
    details: {
      report_id: report.id,
      invoice_number: report.invoice_number,
      triggered_by: fromCron ? 'schedule' : 'staff',
      report_sent: reportSent,
      invoice_sent: invoiceSent,
      recipients,
      invoice_recipient: invoiceTo,
      error: failure,
    },
  });

  if (!done) {
    return jsonError(
      `${failure} ${reportSent ? 'The report was sent; retrying will send only the invoice.' : 'Nothing was sent.'}`,
      502,
    );
  }
  return jsonSuccess({ sent: true, report_sent: reportSent, invoice_sent: invoiceSent });
});
