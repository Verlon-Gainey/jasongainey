import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { Button } from '../components/ui/button';
import { callAdmin, centsToDollars, formatDateTime, inputClass } from '../lib/adminApi';
import connectDefault from '../assets/quickbooks/C2QB_white_btn_lg_default.png';
import connectHover from '../assets/quickbooks/C2QB_white_btn_lg_hover.png';

interface Connection {
  environment: 'sandbox' | 'production';
  realm_id: string;
  company_name: string | null;
  status: 'connected' | 'needs_reconnect';
  status_message: string | null;
  start_date: string;
  card_deposit_account_id: string | null;
  card_deposit_account_name: string | null;
  check_deposit_account_id: string | null;
  check_deposit_account_name: string | null;
  income_account_id: string | null;
  income_account_name: string | null;
  connected_at: string;
  connected_by_name: string | null;
  last_sync_at: string | null;
}

interface Organization {
  id: string;
  name: string;
  connection: Connection | null;
  waiting: number;
  failed: number;
}

interface ListResult {
  configured: boolean;
  environment: 'sandbox' | 'production';
  organizations: Organization[];
}

interface SyncSummary {
  discovered: number;
  posted: number;
  voided: number;
  failed: number;
  error?: string;
}

// QuickBooks (migration quickbooks_sync): each organization connects its
// QuickBooks Online company, chooses the accounts its sales post to, and from
// then on every paid order is sent as a Sales Receipt, every package refund as
// a Refund Receipt, and an undone check payment voids its receipt. The sending
// runs every few minutes on its own; this page shows what's been sent and
// what failed, and can send or retry straight away.
export default function QuickBooks() {
  const location = useLocation();
  const [result, setResult] = useState<ListResult>();
  const [error, setError] = useState<string>();
  const flash = (location.state as { flash?: string } | null)?.flash;

  async function load() {
    try {
      setResult(await callAdmin<ListResult>('manage-quickbooks', { action: 'list' }));
    } catch (e) {
      setError((e as Error).message);
    }
  }

  useEffect(() => {
    load();
  }, []);

  return (
    <div className="max-w-4xl mx-auto px-6 py-16">
      <h1 className="text-xl font-semibold mb-2">QuickBooks</h1>
      <p className="text-sm text-gray-400 mb-6">
        Each paid order is sent to QuickBooks Online as a sales receipt, with the customer and what they bought. Package
        refunds are sent as refund receipts, and undoing a check payment voids its receipt. Sending runs every few
        minutes.
      </p>

      {flash && (
        <p className="text-sm mb-4" role="status">
          {flash}
        </p>
      )}
      {!result && !error && <p className="text-sm text-gray-400">Loading…</p>}
      {error && (
        <p className="text-sm text-red-400" role="alert">
          Couldn't load QuickBooks: {error}
        </p>
      )}
      {result && !result.configured && (
        <p className="text-sm text-red-400" role="alert">
          QuickBooks isn't set up for this site yet: its Intuit app keys (QBO_CLIENT_ID and QBO_CLIENT_SECRET) need to be
          set as Edge Function secrets.
        </p>
      )}
      {result?.configured &&
        result.organizations.map((organization) => (
          <OrganizationQuickBooks key={organization.id} organization={organization} onChanged={load} />
        ))}
    </div>
  );
}

