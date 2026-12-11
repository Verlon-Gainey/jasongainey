import { useCallback, useEffect, useState } from 'react';
import { supabase } from '../lib/supabaseClient';
import { Button } from '../components/ui/button';

type EventType = 'login' | 'purchase' | 'email' | 'config_change' | 'order_change' | 'calendar_sync' | 'payment';

const ORDER_ACTION_LABELS: Record<string, string> = {
  rescheduled: 'Rescheduled',
  cancelled: 'Cancelled',
  riders_updated: 'Riders updated',
  check_received: 'Check received',
  check_undone: 'Check payment undone',
};

interface AuditEntry {
  id: number;
  occurred_at: string;
  event_type: EventType;
  actor_role: 'admin' | 'provider' | 'customer' | null;
  actor_name: string | null;
  actor_email: string | null;
  summary: string;
  details: Record<string, unknown>;
  order_id: string | null;
}

interface ConfigChange {
  field: string;
  from: unknown;
  to: unknown;
}

const PAGE_SIZE = 50;

const FILTERS: { value: EventType | 'all'; label: string }[] = [
  { value: 'all', label: 'All activity' },
  { value: 'login', label: 'Logins' },
  { value: 'purchase', label: 'Purchases' },
  { value: 'email', label: 'Emails' },
  { value: 'config_change', label: 'Config changes' },
  { value: 'order_change', label: 'Order changes' },
  { value: 'calendar_sync', label: 'Calendar sync failures' },
  { value: 'payment', label: 'Payment reversals' },
];

const EVENT_LABELS: Record<EventType, string> = {
  login: 'Login',
  purchase: 'Purchase',
  email: 'Email',
  config_change: 'Config change',
  order_change: 'Order change',
  calendar_sync: 'Calendar sync',
  payment: 'Payment',
};
const PAYMENT_ACTION_LABELS: Record<string, string> = {
  voided: 'Voided',
  refunded: 'Refunded',
  reversal_failed: 'Reversal failed',
  resolved: 'Resolved without reversing',
  reopened: 'Reopened',
};
const PAYMENT_REASON_LABELS: Record<string, string> = {
  booking_failed: "Order couldn't be created",
  no_order_after_30_minutes: 'No order within 30 minutes',
  staff_retry: 'Retried by an admin',
  stripe_dashboard: 'Refunded in Stripe',
};
const PROCESSOR_LABELS: Record<string, string> = { authnet: 'Authorize.net', stripe: 'Stripe' };
const ROLE_LABELS: Record<string, string> = { admin: 'Admin', coach: 'Coach', customer: 'Customer' };
const EMAIL_TYPE_LABELS: Record<string, string> = {
  required_forms: 'Required Forms',
  purchase_confirmation: 'Purchase Confirmation / Receipt',
  order_updated: 'Order Updated',
  order_cancelled: 'Order Cancelled',
  invoice: 'Invoice',
  provider_invite: 'Provider Invite',
  provider_notice: 'Provider Notice',
  coach_invite: 'Coach Invite', // sent before coaches became providers
};
const PAYMENT_LABELS: Record<string, string> = {
  authnet: 'Card (Authorize.net)',
  stripe: 'Card (Stripe)',
  check: 'Check',
  coupon: 'Coupon (nothing to pay)',
};
const CONFIG_AREA_LABELS: Record<string, string> = {
  scheduling_settings: 'Scheduling Settings',
  check_payments: 'Check Payments',
  calendar_connection: 'Calendar Connection',
  calendar_selection: 'Calendar Selection',
  custom_category_access: 'Restricted Access',
  lesson_category_access: 'Restricted Lesson Access',
  lesson_access: 'Restricted Access',
  lesson_pricing: 'Lesson Pricing',
  packages: 'Packages',
  coupons: 'Coupons',
  fees: 'Fees',
  checkout_message: 'Checkout Page Message',
  service_categories: 'Service Categories',
  lesson_categories: 'Categories',
  booking_pages: 'Buy Now Pages',
  payment_methods: 'Payment Methods',
  users_roles: 'Users & Roles',
  organizations: 'Organizations',
  providers: 'Providers',
  locations: 'Locations',
  lessons: 'Services',
  bike_types: 'Bike Types',
  site_settings: 'Site Settings',
  organization_profile: 'Organization Profile',
};

const text = (value: unknown) => (typeof value === 'string' && value ? value : null);

function formatCents(value: unknown) {
  return typeof value === 'number' ? `$${(value / 100).toFixed(2)}` : null;
}

