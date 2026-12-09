import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Button } from '../components/ui/button';
import { callAdmin, formatDateTime, inputClass } from '../lib/adminApi';
import {
  COPY_FIELDS,
  METHOD_LABELS,
  STATUS_CLASSES,
  STATUS_LABELS,
  formatLocalDate,
  formatRate,
  formatUsd,
  type CommissionCopy,
  type CommissionLine,
  type CommissionReport as Report,
} from '../lib/commissions';

interface ReportResponse {
  report: Report;
  lines: CommissionLine[];
  enrolment: { report_recipients: string[]; invoice_recipient: string | null; approver_email: string | null } | null;
  report_pdf_url: string | null;
  invoice_pdf_url: string | null;
}

// One period's commission report: the same figures and columns as the PDF,
// what can still be changed while it's a draft, and the approval that lets it
// be sent. A line the system couldn't work out is shown in full rather than
// dropped, and blocks approval until it's dealt with.
export default function CommissionReport() {
  const { reportId } = useParams();
  const [data, setData] = useState<ReportResponse>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [action, setAction] = useState<{ ok: boolean; text: string }>();
  const [stale, setStale] = useState(false);

  const load = useCallback(async () => {
    setError(undefined);
    try {
      setData(await callAdmin<ReportResponse>('manage-commissions', { action: 'get_report', report_id: reportId }));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [reportId]);

  useEffect(() => {
    load();
  }, [load]);

  if (error) {
    return (
      <div className="max-w-4xl mx-auto px-6 py-16">
        <p className="text-sm text-red-400 mb-3" role="alert">
          Couldn't load the report: {error}
        </p>
        <Link className="text-brand-gold hover:underline text-sm" to="/commissions">
          Back to Commissions
        </Link>
      </div>
    );
  }
  if (!data) return <p className="max-w-4xl mx-auto px-6 py-16 text-sm text-gray-400">Loading…</p>;

  const { report, lines, enrolment } = data;
  const isDraft = report.status === 'draft';
  const unresolved = lines.filter((line) => line.problem && !line.excluded);
  const bookingLines = lines.filter((line) => line.kind !== 'adjustment');
  const adjustments = lines.filter((line) => line.kind === 'adjustment');
  const undeliverable = [
    (enrolment?.report_recipients ?? []).length === 0 && 'nobody is set to receive the report',
    !enrolment?.invoice_recipient && 'the invoice has nowhere to go',
  ].filter(Boolean) as string[];

  async function regenerate() {
    setBusy(true);
    setAction(undefined);
    try {
      await callAdmin('generate-commission-report', {
        plan_id: report.plan_id,
        organization_id: report.organization_id,
        year: report.year,
        period_index: report.period_index,
      });
      setStale(false);
      setAction({ ok: true, text: 'Rebuilt from the current orders.' });
      await load();
    } catch (e) {
      setAction({ ok: false, text: (e as Error).message });
    }
    setBusy(false);
  }

  async function send() {
    setBusy(true);
    setAction(undefined);
    try {
      const result = await callAdmin<{ report_sent: boolean; invoice_sent: boolean; already?: boolean }>(
        'deliver-commission-report',
        { report_id: report.id },
      );
      setAction({ ok: true, text: result.already ? 'Already sent.' : 'Sent.' });
      await load();
    } catch (e) {
      setAction({ ok: false, text: (e as Error).message });
    }
    setBusy(false);
  }

  async function approve() {
    setBusy(true);
    setAction(undefined);
    try {
      await callAdmin('manage-commissions', { action: 'approve', report_id: report.id });
      setAction({ ok: true, text: 'Approved. It can now be sent.' });
      await load();
    } catch (e) {
      setAction({ ok: false, text: (e as Error).message });
    }
    setBusy(false);
  }

  return (
    <div className="max-w-4xl mx-auto px-6 py-16">
      <Link className="text-sm text-gray-400 hover:underline" to="/commissions">
        ← Commissions
      </Link>

      <div className="flex flex-wrap items-center gap-3 mt-2 mb-1">
        <h1 className="text-xl font-semibold">
          {report.commission_plans?.name} — {report.period_label}
        </h1>
        <span className={`rounded px-2 py-0.5 text-xs ${STATUS_CLASSES[report.status]}`}>
          {STATUS_LABELS[report.status]}
        </span>
      </div>
      <p className="text-sm text-gray-400 mb-6">
        Invoice {report.invoice_number} · dated {formatLocalDate(report.invoice_date)} ·{' '}
        {report.method === 'percentage'
          ? `${formatRate(report.rate_bps ?? 0)} of revenue`
          : METHOD_LABELS[report.method].toLowerCase()}
      </p>

      <div className="grid gap-3 sm:grid-cols-3 mb-6">
        <Summary
          label={report.commission_plans?.basis === 'sale_completed' ? 'Qualifying sales' : 'Qualifying bookings'}
          value={String(report.total_bookings)}
        />
        <Summary label="Revenue" value={formatUsd(report.total_revenue_cents)} />
        <Summary label="Commission owed" value={formatUsd(report.total_commission_cents)} />
      </div>

      {report.last_error && (
        <p className="text-sm text-red-400 mb-4 border border-red-400/30 rounded p-3" role="alert">
          Last attempt failed: {report.last_error}
        </p>
      )}

      {unresolved.length > 0 && (
        <div className="text-sm mb-4 rounded border-l-4 border-brand-gold bg-brand-gold/10 px-3 py-2">
          <strong>
            {unresolved.length} line{unresolved.length === 1 ? '' : 's'} could not be worked out.
          </strong>{' '}
          This report can't be approved until each one is fixed in its order and rebuilt, or left off with a reason.
        </div>
      )}

      {stale && (
        <p className="text-sm mb-4 rounded border-l-4 border-blue-400 bg-blue-400/10 px-3 py-2">
          The PDFs still show the old figures. Rebuild the draft before approving.
        </p>
      )}

      <div className="overflow-x-auto border border-white/15 rounded mb-6">
        <table className="w-full text-sm">
          <thead className="text-left text-gray-400 bg-white/5">
            <tr>
              <th className="py-2 px-3 font-medium">Date</th>
              <th className="py-2 px-3 font-medium">Order</th>
              <th className="py-2 px-3 font-medium">Description</th>
              <th className="py-2 px-3 font-medium text-right">Amount</th>
              <th className="py-2 px-3 font-medium text-right">Commission</th>
              {isDraft && <th className="py-2 px-3" />}
            </tr>
          </thead>
          <tbody>
            {lines.length === 0 && (
              <tr>
                <td className="py-4 px-3 text-gray-400" colSpan={isDraft ? 6 : 5}>
                  Nothing qualified in this period.
                </td>
              </tr>
            )}
            {bookingLines.map((line) => (
              <LineRow key={line.id} line={line} isDraft={isDraft} onChanged={() => { setStale(true); load(); }} />
            ))}
            {/* Period-level lines: a flat fee, a minimum top-up, a cap
                reduction. Shown so the column adds up to the total. */}
            {adjustments.map((line) => (
              <tr key={line.id} className="border-t border-white/10 text-brand-gold/90">
                <td className="py-2 px-3 whitespace-nowrap">{formatLocalDate(line.occurred_on)}</td>
                <td className="py-2 px-3">—</td>
                <td className="py-2 px-3 italic">{line.description}</td>
                <td className="py-2 px-3 text-right">—</td>
                <td className="py-2 px-3 text-right whitespace-nowrap">{formatUsd(line.commission_cents)}</td>
                {isDraft && <td />}
              </tr>
            ))}
          </tbody>
          {lines.length > 0 && (
            <tfoot>
              <tr className="border-t border-white/20 font-medium">
                <td className="py-2 px-3" colSpan={3}>
                  Total
                </td>
                <td className="py-2 px-3 text-right">{formatUsd(report.total_revenue_cents)}</td>
                <td className="py-2 px-3 text-right">{formatUsd(report.total_commission_cents)}</td>
                {isDraft && <td />}
              </tr>
            </tfoot>
          )}
        </table>
      </div>

      <Wording report={report} isDraft={isDraft} onChanged={() => { setStale(true); load(); }} />

      <section className="border border-white/15 rounded p-4 mb-6">
        <h2 className="font-display font-extrabold text-lg mb-3">Documents</h2>
        <div className="flex flex-wrap gap-4 text-sm">
          <PdfLink label="Commission report" url={data.report_pdf_url} />
          <PdfLink label="Invoice" url={data.invoice_pdf_url} />
        </div>
        <p className="text-xs text-gray-400 mt-3">Links expire after a few minutes. Reload the page for fresh ones.</p>
      </section>

      <section className="border border-white/15 rounded p-4">
        <h2 className="font-display font-extrabold text-lg mb-3">Delivery</h2>
        <dl className="text-sm grid gap-1 mb-4">
          <Row label="Report" value={sentLabel(report.report_sent_at, enrolment?.report_recipients)} />
          <Row
            label="Invoice"
            value={sentLabel(report.invoice_sent_at, enrolment?.invoice_recipient ? [enrolment.invoice_recipient] : [])}
          />
          {report.approved_at && <Row label="Approved" value={formatDateTime(report.approved_at) ?? ''} />}
        </dl>

        {undeliverable.length > 0 && (
          <p className="text-sm mb-3 rounded border-l-4 border-brand-gold bg-brand-gold/10 px-3 py-2">
            Before this can be sent, {undeliverable.join(' and ')}.{' '}
            <Link className="text-brand-gold underline" to="/commissions">
              Finish the setup
            </Link>
            .
          </p>
        )}

        {action && (
          <p className={`text-sm mb-3 ${action.ok ? '' : 'text-red-400'}`} role={action.ok ? 'status' : 'alert'}>
            {action.text}
          </p>
        )}

        <div className="flex flex-wrap items-center gap-3">
          {isDraft && (
            <>
              <Button onClick={regenerate} isDisabled={busy} variant="outline">
                {busy ? 'Working…' : 'Rebuild from orders'}
              </Button>
              <Button onClick={approve} isDisabled={busy || unresolved.length > 0}>
                Approve
              </Button>
            </>
          )}
          {report.status === 'approved' && (
            <Button onClick={send} isDisabled={busy || undeliverable.length > 0}>
              {busy ? 'Sending…' : 'Send now'}
            </Button>
          )}
          {report.status === 'failed' && (
            <>
              <Button onClick={send} isDisabled={busy || undeliverable.length > 0}>
                {busy ? 'Sending…' : 'Retry'}
              </Button>
              {/* Whichever half already landed is never sent again. */}
              <p className="text-sm text-gray-400">
                {report.report_sent_at
                  ? 'The report was sent; retrying sends only the invoice.'
                  : 'Nothing has been sent yet.'}
              </p>
            </>
          )}
          {report.status === 'sending' && <p className="text-sm text-gray-400">Sending…</p>}
          {report.status === 'sent' && <p className="text-sm text-gray-400">Everything has been sent.</p>}
        </div>
      </section>
    </div>
  );
}

function sentLabel(sentAt: string | null, recipients: string[] | undefined): string {
  if (sentAt) return `Sent ${formatDateTime(sentAt)}`;
  if (!recipients || recipients.length === 0) return 'Not sent — no recipient set';
  return `Not sent yet — ${recipients.join(', ')}`;
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-wrap gap-x-2">
      <dt className="text-gray-400">{label}:</dt>
      <dd>{value}</dd>
    </div>
  );
}

function Summary({ label, value }: { label: string; value: string }) {
  return (
    <div className="border border-white/15 rounded p-3">
      <p className="text-xs uppercase tracking-wide text-gray-400">{label}</p>
      <p className="text-xl font-display font-extrabold">{value}</p>
    </div>
  );
}

function PdfLink({ label, url }: { label: string; url: string | null }) {
  if (!url) return <span className="text-gray-400">{label}: not generated yet</span>;
  return (
    <a className="text-brand-gold hover:underline" href={url} target="_blank" rel="noreferrer">
      {label} (PDF)
    </a>
  );
}

function LineRow({ line, isDraft, onChanged }: { line: CommissionLine; isDraft: boolean; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function set(excluded: boolean, exclusionNote?: string) {
    setBusy(true);
    setError(undefined);
    try {
      await callAdmin('manage-commissions', {
        action: 'set_line',
        line_id: line.id,
        excluded,
        exclusion_note: exclusionNote ?? null,
      });
      setEditing(false);
      setNote('');
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  }

  return (
    <>
      <tr className={`border-t border-white/10 ${line.excluded ? 'text-gray-500' : ''}`}>
        <td className="py-2 px-3 whitespace-nowrap">{formatLocalDate(line.occurred_on)}</td>
        {/* Neither kind has an order behind it: commission received is money
            in from another organization, and an external event's fee came
            from its host. The column says what it is instead. */}
        <td className="py-2 px-3">
          {line.kind === 'income' ? 'received' : line.kind === 'external_event' ? 'event' : line.order_ref}
        </td>
        <td className="py-2 px-3">
          <span className={line.excluded ? 'line-through' : ''}>{line.description}</span>
        </td>
        <td className="py-2 px-3 text-right whitespace-nowrap">{line.problem ? '—' : formatUsd(line.amount_cents)}</td>
        <td className="py-2 px-3 text-right whitespace-nowrap">{line.problem ? '—' : formatUsd(line.commission_cents)}</td>
        {isDraft && (
          <td className="py-2 px-3 text-right whitespace-nowrap">
            {line.excluded ? (
              <button className="text-xs text-brand-gold hover:underline" disabled={busy} onClick={() => set(false)}>
                Put back
              </button>
            ) : (
              <button className="text-xs text-gray-400 hover:underline" disabled={busy} onClick={() => setEditing(true)}>
                Leave off
              </button>
            )}
          </td>
        )}
      </tr>

      {(line.problem || line.excluded || editing || error) && (
        <tr className={line.excluded ? 'text-gray-500' : ''}>
          <td className="pb-2 px-3 text-xs" colSpan={isDraft ? 6 : 5}>
            {line.problem && !line.excluded && <span className="text-brand-gold">{line.problem}</span>}
            {line.excluded && <span>Left off: {line.exclusion_note}</span>}
            {error && (
              <span className="text-red-400 block" role="alert">
                {error}
              </span>
            )}
            {editing && (
              <div className="flex flex-wrap items-center gap-2 mt-1">
                <input
                  className={`${inputClass} max-w-md`}
                  autoFocus
                  placeholder="Why is this booking being left off?"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
                <Button onClick={() => set(true, note)} isDisabled={busy || !note.trim()}>
                  Leave off
                </Button>
                <button className="text-xs text-gray-400 hover:underline" onClick={() => setEditing(false)}>
                  Cancel
                </button>
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

// The words this one report goes out with. It starts from the plan's wording
// (or the organization's, where it has its own) and can be changed here for
// this period alone. Once edited, rebuilding the draft to pick up a corrected
// order leaves the wording alone.
function Wording({ report, isDraft, onChanged }: { report: Report; isDraft: boolean; onChanged: () => void }) {
  const current = (): CommissionCopy => ({
    report_title: report.report_title ?? '',
    invoice_description: report.invoice_description ?? '',
    report_email_subject: report.report_email_subject ?? '',
    report_email_body: report.report_email_body ?? '',
    invoice_email_subject: report.invoice_email_subject ?? '',
    invoice_email_body: report.invoice_email_body ?? '',
  });

  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<CommissionCopy>(current);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string }>();

  useEffect(() => setForm(current()), [report]);

  const changed = COPY_FIELDS.some(({ key }) => form[key] !== (report[key] ?? ''));

  async function run(action: 'save_copy' | 'reset_copy') {
    setBusy(true);
    setStatus(undefined);
    try {
      await callAdmin('manage-commissions', { action, report_id: report.id, ...(action === 'save_copy' ? form : {}) });
      setStatus({
        ok: true,
        text:
          action === 'reset_copy'
            ? "Put back to the plan's wording."
            : 'Saved for this report. Rebuild the draft so the PDFs match.',
      });
      onChanged();
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    }
    setBusy(false);
  }

  return (
    <section className="border border-white/15 rounded p-4 mb-6">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-1">
        <h2 className="font-display font-extrabold text-lg">What this report says</h2>
        <button className="text-sm text-brand-gold hover:underline" onClick={() => setOpen(!open)}>
          {open ? 'Hide' : 'Show'}
        </button>
      </div>
      <p className="text-sm text-gray-400">
        {report.copy_customized
          ? 'Worded for this report only. Rebuilding the draft keeps this wording.'
          : "Using the plan's wording. Rebuilding the draft keeps it up to date."}
      </p>

      {open && (
        <div className="mt-4 grid gap-4">
          {COPY_FIELDS.map(({ key, label, hint, long }) => (
            <label key={key} className="grid gap-1 text-sm">
              <span className="font-medium">{label}</span>
              {hint && <span className="text-xs text-gray-400">{hint}</span>}
              {long ? (
                <textarea
                  className={`${inputClass} min-h-[6rem]`}
                  disabled={!isDraft}
                  value={form[key]}
                  onChange={(e) => setForm({ ...form, [key]: e.target.value })}
                />
              ) : (
                <input
                  className={inputClass}
                  disabled={!isDraft}
                  value={form[key]}
                  onChange={(e) => setForm({ ...form, [key]: e.target.value })}
                />
              )}
            </label>
          ))}

          {!isDraft && <p className="text-xs text-gray-400">This report has been approved, so its wording is fixed.</p>}

          {status && (
            <p className={`text-sm ${status.ok ? '' : 'text-red-400'}`} role={status.ok ? 'status' : 'alert'}>
              {status.text}
            </p>
          )}

          {isDraft && (
            <div className="flex flex-wrap items-center gap-3">
              <Button onClick={() => run('save_copy')} isDisabled={busy || !changed}>
                {busy ? 'Saving…' : 'Save wording'}
              </Button>
              {report.copy_customized && (
                <button
                  className="text-sm text-gray-400 hover:underline disabled:opacity-50"
                  disabled={busy}
                  onClick={() => run('reset_copy')}
                >
                  Use the plan's wording instead
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