function OrganizationQuickBooks({ organization, onChanged }: { organization: Organization; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string }>();
  const connection = organization.connection;

  async function connect() {
    setBusy(true);
    setStatus(undefined);
    try {
      const { url } = await callAdmin<{ url: string }>('manage-quickbooks', { action: 'authorize_url', organization_id: organization.id });
      window.location.assign(url);
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
      setBusy(false);
    }
  }

  async function disconnect() {
    if (!window.confirm(`Disconnect ${organization.name} from QuickBooks? Sales stop being sent until it's connected again.`)) return;
    setBusy(true);
    setStatus(undefined);
    try {
      await callAdmin('manage-quickbooks', { action: 'disconnect', organization_id: organization.id });
      onChanged();
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="border border-white/15 rounded p-4 mb-4 grid gap-4" aria-label={organization.name}>
      <h2 className="font-display font-extrabold text-lg">{organization.name}</h2>

      {!connection && (
        <div className="grid gap-3">
          <p className="text-sm text-gray-400">Not connected to QuickBooks.</p>
          <div>
            <ConnectButton onClick={connect} disabled={busy} />
          </div>
        </div>
      )}

      {connection && (
        <>
          <div className="text-sm grid gap-1">
            <p>
              Connected to <span className="font-medium">{connection.company_name ?? `company ${connection.realm_id}`}</span>
              {connection.environment === 'sandbox' && (
                <span className="ml-2 text-xs uppercase tracking-wide border border-white/30 rounded px-1.5 py-0.5">Sandbox</span>
              )}
            </p>
            <p className="text-xs text-gray-400">
              By {connection.connected_by_name ?? 'someone'} on {formatDateTime(connection.connected_at)}
              {connection.last_sync_at && <> · last checked {formatDateTime(connection.last_sync_at)}</>}
            </p>
          </div>

          {connection.status === 'needs_reconnect' && (
            <div className="grid gap-2" role="alert">
              <p className="text-sm text-red-400">
                QuickBooks stopped accepting this connection, so nothing is being sent.
                {connection.status_message && <> ({connection.status_message})</>} Connect again to carry on; nothing
                waiting is lost.
              </p>
              <div>
                <ConnectButton onClick={connect} disabled={busy} />
              </div>
            </div>
          )}

          <SettingsForm organizationId={organization.id} connection={connection} onSaved={onChanged} />

          {connection.card_deposit_account_id && (
            <Activity organization={organization} onChanged={onChanged} />
          )}

          <div>
            <button type="button" className="text-sm text-red-400 hover:underline disabled:opacity-50" disabled={busy} onClick={disconnect}>
              Disconnect from QuickBooks
            </button>
          </div>
        </>
      )}

      {status && (
        <p className={`text-sm ${status.ok ? '' : 'text-red-400'}`} role={status.ok ? 'status' : 'alert'}>
          {status.text}
        </p>
      )}

      <TroubleshootingLog organization={organization} />
    </section>
  );
}

// Intuit's own "Connect to QuickBooks" button, as its branding asks: the
// supplied images unaltered (from Intuit's sample apps), 40px tall, with its
// hover image on hover and keyboard focus.
function ConnectButton({ onClick, disabled }: { onClick: () => void; disabled: boolean }) {
  const [hover, setHover] = useState(false);
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="rounded disabled:opacity-50 disabled:cursor-wait"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onFocus={() => setHover(true)}
      onBlur={() => setHover(false)}
    >
      <img src={hover ? connectHover : connectDefault} alt="Connect to QuickBooks" className="h-10 w-auto" />
    </button>
  );
}

interface Account {
  id: string;
  name: string;
  type: string;
}