// Renders a config value for display: lists (e.g. enabled lessons, buyer
// rules, calendars) as comma-separated names, empty as "(none)".
function formatValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '(none)';
  if (Array.isArray(value)) {
    if (value.length === 0) return '(none)';
    return value
      .map((item) =>
        item && typeof item === 'object'
          ? Object.values(item as Record<string, unknown>).filter((v) => v !== null && v !== '').join(' / ')
          : String(item),
      )
      .join(', ');
  }
  return String(value);
}

// One line of key facts per event type, from the entry's details.
function detailParts(entry: AuditEntry): string[] {
  const d = entry.details;
  switch (entry.event_type) {
    case 'login':
      return [
        `Role: ${ROLE_LABELS[entry.actor_role ?? ''] ?? 'Unknown'}`,
        text(d.provider) && `Method: ${d.provider}`,
        text(d.ip) && `IP: ${d.ip}`,
      ].filter(Boolean) as string[];
    case 'purchase':
      return [
        text(d.customer_name) && `Customer: ${d.customer_name}`,
        text(d.service_name) && `${d.purchase_type === 'event' ? 'Event' : 'Service'}: ${d.service_name}`,
        typeof d.rider_count === 'number' && `Riders: ${d.rider_count}`,
        text(d.coupon_code) && `Coupon: ${d.coupon_code} (−${formatCents(d.discount_cents)})`,
        typeof d.fee_cents === 'number' && d.fee_cents > 0 && `Fees: ${formatCents(d.fee_cents)}`,
        formatCents(d.total_cents) && `Total: ${formatCents(d.total_cents)}`,
        text(d.payment_provider) && `Paid by: ${PAYMENT_LABELS[d.payment_provider as string] ?? d.payment_provider}`,
      ].filter(Boolean) as string[];
    case 'email':
      return [
        `Type: ${EMAIL_TYPE_LABELS[d.email_type as string] ?? d.email_type ?? 'Unknown'}`,
        text(d.recipient_email) && `To: ${d.recipient_email}`,
        text(d.error) && `Error: ${d.error}`,
      ].filter(Boolean) as string[];
    case 'config_change':
      return [`Area: ${CONFIG_AREA_LABELS[d.area as string] ?? d.area ?? 'Unknown'}`];
    case 'calendar_sync':
      return [
        text(d.action) && `Action: ${d.action}`,
        text(d.provider_name) && `Coach: ${d.provider_name}`,
        typeof d.order_number === 'number' && `Order #${d.order_number}`,
        text(d.error) && `Error: ${String(d.error).slice(0, 160)}`,
      ].filter(Boolean) as string[];
    case 'payment':
      return [
        `Action: ${PAYMENT_ACTION_LABELS[String(d.action)] ?? d.action ?? 'Unknown'}`,
        text(d.reason) && `Why: ${PAYMENT_REASON_LABELS[String(d.reason)] ?? d.reason}`,
        text(d.note) && `Note: ${d.note}`,
        formatCents(d.amount_cents) && `Amount: ${formatCents(d.amount_cents)}`,
        text(d.payment_type) && `Processor: ${PROCESSOR_LABELS[String(d.payment_type)] ?? d.payment_type}`,
        text(d.customer_email) && `Customer: ${d.customer_email}`,
        text(d.transaction_id) && `Transaction: ${d.transaction_id}`,
        text(d.error) && `Error: ${String(d.error).slice(0, 200)}`,
      ].filter(Boolean) as string[];
    case 'order_change':
      return [
        `Action: ${ORDER_ACTION_LABELS[String(d.action)] ?? 'Rescheduled'}`,
        text(d.customer_name) && `Customer: ${d.customer_name}`,
        text(d.message) && `Message: ${d.message}`,
      ].filter(Boolean) as string[];
  }
}

