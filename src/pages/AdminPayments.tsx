import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { supabase } from '../lib/supabaseClient';
import { Button } from '../components/ui/button';
import PaymentAttemptDetails, { formatMoney, PaymentAttempt } from '../components/PaymentAttemptDetails';
import { getFunctionErrorMessage } from '../lib/functionError';

interface PaymentRow extends PaymentAttempt {
  organization_id: string | null;
  // 'lesson' is any service bought or booked (the name predates services).
  purpose: 'lesson' | 'event' | 'package';
  customer_email: string | null;
  order_id: string | null;
  organizations: { name: string } | null;
  orders: { order_number: number; status: string; customers: { name: string } | null } | null;
  // Money that may be held with no order: not reversed 45 minutes on, or a
  // reversal that failed — unless an admin has resolved it by hand.
  needs_attention: boolean;
}

type StatusFilter = 'all' | 'attention' | 'approved' | 'declined' | 'held' | 'error' | 'pending' | 'reversed' | 'resolved';

const STATUS_FILTERS: [StatusFilter, string][] = [
  ['all', 'All attempts'],
  ['attention', 'Needs attention'],
  ['approved', 'Approved'],
  ['declined', 'Declined'],
  ['held', 'Held for review'],
  ['error', 'Errors'],
  ['pending', 'Pending'],
  ['reversed', 'Voided or refunded'],
  ['resolved', 'Resolved by hand'],
];
const PERIODS: [number, string][] = [
  [30, 'Last 30 days'],
  [90, 'Last 90 days'],
  [365, 'Last year'],
  [0, 'All time'],
];

async function errorOf(data: unknown, invokeError: unknown) {
  return (data as { error?: string } | null)?.error ?? getFunctionErrorMessage(invokeError, 'Unknown error');
}