function SettingsForm({ organizationId, connection, onSaved }: { organizationId: string; connection: Connection; onSaved: () => void }) {
  const initial = {
    card_deposit_account_id: connection.card_deposit_account_id ?? '',
    check_deposit_account_id: connection.check_deposit_account_id ?? '',
    income_account_id: connection.income_account_id ?? '',
    start_date: connection.start_date,
  };
  const [form, setForm] = useState(initial);
  const [accounts, setAccounts] = useState<{ deposit: Account[]; income: Account[] }>();
  const [loadError, setLoadError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string }>();
  const firstTime = !connection.card_deposit_account_id;
  const changed = JSON.stringify(form) !== JSON.stringify(initial);

  useEffect(() => {
    if (connection.status !== 'connected') return;
    callAdmin<{ deposit: Account[]; income: Account[] }>('manage-quickbooks', { action: 'accounts', organization_id: organizationId })
      .then(setAccounts)
      .catch((e) => setLoadError((e as Error).message));
  }, [organizationId, connection.status]);

  const set = (values: Partial<typeof form>) => {
    setStatus(undefined);
    setForm({ ...form, ...values });
  };

  async function save() {
    setSaving(true);
    setStatus(undefined);
    try {
      await callAdmin('manage-quickbooks', { action: 'save_settings', organization_id: organizationId, ...form });
      setStatus({ ok: true, text: firstTime ? 'Saved! Sales will start going to QuickBooks within a few minutes.' : 'Saved!' });
      onSaved();
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  const accountSelect = (label: string, hint: string, key: 'card_deposit_account_id' | 'check_deposit_account_id' | 'income_account_id', options: Account[] | undefined, savedName: string | null) => (
    <label className="grid gap-1 text-sm">
      <span>{label}</span>
      <span className="text-xs text-gray-400">{hint}</span>
      <select className={inputClass} value={form[key]} disabled={!options} onChange={(e) => set({ [key]: e.target.value })}>
        <option value="">{options ? 'Choose an account' : savedName ?? 'Loading accounts…'}</option>
        {options?.map((account) => (
          <option key={account.id} value={account.id}>
            {account.name}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <div className="grid gap-3 border-t border-white/10 pt-4">
      <h3 className="font-medium">Where sales go</h3>
      {firstTime && (
        <p className="text-sm">Choose the accounts below and save, and sales start being sent.</p>
      )}
      {loadError && (
        <p className="text-sm text-red-400" role="alert">
          Couldn't load the QuickBooks accounts: {loadError}
        </p>
      )}
      {accountSelect(
        'Card payments deposit to',
        'Usually Payments to deposit (Undeposited Funds) or a clearing account, so the processor\'s payouts can be matched in the bank feed.',
        'card_deposit_account_id',
        accounts?.deposit,
        connection.card_deposit_account_name,
      )}
      {accountSelect(
        'Check payments deposit to',
        'Usually Payments to deposit, until the check is banked.',
        'check_deposit_account_id',
        accounts?.deposit,
        connection.check_deposit_account_name,
      )}
      {accountSelect(
        'Income account for new products and services',
        'A service, package or event QuickBooks has no product or service for yet gets one, posting to this account. Ones that already exist (matched by name) keep their own.',
        'income_account_id',
        accounts?.income,
        connection.income_account_name,
      )}
      <label className="grid gap-1 text-sm">
        <span>Send sales paid on or after</span>
        <span className="text-xs text-gray-400">
          Earlier sales are never sent. Don't set it before the day WooCommerce stopped sending sales, or those sales
          would be in QuickBooks twice.
        </span>
        <input type="date" className={inputClass} value={form.start_date} onChange={(e) => set({ start_date: e.target.value })} />
      </label>

      {status && (
        <p className={`text-sm ${status.ok ? '' : 'text-red-400'}`} role={status.ok ? 'status' : 'alert'}>
          {status.text}
        </p>
      )}
      <div>
        <Button onClick={save} isDisabled={saving || !accounts || !changed}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </div>
  );
}

interface SyncRow {
  id: number;
  kind: 'sale' | 'refund';
  status: 'pending' | 'failed' | 'synced' | 'void_pending' | 'voided';
  txn_date: string;
  amount_cents: number;
  attempts: number;
  last_error: string | null;
  next_attempt_at: string;
  qbo_txn_id: string | null;
  qbo_doc_number: string | null;
  last_intuit_tid: string | null;
  orders: { order_number: number } | null;
}

const STATUS_LABELS: Record<SyncRow['status'], string> = {
  pending: 'Waiting',
  failed: 'Failed',
  synced: 'Sent',
  void_pending: 'Waiting to void',
  voided: 'Voided',
};

function Activity({ organization, onChanged }: { organization: Organization; onChanged: () => void }) {
  const [rows, setRows] = useState<SyncRow[]>();
  const [appBase, setAppBase] = useState('');
  const [problemsOnly, setProblemsOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string }>();

  async function load(problems = problemsOnly) {
    try {
      const result = await callAdmin<{ rows: SyncRow[]; app_base: string }>('manage-quickbooks', {
        action: 'activity',
        organization_id: organization.id,
        problems_only: problems,
      });
      setRows(result.rows);
      setAppBase(result.app_base);
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    }
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [organization.id]);

  async function run(action: 'sync_now' | 'retry', id?: number) {
    setBusy(true);
    setStatus(undefined);
    try {
      const summary = await callAdmin<SyncSummary>('manage-quickbooks', { action, organization_id: organization.id, id });
      const done = summary.posted + summary.voided;
      setStatus(
        summary.error
          ? { ok: false, text: summary.error }
          : {
              ok: summary.failed === 0,
              text:
                done || summary.failed
                  ? `Sent ${done}${summary.failed ? `; ${summary.failed} failed` : ''}.`
                  : 'Nothing was waiting to be sent.',
            },
      );
      await load();
      onChanged();
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  const link = (row: SyncRow) =>
    row.qbo_txn_id && row.status === 'synced'
      ? `${appBase}/app/${row.kind === 'sale' ? 'salesreceipt' : 'refundreceipt'}?txnId=${row.qbo_txn_id}`
      : null;

  return (
    <div className="grid gap-3 border-t border-white/10 pt-4">
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="font-medium mr-auto">Sent to QuickBooks</h3>
        <label className="text-sm flex items-center gap-2">
          <input
            type="checkbox"
            checked={problemsOnly}
            onChange={(e) => {
              setProblemsOnly(e.target.checked);
              load(e.target.checked);
            }}
          />
          Only problems
        </label>
        {organization.failed > 0 && (
          <Button variant="outline" onClick={() => run('retry')} isDisabled={busy}>
            Retry all failed
          </Button>
        )}
        <Button onClick={() => run('sync_now')} isDisabled={busy}>
          {busy ? 'Sending…' : 'Send now'}
        </Button>
      </div>
      <p className="text-xs text-gray-400">
        {organization.waiting} waiting · {organization.failed} failed. A failed one is tried again on its own, less and
        less often, up to once a day.
      </p>

      {status && (
        <p className={`text-sm ${status.ok ? '' : 'text-red-400'}`} role={status.ok ? 'status' : 'alert'}>
          {status.text}
        </p>
      )}

      {!rows && <p className="text-sm text-gray-400">Loading…</p>}
      {rows?.length === 0 && <p className="text-sm text-gray-400">{problemsOnly ? 'No problems.' : 'Nothing sent yet.'}</p>}
      {rows && rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-gray-400">
                <th className="py-1 pr-3 font-normal">Order</th>
                <th className="py-1 pr-3 font-normal">What</th>
                <th className="py-1 pr-3 font-normal">Date</th>
                <th className="py-1 pr-3 font-normal text-right">Amount</th>
                <th className="py-1 pr-3 font-normal">Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const href = link(row);
                return (
                  <tr key={row.id} className="border-t border-white/10 align-top">
                    <td className="py-2 pr-3">{row.orders?.order_number ?? '—'}</td>
                    <td className="py-2 pr-3">{row.kind === 'sale' ? 'Sales receipt' : 'Refund receipt'}</td>
                    <td className="py-2 pr-3 whitespace-nowrap">{row.txn_date}</td>
                    <td className="py-2 pr-3 text-right">{row.kind === 'refund' ? '−' : ''}${centsToDollars(row.amount_cents)}</td>
                    <td className="py-2 pr-3">
                      {href ? (
                        <a className="underline hover:text-brand-gold" href={href} target="_blank" rel="noreferrer">
                          {STATUS_LABELS[row.status]}
                          {row.qbo_doc_number && <> as #{row.qbo_doc_number}</>}
                        </a>
                      ) : (
                        STATUS_LABELS[row.status]
                      )}
                      {row.last_error && row.status !== 'synced' && row.status !== 'voided' && (
                        <div className="text-xs text-red-400 mt-1">
                          {row.last_error}
                          {row.last_intuit_tid && <span className="text-gray-400"> (intuit_tid {row.last_intuit_tid})</span>}{' '}
                          <button type="button" className="underline disabled:opacity-50" disabled={busy} onClick={() => run('retry', row.id)}>
                            Retry now
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

interface LogRow {
  created_at: string;
  operation: string;
  succeeded: boolean;
  http_status: number | null;
  intuit_tid: string | null;
  error_code: string | null;
  error_message: string | null;
  error_detail: unknown;
  duration_ms: number | null;
  realm_id: string | null;
  sync_id: number | null;
  quickbooks_sync: { kind: string; orders: { order_number: number } | null } | null;
}

const LOG_COLUMNS: [string, (row: LogRow) => unknown][] = [
  ['Time (UTC)', (r) => r.created_at],
  ['Operation', (r) => r.operation],
  ['Result', (r) => (r.succeeded ? 'OK' : 'Error')],
  ['HTTP status', (r) => r.http_status],
  ['intuit_tid', (r) => r.intuit_tid],
  ['Error code', (r) => r.error_code],
  ['Error message', (r) => r.error_message],
  ['Order', (r) => r.quickbooks_sync?.orders?.order_number],
  ['Receipt', (r) => r.quickbooks_sync?.kind],
  ['Duration (ms)', (r) => r.duration_ms],
  ['QuickBooks company id', (r) => r.realm_id],
  ['Error detail', (r) => (r.error_detail ? JSON.stringify(r.error_detail) : '')],
];

function csvCell(value: unknown) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// Every call the app made to QuickBooks for this organization, and every
// sync failure, with Intuit's intuit_tid: kept a year, downloaded as CSV to
// share with whoever is troubleshooting, Intuit support included. It holds
// no tokens and none of the customers' details.
function TroubleshootingLog({ organization }: { organization: Organization }) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string }>();

  async function download(errorsOnly: boolean, days: number) {
    setBusy(true);
    setStatus(undefined);
    try {
      const { rows } = await callAdmin<{ rows: LogRow[] }>('manage-quickbooks', {
        action: 'log',
        organization_id: organization.id,
        days,
        errors_only: errorsOnly,
      });
      if (!rows.length) {
        setStatus({ ok: true, text: errorsOnly ? `No errors in the last ${days} days.` : `Nothing logged in the last ${days} days.` });
        return;
      }
      const csv = [LOG_COLUMNS.map(([name]) => csvCell(name)).join(','), ...rows.map((row) => LOG_COLUMNS.map(([, get]) => csvCell(get(row))).join(','))].join('\r\n');
      const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
      const link = document.createElement('a');
      const slug = organization.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      link.href = url;
      link.download = `quickbooks-${errorsOnly ? 'errors' : 'log'}-${slug}-${new Date().toISOString().slice(0, 10)}.csv`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-2 border-t border-white/10 pt-4">
      <h3 className="font-medium">Troubleshooting log</h3>
      <p className="text-xs text-gray-400">
        Every call to QuickBooks and every failure, with Intuit's transaction id (intuit_tid), kept for a year. Download
        it to share with whoever is helping, Intuit support included. It holds no passwords, tokens or customer details.
      </p>
      <div className="flex flex-wrap gap-3">
        <Button variant="outline" onClick={() => download(true, 366)} isDisabled={busy}>
          Download errors (last year)
        </Button>
        <Button variant="outline" onClick={() => download(false, 30)} isDisabled={busy}>
          Download full log (last 30 days)
        </Button>
      </div>
      {status && (
        <p className={`text-sm ${status.ok ? '' : 'text-red-400'}`} role={status.ok ? 'status' : 'alert'}>
          {status.text}
        </p>
      )}
    </div>
  );
}