// Admin-only view of the audit log (migration 0014): logins (recorded by a
// database trigger on each new sign-in session), completed purchases, every
// email send attempt, config changes made through the admin pages, and
// order reschedules and cancellations from the Orders screen.
// Newest first, filterable by type, loaded 50 at a time. Readable only by
// admins via RLS; nothing in the browser can write to it.
export default function AdminAuditLog() {
  const [filter, setFilter] = useState<EventType | 'all'>('all');
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();

  const load = useCallback(
    async (before?: number) => {
      setLoading(true);
      setError(undefined);
      let query = supabase
        .from('audit_log')
        .select('id, occurred_at, event_type, actor_role, actor_name, actor_email, summary, details, order_id')
        .order('id', { ascending: false })
        .limit(PAGE_SIZE + 1);
      if (filter !== 'all') query = query.eq('event_type', filter);
      if (before !== undefined) query = query.lt('id', before);

      const { data, error: queryError } = await query;
      setLoading(false);
      if (queryError) {
        setError(queryError.message);
        return;
      }
      const rows = (data ?? []) as AuditEntry[];
      setHasMore(rows.length > PAGE_SIZE);
      const page = rows.slice(0, PAGE_SIZE);
      setEntries((prev) => (before === undefined ? page : [...prev, ...page]));
    },
    [filter],
  );

  useEffect(() => {
    load();
  }, [load]);

  return (
    <div className="max-w-6xl mx-auto px-6 py-16">
      <div className="flex items-center justify-between mb-2">
        <h1 className="text-xl font-semibold">Audit Log</h1>
      </div>
      <p className="text-sm text-gray-400 mb-6">
        Logins, completed purchases, emails sent, admin config changes, order changes and calendar sync failures,
        newest first.
      </p>

      <div className="flex flex-wrap items-center gap-3 mb-4">
        <label className="text-sm flex items-center gap-2">
          <span className="text-gray-400">Show</span>
          <select
            className="border rounded px-3 py-2"
            value={filter}
            onChange={(e) => setFilter(e.target.value as EventType | 'all')}
          >
            {FILTERS.map((f) => (
              <option key={f.value} value={f.value}>
                {f.label}
              </option>
            ))}
          </select>
        </label>
        <Button variant="outline" onClick={() => load()} isDisabled={loading}>
          Refresh
        </Button>
      </div>

      {error && <p className="text-sm text-red-400 mb-4">Couldn't load the audit log: {error}</p>}

      <div className="overflow-x-auto border border-white/15 rounded">
        <table className="w-full text-sm">
          <thead className="bg-white/5 text-left">
            <tr>
              <th className="px-3 py-2 font-medium whitespace-nowrap">When</th>
              <th className="px-3 py-2 font-medium">Event</th>
              <th className="px-3 py-2 font-medium">Who</th>
              <th className="px-3 py-2 font-medium">Details</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => {
              const failedEmail =
                (entry.event_type === 'email' || entry.event_type === 'calendar_sync') && entry.details.status === 'failed';
              const changes = Array.isArray(entry.details.changes) ? (entry.details.changes as ConfigChange[]) : [];
              return (
                <tr key={entry.id} className="border-t border-white/10 align-top">
                  <td className="px-3 py-2 whitespace-nowrap text-gray-300">
                    {new Date(entry.occurred_at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    <span className="inline-block rounded px-2 py-0.5 text-xs font-medium bg-white/10">
                      {EVENT_LABELS[entry.event_type]}
                    </span>
                    {(entry.event_type === 'email' || entry.event_type === 'calendar_sync') && (
                      <span
                        className={`ml-1 inline-block rounded px-2 py-0.5 text-xs font-medium ${
                          failedEmail ? 'bg-red-600/80 text-white' : 'bg-green-700/80 text-white'
                        }`}
                      >
                        {failedEmail ? 'Failed' : 'Sent'}
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <div>{entry.actor_name ?? entry.actor_email ?? '—'}</div>
                    {entry.actor_name && entry.actor_email && (
                      <div className="text-xs text-gray-400">{entry.actor_email}</div>
                    )}
                    <div className="text-xs text-gray-400">
                      {entry.actor_role ? ROLE_LABELS[entry.actor_role] : entry.event_type === 'purchase' ? 'Guest' : ''}
                    </div>
                  </td>
                  <td className="px-3 py-2">
                    <div>{entry.summary}</div>
                    <div className="text-xs text-gray-400">{detailParts(entry).join(' · ')}</div>
                    {changes.length > 0 && (
                      <ul className="mt-1 text-xs text-gray-300 space-y-0.5">
                        {changes.map((change, i) => (
                          <li key={i}>
                            <span className="text-gray-400">{change.field}:</span> {formatValue(change.from)}{' '}
                            <span className="text-brand-gold">→</span> {formatValue(change.to)}
                          </li>
                        ))}
                      </ul>
                    )}
                  </td>
                </tr>
              );
            })}
            {!loading && entries.length === 0 && !error && (
              <tr>
                <td colSpan={4} className="px-3 py-6 text-center text-gray-400">
                  No activity recorded yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="mt-4 flex items-center gap-3">
        {hasMore && (
          <Button onClick={() => load(entries[entries.length - 1]?.id)} isDisabled={loading}>
            Load more
          </Button>
        )}
        {loading && <span className="text-sm text-gray-400">Loading…</span>}
      </div>
    </div>
  );
}