// Payments: every card payment attempt the server recorded — approved,
// declined, held for review, errors, and reversals — with the processor's
// codes and messages. Coaches see their own organization's; admins see every
// organization's and can retry a reversal that failed. Card numbers and
// processor credentials are never stored or shown.
export default function AdminPayments() {
  const [params, setParams] = useSearchParams();
  const requested = params.get('status');
  const initialStatus = STATUS_FILTERS.some(([value]) => value === requested) ? (requested as StatusFilter) : 'all';
  const [status, setStatus] = useState<StatusFilter>(initialStatus);
  const [days, setDays] = useState(30);
  const [organizationId, setOrganizationId] = useState('');
  const [search, setSearch] = useState('');
  const [rows, setRows] = useState<PaymentRow[]>([]);
  const [role, setRole] = useState<'admin' | 'provider'>();
  const [organizations, setOrganizations] = useState<{ id: string; name: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [reversing, setReversing] = useState<string>();
  // The attempt whose "resolve without reversing" note is being written.
  const [resolvingId, setResolvingId] = useState<string>();
  const [resolveNote, setResolveNote] = useState('');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    const { data, error: invokeError } = await supabase.functions.invoke('manage-payments', {
      body: { action: 'list', status, days, organization_id: organizationId || undefined },
    });
    setLoading(false);
    if (invokeError || data?.error) {
      setError(await errorOf(data, invokeError));
      return;
    }
    setRows(data.attempts ?? []);
    setRole(data.role);
    setOrganizations(data.organizations ?? []);
  }, [status, days, organizationId]);

  useEffect(() => {
    load();
  }, [load]);

  const visible = useMemo(() => {
    const term = search.trim().toLowerCase().replace(/^#/, '');
    if (!term) return rows;
    return rows.filter((row) =>
      [row.transaction_id, row.customer_email, row.card_last4, row.message, row.orders ? String(row.orders.order_number) : null]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(term)),
    );
  }, [rows, search]);

  const approvedCents = visible
    .filter((row) => row.status === 'approved')
    .reduce((total, row) => total + row.amount_cents, 0);
  const attentionCount = visible.filter((row) => row.needs_attention).length;

  function changeStatus(value: StatusFilter) {
    setStatus(value);
    setNotice(undefined);
    setResolvingId(undefined);
    setParams(value === 'all' ? {} : { status: value }, { replace: true });
  }

  async function reverse(row: PaymentRow) {
    setReversing(row.id);
    setNotice(undefined);
    setError(undefined);
    const { data, error: invokeError } = await supabase.functions.invoke('manage-payments', {
      body: { action: 'reverse', attempt_id: row.id },
    });
    setReversing(undefined);
    if (invokeError || data?.error) {
      setError(await errorOf(data, invokeError));
      return;
    }
    setNotice(data.outcome === 'failed' ? `Still couldn't reverse it: ${data.message}` : data.message);
    load();
  }

  // Dismiss a charge that no reversal can clear — a $0 authorization holds
  // nothing to void, and one already refunded in the processor is gone before
  // we ask — or put one back under Needs attention.
  async function resolve(row: PaymentRow, resolved: boolean) {
    setSaving(true);
    setNotice(undefined);
    setError(undefined);
    const { data, error: invokeError } = await supabase.functions.invoke('manage-payments', {
      body: { action: 'resolve', attempt_id: row.id, resolved, note: resolveNote.trim() },
    });
    setSaving(false);
    if (invokeError || data?.error) {
      setError(await errorOf(data, invokeError));
      return;
    }
    setResolvingId(undefined);
    setResolveNote('');
    setNotice(data.message);
    load();
  }

  return (
    <div className="max-w-5xl mx-auto px-6 py-16">
      <h1 className="text-xl font-semibold mb-2">Payments</h1>
      <p className="text-sm text-gray-400 mb-6">
        {role === 'admin' ? "Every organization's" : "Your organization's"} card payment attempts, with the
        processor's response. A charge that no order uses is voided or refunded automatically after 30 minutes;
        anything that couldn't be reversed shows under Needs attention
        {role === 'admin' ? ', where an admin can retry it or, if no reversal can ever clear it, resolve it with a note' : ''}.
      </p>

      <div className="flex flex-wrap items-center gap-3 mb-4">
        <label className="text-sm flex items-center gap-2">
          <span className="text-gray-400">Show</span>
          <select className="border rounded px-3 py-2" value={status} onChange={(e) => changeStatus(e.target.value as StatusFilter)}>
            {STATUS_FILTERS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {status !== 'attention' && status !== 'resolved' && (
          <label className="text-sm flex items-center gap-2">
            <span className="text-gray-400">Period</span>
            <select className="border rounded px-3 py-2" value={days} onChange={(e) => setDays(Number(e.target.value))}>
              {PERIODS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        )}
        {role === 'admin' && organizations.length > 1 && (
          <label className="text-sm flex items-center gap-2">
            <span className="text-gray-400">Organization</span>
            <select className="border rounded px-3 py-2" value={organizationId} onChange={(e) => setOrganizationId(e.target.value)}>
              <option value="">All organizations</option>
              {organizations.map((org) => (
                <option key={org.id} value={org.id}>
                  {org.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <input
          type="search"
          className="border rounded px-3 py-2 min-w-0 flex-1 basis-56"
          placeholder="Search transaction, email, card or order #"
          aria-label="Search payments"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <Button variant="outline" onClick={load} isDisabled={loading}>
          Refresh
        </Button>
      </div>

      {!loading && !error && (
        <p className="text-sm text-gray-400 mb-4">
          {visible.length} {visible.length === 1 ? 'attempt' : 'attempts'} · {formatMoney(approvedCents)} approved
          {attentionCount > 0 && <span className="text-red-400"> · {attentionCount} need attention</span>}
        </p>
      )}
      {notice && (
        <p className="text-sm mb-4 border border-green-700/60 bg-green-900/30 rounded px-3 py-2" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="text-sm text-red-400 mb-4" role="alert">
          {error}
        </p>
      )}
      {loading && rows.length === 0 && <p className="text-sm text-gray-400">Loading…</p>}
      {!loading && !error && visible.length === 0 && <p className="text-sm text-gray-400">No payment attempts to show.</p>}

      <div className="grid gap-3">
        {visible.map((row) => (
          <article
            key={row.id}
            className={`border rounded p-4 ${row.needs_attention ? 'border-red-500/70' : 'border-white/15'}`}
            aria-label={`Payment ${row.transaction_id ?? row.id.slice(0, 8)}`}
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2 mb-2 text-sm">
              <span className="text-gray-300 min-w-0 break-words">
                {[row.organizations?.name, row.purpose === 'event' ? 'Event' : row.purpose === 'package' ? 'Package' : 'Service', row.customer_email].filter(Boolean).join(' · ')}
              </span>
              {row.orders ? (
                <Link to={`/orders?q=${row.orders.order_number}`} className="text-brand-gold hover:underline">
                  Order #{row.orders.order_number}
                </Link>
              ) : (
                <span className={row.needs_attention ? 'text-red-400' : 'text-gray-400'}>No order</span>
              )}
            </div>
            <PaymentAttemptDetails attempt={row} />
            {row.needs_attention && (
              <div className="mt-3 flex flex-wrap items-center gap-3 text-sm">
                {role === 'admin' ? (
                  <>
                    <Button onClick={() => reverse(row)} isDisabled={!!reversing || saving}>
                      {reversing === row.id ? 'Reversing…' : row.reversal_error ? 'Retry reversal' : 'Reverse now'}
                    </Button>
                    {resolvingId !== row.id && (
                      <Button
                        variant="outline"
                        onClick={() => {
                          setResolvingId(row.id);
                          setResolveNote('');
                          setNotice(undefined);
                        }}
                        isDisabled={!!reversing || saving}
                      >
                        Resolve without reversing
                      </Button>
                    )}
                  </>
                ) : (
                  <span className="text-gray-400">An admin can reverse this, or refund it in the payment processor.</span>
                )}
              </div>
            )}
            {resolvingId === row.id && (
              <div className="mt-3 grid gap-2 text-sm">
                <label className="text-gray-400" htmlFor={`note-${row.id}`}>
                  Why does this need no reversal? Saved with the record and in the audit log.
                </label>
                <textarea
                  id={`note-${row.id}`}
                  className="border rounded px-3 py-2 w-full"
                  rows={2}
                  value={resolveNote}
                  onChange={(e) => setResolveNote(e.target.value)}
                  placeholder="e.g. $0 authorization — no money was ever held"
                />
                <div className="flex flex-wrap items-center gap-3">
                  <Button onClick={() => resolve(row, true)} isDisabled={saving || !resolveNote.trim()}>
                    {saving ? 'Saving…' : 'Mark resolved'}
                  </Button>
                  <Button variant="outline" onClick={() => setResolvingId(undefined)} isDisabled={saving}>
                    Cancel
                  </Button>
                </div>
              </div>
            )}
            {row.resolved_at && role === 'admin' && (
              <div className="mt-3 text-sm">
                <Button variant="outline" onClick={() => resolve(row, false)} isDisabled={saving}>
                  {saving ? 'Reopening…' : 'Reopen'}
                </Button>
              </div>
            )}
          </article>
        ))}
      </div>
    </div>
  );
}
