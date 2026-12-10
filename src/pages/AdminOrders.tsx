import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useStaffOfferings } from '../lib/dashboardOfferings';
import { supabase } from '../lib/supabaseClient';
import { Button } from '../components/ui/button';
import MonthCalendar from '../components/MonthCalendar';
import FormsBadge, { type OrderFormsSummary } from '../components/FormsBadge';
import { centsToDollars, dollarsToCents } from '../lib/adminApi';
import PaymentAttemptDetails, { PaymentAttempt } from '../components/PaymentAttemptDetails';
import { getFunctionErrorMessage } from '../lib/functionError';
import { lessonLabel } from '../lib/lessonLabel';
import { LinkableSession, LinkEventsPanel, SendInvoicePanel } from '../components/OrderInvoicePanels';

interface Rider {
  name: string;
  email: string;
}

interface Booking {
  id: string;
  starts_at: string;
  ends_at: string;
  status: 'confirmed' | 'cancelled' | 'completed' | 'no_show';
  provider_id: string;
  location_id: string;
  service_id: string;
  // The bike it's taught on (migration 20261112155540): a reschedule keeps it.
  bike_type_id: string;
  bike_types: { id: string; name: string } | null;
  // Set when the lesson was booked with a package credit (migration 0032).
  package_purchase_item_id: string | null;
  // The Google Calendar event it's shown as: one the site added, or one the
  // provider made by hand and linked (migration provider_invoices).
  google_calendar_event_id: string | null;
  providers: { id: string; name: string; timezone: string; organizations: { id: string; name: string } | null } | null;
  locations: { id: string; name: string } | null;
  riders: Rider[];
}

interface CheckPayment {
  check_number: string | null;
  amount_cents: number;
  received_on: string;
  recorded_by_name: string | null;
  recorded_at: string;
}

type PanelKind = 'reschedule' | 'cancel' | 'check' | 'undo_check' | 'invoice' | 'link_events';

interface Order {
  id: string;
  order_number: number;
  created_at: string;
  status: 'pending' | 'paid' | 'failed' | 'refunded' | 'cancelled';
  subtotal_cents: number;
  // The coupon used, and what it took off the subtotal (migration coupons).
  discount_cents: number;
  coupon_code: string | null;
  // The organization's fees on it, each its own line (migration fee_rules).
  fee_cents: number;
  order_fees?: { name: string; amount_cents: number; position: number }[];
  total_cents: number;
  payment_provider: string | null;
  payment_transaction_id: string | null;
  notes: string | null;
  // Set on an order a provider made and invoiced (migration
  // provider_invoices): the secret in its pay link, and when it was emailed.
  invoice_token: string | null;
  invoice_sent_at: string | null;
  // Card payment attempts linked to this order (payment_attempts).
  payment_attempts: PaymentAttempt[];
  // The received check, once recorded (check orders only).
  check_payments: CheckPayment | null;
  customers: { name: string; email: string; phone: string | null } | null;
  order_items: {
    id: string;
    quantity: number;
    unit_price_cents: number;
    services: { id: string; name: string; duration_minutes: number } | null;
    // Set on a service that isn't scheduled: who does it (there are no bookings).
    providers: { id: string; name: string; organization_id: string; organizations: { id: string; name: string } | null } | null;
    bookings: Booking[];
  }[];
  event_registrations: { name: string; email: string; events: { name: string; starts_at: string; organizations: { id: string; name: string; timezone: string } | null } | null }[];
  // Overall required forms for the order's scheduled lessons; null when
  // there are none (cancelled or event-only).
  forms: OrderFormsSummary | null;
  // The organization an imported order names, since it has no lessons to
  // take one from.
  imported_organization?: { id: string; name: string } | null;
  // Imported from the old WooCommerce site. A real order, in the same list
  // because a customer asking about "my order" does not care which system
  // sold it — but it was booked and delivered elsewhere, so there is nothing
  // here to reschedule, cancel or re-crew. An open one can still be settled
  // by recording its check.
  is_legacy?: boolean;
  legacy?: LegacyDetail;
}

interface LegacyDetail {
  organization_id: string | null;
  paid_at: string | null;
  invoice_number: string | null;
  payment_method: string | null;
  /** "Visa ····4242", when the processor recorded it. */
  card: string | null;
  coupons: string[];
  riders: { name: string; email: string; is_primary: boolean }[];
  items: {
    /** The product title the old site sold it under. */
    description: string;
    /** The current service it was mapped to. */
    service_name: string | null;
    quantity: number;
    total_cents: number;
  }[];
}

interface Slot {
  start: string;
  end: string;
  location_id: string;
}

type View = 'upcoming' | 'past' | 'cancelled' | 'all';

const STATUS_LABELS: Record<string, string> = {
  pending: 'Unpaid',
  paid: 'Paid',
  failed: 'Failed',
  refunded: 'Refunded',
  cancelled: 'Cancelled',
};
const PAYMENT_LABELS: Record<string, string> = { authnet: 'Card', stripe: 'Card', check: 'Check', coupon: 'Coupon (nothing to pay)' };

// timeZone: the lesson's coach's, or the event's organization's. Undefined
// (never expected: both are required columns) shows the viewer's own clock.
function formatDateTime(iso: string, timeZone: string | undefined) {
  return new Date(iso).toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone,
  });
}

// "Sep 14, 2026" for a YYYY-MM-DD day.
function formatDay(day: string) {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

// Today as YYYY-MM-DD on this device.
function todayLocal() {
  return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

// The error a manage-orders call failed with: the function's own message
// when it sent one, not the client's generic "non-2xx" text.
async function errorOf(data: unknown, invokeError: unknown) {
  return (data as { error?: string } | null)?.error ?? getFunctionErrorMessage(invokeError, 'Unknown error');
}

function formatTime(iso: string, timeZone: string | undefined) {
  return new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone });
}

const lessonsOf = (order: Order) =>
  order.order_items.flatMap((item) => item.bookings.map((booking) => ({ booking, service: item.services })));

// Services that aren't scheduled: bought with no booking, done by the line's provider.
const purchasesOf = (order: Order) => order.order_items.filter((item) => item.providers && item.bookings.length === 0);

// The lesson's time an order is filed under: its first lesson, or its event.
function orderTime(order: Order) {
  const starts = [
    ...lessonsOf(order).map((l) => l.booking.starts_at),
    ...order.event_registrations.map((r) => r.events?.starts_at).filter(Boolean),
  ] as string[];
  return starts.sort()[0] ?? order.created_at;
}

function organizationsOf(order: Order) {
  const names = new Map<string, string>();
  for (const { booking } of lessonsOf(order)) {
    const org = booking.providers?.organizations;
    if (org) names.set(org.id, org.name);
  }
  for (const reg of order.event_registrations) {
    const org = reg.events?.organizations;
    if (org) names.set(org.id, org.name);
  }
  for (const item of purchasesOf(order)) {
    const org = item.providers?.organizations;
    if (org) names.set(org.id, org.name);
  }
  if (order.imported_organization) names.set(order.imported_organization.id, order.imported_organization.name);
  return names;
}

// Orders screen. Coaches see their own organization's orders; admins see
// every organization's, with an organization filter. From here an order's
// lesson can be rescheduled — using the same availability rules as customer
// booking — its riders managed, or the order cancelled. The customer is
// emailed about every change. A check order is marked paid when its check
// arrives (and returned to unpaid if it bounces); that emails no one. All reads and writes go through the
// manage-orders Edge Function, which enforces who can see what.
export default function AdminOrders() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [role, setRole] = useState<'admin' | 'provider'>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  // ?q= (e.g. from the dashboard's order links) opens the list searched for
  // that order, across all orders.
  const [params] = useSearchParams();
  const [view, setView] = useState<View>(params.get('q') ? 'all' : 'upcoming');
  const [search, setSearch] = useState(params.get('q') ?? '');
  const [organizationId, setOrganizationId] = useState('');
  const [openPanel, setOpenPanel] = useState<{ orderId: string; kind: PanelKind }>();
  const [notice, setNotice] = useState<string>();
  // Upcoming and Past file an order by its lesson or event. Where nothing is
  // scheduled (only services that are bought, like a painted helmet) every
  // order would be "past", so there is no such choice: all orders show,
  // newest first. Unknown yet: as if scheduled, the usual view.
  const offerings = useStaffOfferings(organizationId);
  const scheduling = offerings ? offerings.lessons || offerings.events : true;
  const lessons = offerings?.lessons ?? true;
  const shownView: View = scheduling || view === 'cancelled' ? view : 'all';

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    const { data, error: invokeError } = await supabase.functions.invoke('manage-orders', { body: { action: 'list' } });
    setLoading(false);
    if (invokeError || data?.error) {
      setError(data?.error ?? invokeError?.message ?? 'Unknown error');
      return;
    }
    setOrders(data.orders ?? []);
    setRole(data.role);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const organizations = useMemo(() => {
    const all = new Map<string, string>();
    for (const order of orders) organizationsOf(order).forEach((name, id) => all.set(id, name));
    return [...all.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [orders]);

  const visible = useMemo(() => {
    const now = Date.now();
    const term = search.trim().toLowerCase();
    // An exact order number ("6003" or "#6003") shows just that order, rather
    // than every order whose customer or rider details contain those digits.
    const numberTerm = term.replace(/^#/, '');
    const exactOrderNumber =
      /^\d+$/.test(numberTerm) && orders.some((o) => o.order_number === Number(numberTerm)) ? Number(numberTerm) : null;
    return orders
      .filter((order) => {
        const time = new Date(orderTime(order)).getTime();
        if (shownView === 'cancelled' && order.status !== 'cancelled') return false;
        if (shownView === 'upcoming' && (order.status === 'cancelled' || time < now)) return false;
        if (shownView === 'past' && (order.status === 'cancelled' || time >= now)) return false;
        if (organizationId && !organizationsOf(order).has(organizationId)) return false;
        if (!term) return true;
        if (exactOrderNumber !== null) return order.order_number === exactOrderNumber;
        const haystack = [
          String(order.order_number),
          order.customers?.name,
          order.customers?.email,
          ...lessonsOf(order).flatMap(({ booking }) => booking.riders.flatMap((r) => [r.name, r.email])),
          ...(order.legacy?.riders ?? []).flatMap((r) => [r.name, r.email]),
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return haystack.includes(term);
      })
      .sort((a, b) => {
        const diff = new Date(orderTime(a)).getTime() - new Date(orderTime(b)).getTime();
        return shownView === 'upcoming' ? diff : -diff;
      });
  }, [orders, shownView, search, organizationId]);

  function finished(message: string) {
    setOpenPanel(undefined);
    setNotice(message);
    load();
  }

  return (
    <div className="max-w-5xl mx-auto px-6 py-16">
      <div className="flex items-center justify-between mb-2">
        <h1 className="text-xl font-semibold">Orders</h1>
        {lessons && (
          <Link to="/invoices/new" className="text-sm text-brand-gold hover:underline">
            New invoice
          </Link>
        )}
      </div>
      <p className="text-sm text-gray-400 mb-6">
        {role === 'admin' ? "Every organization's orders." : "Your organization's orders."}
        {lessons && ' Rescheduling uses the same available times customers see.'} The customer is emailed about every
        change. Mark a check order paid here when its check arrives, or an invoice when the customer pays it by check.
        {lessons && (
          <>
            {' '}
            Link calendar events to make events you put on your calendar by hand show a session's details.
          </>
        )}
        {scheduling && (
          <>
            {' '}
            A forms badge with an amber stripe and <span className="text-amber-300 font-bold">*</span> means a rider
            declined media use.
          </>
        )}
      </p>

      <div className="flex flex-wrap items-center gap-3 mb-4">
        <label className="text-sm flex items-center gap-2">
          <span className="text-gray-400">Show</span>
          <select className="border rounded px-3 py-2" value={shownView} onChange={(e) => setView(e.target.value as View)}>
            {scheduling && <option value="upcoming">Upcoming</option>}
            {scheduling && <option value="past">Past</option>}
            <option value="cancelled">Cancelled</option>
            <option value="all">All</option>
          </select>
        </label>
        {role === 'admin' && organizations.length > 1 && (
          <label className="text-sm flex items-center gap-2">
            <span className="text-gray-400">Organization</span>
            <select className="border rounded px-3 py-2" value={organizationId} onChange={(e) => setOrganizationId(e.target.value)}>
              <option value="">All organizations</option>
              {organizations.map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        )}
        <input
          type="search"
          className="border rounded px-3 py-2 min-w-0 flex-1 basis-56"
          placeholder={scheduling ? 'Search order #, customer or rider' : 'Search order # or customer'}
          aria-label="Search orders"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <Button variant="outline" onClick={load} isDisabled={loading}>
          Refresh
        </Button>
      </div>

      {notice && (
        <p className="text-sm mb-4 border border-green-700/60 bg-green-900/30 rounded px-3 py-2" role="status">
          {notice}
        </p>
      )}
      {error && <p className="text-sm text-red-400 mb-4">Couldn't load orders: {error}</p>}
      {loading && orders.length === 0 && <p className="text-sm text-gray-400">Loading…</p>}
      {!loading && !error && visible.length === 0 && <p className="text-sm text-gray-400">No orders to show.</p>}

      <div className="grid gap-4">
        {visible.map((order) => (
          <OrderCard
            key={order.id}
            order={order}
            showOrganization={role === 'admin'}
            panel={openPanel?.orderId === order.id ? openPanel.kind : undefined}
            onOpenPanel={(kind) => {
              setNotice(undefined);
              setOpenPanel(kind ? { orderId: order.id, kind } : undefined);
            }}
            onFinished={finished}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * What an imported order held: who rode and what was bought.
 *
 * Not dressed up as lessons. There are no bookings behind these — no coach,
 * no location, no time — because the booking happened on the old site, and
 * inventing a lesson card for them would suggest this system knows things it
 * does not.
 */
function LegacyContents({ legacy }: { legacy: LegacyDetail }) {
  return (
    <>
      <div>
        <div className="text-gray-400 text-xs uppercase tracking-wide mb-1">Purchased</div>
        {legacy.items.length === 0 && <div className="text-gray-400">No line items recorded.</div>}
        {legacy.items.map((item, i) => (
          <div key={i}>
            <div>{item.description}</div>
            <div className="text-gray-400">
              ${centsToDollars(item.total_cents)}
              {item.quantity > 1 && ` · ${item.quantity} lessons`}
              {item.service_name && ` · ${item.service_name}`}
            </div>
          </div>
        ))}
        {legacy.coupons.map((code) => (
          <div key={code} className="text-gray-400">
            Coupon: {code}
          </div>
        ))}
      </div>

      <div>
        <div className="text-gray-400 text-xs uppercase tracking-wide mb-1">
          {legacy.riders.length} {legacy.riders.length === 1 ? 'rider' : 'riders'}
        </div>
        {legacy.riders.map((r, i) => (
          <div key={i} className="text-gray-300 break-all">
            {r.name} <span className="text-gray-500">{r.email}</span>
            {r.is_primary && <span className="text-gray-500"> · buyer</span>}
          </div>
        ))}
      </div>
    </>
  );
}

function OrderCard({
  order,
  showOrganization,
  panel,
  onOpenPanel,
  onFinished,
}: {
  order: Order;
  showOrganization: boolean;
  panel?: PanelKind;
  onOpenPanel: (kind?: PanelKind) => void;
  onFinished: (message: string) => void;
}) {
  const lessons = lessonsOf(order);
  const scheduled = lessons.filter((l) => l.booking.status === 'confirmed');
  const cancelled = order.status === 'cancelled';
  // Cancelling one lesson of several; the whole-order cancel covers the rest.
  const [cancelBooking, setCancelBooking] = useState<Booking>();
  const customer = order.customers;
  const orgNames = [...organizationsOf(order).values()];
  // An invoice the customer hasn't paid: no payment method until they do.
  const unpaidInvoice = !!order.invoice_token && !order.payment_provider && order.status === 'pending';
  const linkable = useMemo<LinkableSession[]>(
    () =>
      scheduled
        .filter(({ booking }) => booking.providers)
        .map(({ booking, service }) => ({
          id: booking.id,
          label: lessonLabel(service?.name ?? 'Lesson', booking.bike_types?.name),
          starts_at: booking.starts_at,
          ends_at: booking.ends_at,
          provider_id: booking.provider_id,
          provider_name: booking.providers!.name,
          timezone: booking.providers!.timezone,
          google_calendar_event_id: booking.google_calendar_event_id,
        })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [order],
  );

  return (
    <article className="border border-white/15 rounded p-4" aria-label={`Order #${order.order_number}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2 mb-3">
        <h2 className="font-display font-extrabold text-lg">Order #{order.order_number}</h2>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {showOrganization && orgNames.length > 0 && <span className="text-gray-400">{orgNames.join(', ')}</span>}
          {/* Says why this card has fewer buttons than the others. */}
          {order.is_legacy && (
            <span
              className="rounded px-2 py-0.5 font-medium bg-amber-600/25 text-amber-200 border border-amber-500/40"
              title="Imported from the previous website. Booked and delivered outside this system, so it can't be rescheduled, cancelled or re-crewed here."
            >
              Imported
            </span>
          )}
          {order.invoice_token && (
            <span className="rounded px-2 py-0.5 font-medium bg-white/10" title="Made by a provider and billed to the customer.">
              Invoice
            </span>
          )}
          {order.forms && !cancelled && <FormsBadge orderNumber={order.order_number} forms={order.forms} />}
          <span
            className={`rounded px-2 py-0.5 font-medium ${
              cancelled ? 'bg-red-700/80 text-white' : order.status === 'paid' ? 'bg-green-700/80 text-white' : 'bg-white/10'
            }`}
          >
            {STATUS_LABELS[order.status]}
          </span>
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 text-sm">
        <div>
          <div className="text-gray-400 text-xs uppercase tracking-wide mb-1">Customer</div>
          <div>{customer?.name ?? '—'}</div>
          {customer?.email && <div className="text-gray-300 break-all">{customer.email}</div>}
          {customer?.phone && <div className="text-gray-300">{customer.phone}</div>}
          <div className="text-gray-400 mt-2">
            ${(order.total_cents / 100).toFixed(2)} ·{' '}
            {PAYMENT_LABELS[order.payment_provider ?? ''] ??
              order.legacy?.payment_method ??
              (unpaidInvoice ? (order.invoice_sent_at ? 'Invoice sent' : 'Invoice not sent yet') : 'Other')}{' '}
            · placed{' '}
            {new Date(order.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
          </div>
          {order.discount_cents > 0 && (
            <div className="text-gray-400 mt-1">
              ${centsToDollars(order.subtotal_cents)} less coupon <span className="font-mono">{order.coupon_code}</span>{' '}
              −${centsToDollars(order.discount_cents)}
            </div>
          )}
          {[...(order.order_fees ?? [])]
            .sort((a, b) => a.position - b.position)
            .map((fee) => (
              <div key={fee.name} className="text-gray-400 mt-1">
                {fee.name} +${centsToDollars(fee.amount_cents)}
              </div>
            ))}
          {order.legacy && (
            <div className="text-gray-400 mt-1">
              {order.legacy.card && <span>{order.legacy.card} · </span>}
              {order.legacy.invoice_number && <span>Invoice {order.legacy.invoice_number} · </span>}
              {order.legacy.paid_at
                ? `paid ${new Date(order.legacy.paid_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`
                : 'not paid'}
            </div>
          )}
          {order.check_payments && (
            <div className="text-gray-300 mt-1">
              Check{order.check_payments.check_number ? ` #${order.check_payments.check_number}` : ''} for $
              {centsToDollars(order.check_payments.amount_cents)} received {formatDay(order.check_payments.received_on)}
              {order.check_payments.amount_cents !== order.total_cents && (
                <span className="text-amber-300"> · order total ${centsToDollars(order.total_cents)}</span>
              )}
              {order.check_payments.recorded_by_name && (
                <span className="text-gray-400"> · recorded by {order.check_payments.recorded_by_name}</span>
              )}
            </div>
          )}
          {order.notes && <div className="text-gray-400 mt-1">Notes: {order.notes}</div>}
        </div>

        <div className="grid gap-3">
          {lessons.map(({ booking, service }) => {
            const tz = booking.providers?.timezone;
            return (
              <div key={booking.id}>
              {booking.status === 'confirmed' && !cancelled && scheduled.length > 1 && (
                <button
                  type="button"
                  className="float-right text-sm text-red-400 hover:underline"
                  onClick={() => setCancelBooking(booking)}
                >
                  Cancel this lesson
                </button>
              )}
                <div className="text-gray-400 text-xs uppercase tracking-wide mb-1">
                  Lesson{booking.status === 'cancelled' ? ' (cancelled)' : ''}
                </div>
                <div>{lessonLabel(service?.name ?? 'Lesson', booking.bike_types?.name)}</div>
                <div className="text-gray-300">{formatDateTime(booking.starts_at, tz)}</div>
                <div className="text-gray-300">
                  {booking.locations?.name ?? '—'} · {booking.providers?.name ?? '—'}
                </div>
                <div className="text-gray-400">
                  {booking.riders.length} {booking.riders.length === 1 ? 'rider' : 'riders'}
                  {booking.riders.length > 0 && `: ${booking.riders.map((r) => r.name).join(', ')}`}
                  {booking.package_purchase_item_id && <span className="text-gray-400"> · package session</span>}
                </div>
              </div>
            );
          })}
          {purchasesOf(order).map((item) => (
            <div key={item.id}>
              <div className="text-gray-400 text-xs uppercase tracking-wide mb-1">Service</div>
              <div>
                {item.quantity > 1 && `${item.quantity} × `}
                {item.services?.name ?? 'Service'}
              </div>
              <div className="text-gray-300">
                {item.providers?.name ?? '—'} · ${centsToDollars(item.unit_price_cents)} each
              </div>
            </div>
          ))}
          {order.legacy && <LegacyContents legacy={order.legacy} />}
          {order.event_registrations.map((reg, i) => (
            <div key={i}>
              <div className="text-gray-400 text-xs uppercase tracking-wide mb-1">Event</div>
              <div>{reg.events?.name ?? 'Event'}</div>
              {reg.events?.starts_at && <div className="text-gray-300">{formatDateTime(reg.events.starts_at, reg.events.organizations?.timezone)}</div>}
              <div className="text-gray-400">{reg.name}</div>
            </div>
          ))}
        </div>
      </div>

      {(order.payment_attempts.length > 0 || (order.payment_provider !== 'check' && order.payment_transaction_id)) && (
        <section className="mt-4 border-t border-white/10 pt-3" aria-label="Payments">
          <div className="text-gray-400 text-xs uppercase tracking-wide mb-2">Payments</div>
          {order.payment_attempts.length > 0 ? (
            <div className="grid gap-3">
              {[...order.payment_attempts]
                .sort((a, b) => a.created_at.localeCompare(b.created_at))
                .map((attempt) => (
                  <PaymentAttemptDetails key={attempt.id} attempt={attempt} />
                ))}
            </div>
          ) : (
            <p className="text-sm text-gray-400">
              Paid by card before payment records began · transaction {order.payment_transaction_id}
            </p>
          )}
        </section>
      )}

      {/* An imported order has no bookings and no coach, so only the check
          actions apply to it. One sentence is a better answer than four
          disabled buttons. */}
      {order.is_legacy && (
        <p className="mt-4 text-sm text-gray-400">
          Imported from the previous website. It was booked and delivered outside this system, so it can't be
          rescheduled, re-crewed or cancelled here — but its waivers count, and its riders are searchable.
          {order.payment_provider === 'check' && order.status === 'pending' &&
            ' It was still unpaid when imported: mark its check received once it has been paid.'}
        </p>
      )}

      {!cancelled && (
        <div className="flex flex-wrap gap-x-4 gap-y-2 mt-4 text-sm">
          {scheduled.length > 0 && !order.is_legacy && (
            <button
              type="button"
              className="text-brand-gold hover:underline"
              aria-expanded={panel === 'reschedule'}
              onClick={() => onOpenPanel(panel === 'reschedule' ? undefined : 'reschedule')}
            >
              Reschedule
            </button>
          )}
          {lessons.length > 0 && !order.is_legacy && (
            <>
              <Link
                to={`/manage-riders?order=${order.order_number}&email=${encodeURIComponent(customer?.email ?? '')}`}
                className="text-brand-gold hover:underline"
              >
                Manage riders
              </Link>
            </>
          )}
          {unpaidInvoice && order.invoice_token && (
            <button
              type="button"
              className="text-brand-gold hover:underline"
              aria-expanded={panel === 'invoice'}
              onClick={() => onOpenPanel(panel === 'invoice' ? undefined : 'invoice')}
            >
              {order.invoice_sent_at ? 'Send invoice again' : 'Send invoice'}
            </button>
          )}
          {linkable.length > 0 && !order.is_legacy && (
            <button
              type="button"
              className="text-brand-gold hover:underline"
              aria-expanded={panel === 'link_events'}
              onClick={() => onOpenPanel(panel === 'link_events' ? undefined : 'link_events')}
            >
              Link calendar events
            </button>
          )}
          {(order.payment_provider === 'check' || unpaidInvoice) && order.status === 'pending' && (
            <button
              type="button"
              className="text-brand-gold hover:underline"
              aria-expanded={panel === 'check'}
              onClick={() => onOpenPanel(panel === 'check' ? undefined : 'check')}
            >
              Mark check received
            </button>
          )}
          {order.payment_provider === 'check' && order.status === 'paid' && (
            <button
              type="button"
              className="text-gray-300 hover:underline"
              aria-expanded={panel === 'undo_check'}
              onClick={() => onOpenPanel(panel === 'undo_check' ? undefined : 'undo_check')}
            >
              Undo check received
            </button>
          )}
          {!order.is_legacy && (
            <button
              type="button"
              className="text-red-400 hover:underline"
              aria-expanded={panel === 'cancel'}
              onClick={() => onOpenPanel(panel === 'cancel' ? undefined : 'cancel')}
            >
              Cancel order
            </button>
          )}
        </div>
      )}

      {panel === 'reschedule' && scheduled[0] && (
        <ReschedulePanel
          order={order}
          booking={scheduled[0].booking}
          onClose={() => onOpenPanel(undefined)}
          onFinished={onFinished}
        />
      )}
      {panel === 'cancel' && <CancelPanel order={order} onClose={() => onOpenPanel(undefined)} onFinished={onFinished} />}
      {cancelBooking && (
        <CancelLessonPanel
          order={order}
          booking={cancelBooking}
          onClose={() => setCancelBooking(undefined)}
          onFinished={(message) => {
            setCancelBooking(undefined);
            onFinished(message);
          }}
        />
      )}
      {panel === 'invoice' && order.invoice_token && (
        <SendInvoicePanel
          order={{ ...order, invoice_token: order.invoice_token }}
          onClose={() => onOpenPanel(undefined)}
          onFinished={onFinished}
        />
      )}
      {panel === 'link_events' && (
        <LinkEventsPanel order={order} sessions={linkable} onClose={() => onOpenPanel(undefined)} onFinished={onFinished} />
      )}
      {panel === 'check' && <CheckReceivedPanel order={order} onClose={() => onOpenPanel(undefined)} onFinished={onFinished} />}
      {panel === 'undo_check' && <UndoCheckPanel order={order} onClose={() => onOpenPanel(undefined)} onFinished={onFinished} />}
    </article>
  );
}

function ReschedulePanel({
  order,
  booking,
  onClose,
  onFinished,
}: {
  order: Order;
  booking: Booking;
  onClose: () => void;
  onFinished: (message: string) => void;
}) {
  const timezone = booking.providers?.timezone;
  const [locations, setLocations] = useState<{ id: string; name: string }[]>([]);
  const [locationId, setLocationId] = useState(booking.location_id);
  const [viewMonth, setViewMonth] = useState(() => {
    const start = new Date(Math.max(Date.now(), new Date(booking.starts_at).getTime()));
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit' }).format(start).slice(0, 7);
  });
  const [monthDays, setMonthDays] = useState<{ date: string; hasAvailability: boolean }[]>([]);
  const [monthLoading, setMonthLoading] = useState(false);
  const [date, setDate] = useState('');
  const [slots, setSlots] = useState<Slot[]>();
  const [slot, setSlot] = useState<Slot>();
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  // Locations offered are the ones customers could book this lesson with
  // this coach on this bike type at — the same pairings the booking flow uses.
  useEffect(() => {
    Promise.all([
      supabase.from('locations').select('id, name').eq('status', 'visible').order('sort_order').order('name'),
      supabase.from('service_locations').select('location_id').eq('service_id', booking.service_id),
      supabase.from('provider_locations').select('location_id').eq('provider_id', booking.provider_id),
      supabase.from('bike_type_locations').select('location_id').eq('bike_type_id', booking.bike_type_id),
    ]).then(([all, serviceLinks, coachLinks, bikeLinks]) => {
      const forService = new Set((serviceLinks.data ?? []).map((r) => r.location_id));
      const forCoach = new Set((coachLinks.data ?? []).map((r) => r.location_id));
      const forBike = new Set((bikeLinks.data ?? []).map((r) => r.location_id));
      setLocations((all.data ?? []).filter((l) => forService.has(l.id) && forCoach.has(l.id) && forBike.has(l.id)));
    });
  }, [booking.service_id, booking.bike_type_id, booking.provider_id]);

  useEffect(() => {
    setMonthLoading(true);
    supabase.functions
      .invoke('get-month-availability', {
        body: {
          service_id: booking.service_id,
          provider_id: booking.provider_id,
          location_id: locationId,
          month: viewMonth,
          bike_type_id: booking.bike_type_id,
          exclude_booking_id: booking.id,
        },
      })
      .then(({ data }) => {
        setMonthDays(data?.days ?? []);
        setMonthLoading(false);
      });
  }, [booking.id, booking.service_id, booking.bike_type_id, booking.provider_id, locationId, viewMonth]);

  async function selectDate(newDate: string, forLocation = locationId) {
    setDate(newDate);
    setSlot(undefined);
    setSlots(undefined);
    const { data } = await supabase.functions.invoke('get-availability', {
      body: {
        service_id: booking.service_id,
        provider_id: booking.provider_id,
        date: newDate,
        location_id: forLocation,
        bike_type_id: booking.bike_type_id,
        exclude_booking_id: booking.id,
      },
    });
    setSlots(data?.slots ?? []);
  }

  function changeLocation(id: string) {
    setLocationId(id);
    if (date) selectDate(date, id);
  }

  async function save() {
    if (!slot) return;
    setSaving(true);
    setError(undefined);
    const { data, error: invokeError } = await supabase.functions.invoke('manage-orders', {
      body: { action: 'reschedule', order_id: order.id, booking_id: booking.id, starts_at: slot.start, location_id: slot.location_id, message },
    });
    setSaving(false);
    if (invokeError || data?.error) {
      setError(await errorOf(data, invokeError));
      if (date) selectDate(date);
      return;
    }
    const who = order.customers?.name ?? 'The customer';
    onFinished(
      `Order #${order.order_number} rescheduled to ${formatDateTime(slot.start, timezone)}. ${
        data.emailed ? `${who} was emailed the change.` : `The email to ${who} could not be sent — check the Audit Log.`
      }`,
    );
  }

  const currentTime = formatDateTime(booking.starts_at, timezone);

  return (
    <section className="mt-4 border-t border-white/10 pt-4" aria-label="Reschedule">
      <h3 className="font-medium mb-1">Reschedule</h3>
      <p className="text-sm text-gray-400 mb-4">Currently {currentTime} at {booking.locations?.name ?? '—'}.</p>

      <label className="grid gap-1 mb-4 max-w-sm text-sm">
        <span className="font-medium">Location</span>
        <select className="border rounded px-3 py-2" value={locationId} onChange={(e) => changeLocation(e.target.value)}>
          {locations.map((l) => (
            <option key={l.id} value={l.id}>
              {l.name}
            </option>
          ))}
        </select>
      </label>

      <div className="max-w-sm mb-4">
        <MonthCalendar
          month={viewMonth}
          onMonthChange={setViewMonth}
          days={monthDays}
          selectedDate={date}
          onSelectDate={(d) => selectDate(d)}
          loading={monthLoading}
        />
      </div>

      {date && slots === undefined && <p className="text-sm text-gray-400 mb-4">Loading times…</p>}
      {date && slots?.length === 0 && <p className="text-sm text-gray-400 mb-4">No available times that day.</p>}
      {slots && slots.length > 0 && (
        <div className="grid grid-cols-3 sm:grid-cols-4 gap-2 mb-4 max-w-md" role="group" aria-label="Available times">
          {slots.map((s) => (
            <button
              key={s.start}
              type="button"
              className={`border rounded p-2 text-sm ${
                slot?.start === s.start
                  ? 'bg-brand-gold text-brand-black border-brand-gold font-display font-extrabold'
                  : 'border-white/30 hover:border-brand-gold'
              }`}
              onClick={() => setSlot(s)}
            >
              {formatTime(s.start, timezone)}
            </button>
          ))}
        </div>
      )}

      <label className="grid gap-1 mb-4 text-sm">
        <span className="font-medium">Message to the customer (optional)</span>
        <textarea
          className="border rounded px-3 py-2 min-h-[4rem]"
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          placeholder="Included in the email about the new time"
        />
      </label>

      {error && <p className="text-sm text-red-400 mb-3" role="alert">{error}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={save} isDisabled={!slot || saving}>
          {saving ? 'Saving…' : slot ? `Move to ${formatDateTime(slot.start, timezone)}` : 'Pick a new time'}
        </Button>
        <button type="button" className="text-sm text-gray-400 hover:text-white" onClick={onClose}>
          Close
        </button>
      </div>
    </section>
  );
}

// One lesson on an order with several — e.g. one session of a package, or
// one of three lessons bought together. A package session's credit comes back
// by default so the customer can rebook it; forfeit it for a no-show.
function CancelLessonPanel({
  order,
  booking,
  onClose,
  onFinished,
}: {
  order: Order;
  booking: Booking;
  onClose: () => void;
  onFinished: (message: string) => void;
}) {
  const [message, setMessage] = useState('');
  const [forfeit, setForfeit] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const who = order.customers?.name ?? 'The customer';
  const isPackageSession = !!booking.package_purchase_item_id;
  const when = formatDateTime(booking.starts_at, booking.providers?.timezone);

  async function cancel() {
    setSaving(true);
    setError(undefined);
    const { data, error: invokeError } = await supabase.functions.invoke('manage-orders', {
      body: {
        action: 'cancel_booking',
        order_id: order.id,
        booking_id: booking.id,
        credit_forfeited: isPackageSession && forfeit,
        message,
      },
    });
    setSaving(false);
    if (invokeError || data?.error) {
      setError(await errorOf(data, invokeError));
      return;
    }
    onFinished(
      `Lesson on ${when} cancelled.${
        isPackageSession ? (forfeit ? ' The package session was used up.' : ' The session went back into their package.') : ''
      }${data.order_cancelled ? ` Order #${order.order_number} is now cancelled.` : ''} ${
        data.emailed ? `${who} was emailed.` : `The email to ${who} could not be sent — check the Audit Log.`
      }`,
    );
  }

  return (
    <section className="mt-4 border-t border-white/10 pt-4" aria-label="Cancel lesson">
      <h3 className="font-medium mb-1">Cancel the lesson on {when}?</h3>
      <p className="text-sm text-gray-400 mb-4">
        It comes off the calendar and {who} is emailed. The rest of order #{order.order_number} stays booked.
      </p>
      {isPackageSession && (
        <label className="flex items-start gap-2 text-sm mb-4">
          <input type="checkbox" className="mt-1" checked={forfeit} onChange={(e) => setForfeit(e.target.checked)} />
          <span>
            Use up the package session — for a no-show
            <span className="block text-xs text-gray-400">
              Leave this unticked and the session goes back into their package to rebook.
            </span>
          </span>
        </label>
      )}
      <label className="grid gap-1 mb-4 text-sm">
        <span className="font-medium">Message to the customer (optional)</span>
        <textarea
          className="border rounded px-3 py-2 min-h-[4rem]"
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          placeholder="Included in the cancellation email"
        />
      </label>
      {error && <p className="text-sm text-red-400 mb-3" role="alert">{error}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={cancel} isDisabled={saving}>
          {saving ? 'Cancelling…' : 'Cancel this lesson'}
        </Button>
        <button type="button" className="text-sm text-gray-400 hover:text-white" onClick={onClose}>
          Keep it booked
        </button>
      </div>
    </section>
  );
}

function CancelPanel({ order, onClose, onFinished }: { order: Order; onClose: () => void; onFinished: (message: string) => void }) {
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const who = order.customers?.name ?? 'The customer';

  async function cancel() {
    setSaving(true);
    setError(undefined);
    const { data, error: invokeError } = await supabase.functions.invoke('manage-orders', {
      body: { action: 'cancel', order_id: order.id, message },
    });
    setSaving(false);
    if (invokeError || data?.error) {
      setError(data?.error ?? invokeError?.message ?? 'Unknown error');
      return;
    }
    onFinished(
      `Order #${order.order_number} cancelled. ${
        data.emailed ? `${who} was emailed.` : `The email to ${who} could not be sent — check the Audit Log.`
      }`,
    );
  }

  return (
    <section className="mt-4 border-t border-white/10 pt-4" aria-label="Cancel order">
      <h3 className="font-medium mb-1">Cancel order #{order.order_number}?</h3>
      <p className="text-sm text-gray-400 mb-4">
        The lesson comes off the calendar and {who} is emailed that the order was cancelled. The order stays in
        the list as cancelled. No refund is issued automatically — refund the payment separately if one is owed.
      </p>
      <label className="grid gap-1 mb-4 text-sm">
        <span className="font-medium">Message to the customer (optional)</span>
        <textarea
          className="border rounded px-3 py-2 min-h-[4rem]"
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          placeholder="Included in the cancellation email"
        />
      </label>
      {error && <p className="text-sm text-red-400 mb-3" role="alert">{error}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={cancel} isDisabled={saving}>
          {saving ? 'Cancelling…' : 'Cancel order'}
        </Button>
        <button type="button" className="text-sm text-gray-400 hover:text-white" onClick={onClose}>
          Keep order
        </button>
      </div>
    </section>
  );
}

function CheckReceivedPanel({ order, onClose, onFinished }: { order: Order; onClose: () => void; onFinished: (message: string) => void }) {
  const [checkNumber, setCheckNumber] = useState('');
  const [amount, setAmount] = useState(centsToDollars(order.total_cents));
  const [receivedOn, setReceivedOn] = useState(todayLocal());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  // A blank amount means the order total.
  const amountCents = amount.trim() === '' ? order.total_cents : dollarsToCents(amount);
  const differs = amountCents !== null && amountCents !== order.total_cents;

  async function save() {
    if (amountCents === null) {
      setError('Enter the check amount in dollars and cents, like 349.00.');
      return;
    }
    if (!receivedOn) {
      setError('Enter the day the check was received.');
      return;
    }
    setSaving(true);
    setError(undefined);
    const { data, error: invokeError } = await supabase.functions.invoke('manage-orders', {
      body: { action: 'record_check', order_id: order.id, check_number: checkNumber, amount_cents: amountCents, received_on: receivedOn },
    });
    setSaving(false);
    if (invokeError || data?.error) {
      setError(await errorOf(data, invokeError));
      return;
    }
    onFinished(
      `Order #${order.order_number} marked paid: check${checkNumber.trim() ? ` #${checkNumber.trim()}` : ''} for $${centsToDollars(
        amountCents,
      )} received ${formatDay(receivedOn)}.`,
    );
  }

  return (
    <section className="mt-4 border-t border-white/10 pt-4" aria-label="Mark check received">
      <h3 className="font-medium mb-1">Mark check received for order #{order.order_number}</h3>
      <p className="text-sm text-gray-400 mb-4">
        The order is marked Paid. The amount starts as the order total; change it only if the check was for a different
        amount. The customer isn't emailed.
      </p>
      <div className="grid gap-3 sm:grid-cols-3 mb-3 text-sm">
        <label className="grid gap-1 content-start">
          <span className="font-medium">Check number (optional)</span>
          <input className="border rounded px-3 py-2 min-w-0" value={checkNumber} onChange={(e) => setCheckNumber(e.target.value)} />
        </label>
        <label className="grid gap-1 content-start">
          <span className="font-medium">Amount (optional)</span>
          <input
            className="border rounded px-3 py-2 min-w-0"
            inputMode="decimal"
            value={amount}
            placeholder={centsToDollars(order.total_cents)}
            onChange={(e) => setAmount(e.target.value)}
          />
        </label>
        <label className="grid gap-1 content-start">
          <span className="font-medium">Received</span>
          <input
            type="date"
            className="border rounded px-3 py-2 min-w-0"
            value={receivedOn}
            max={todayLocal()}
            onChange={(e) => setReceivedOn(e.target.value)}
          />
        </label>
      </div>
      {differs && (
        <p className="text-sm text-amber-300 mb-3" role="note">
          This differs from the order total of ${centsToDollars(order.total_cents)}. Both amounts are shown on the order.
        </p>
      )}
      {error && (
        <p className="text-sm text-red-400 mb-3" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={save} isDisabled={saving}>
          {saving ? 'Saving…' : 'Mark as paid'}
        </Button>
        <button type="button" className="text-sm text-gray-400 hover:text-white" onClick={onClose}>
          Close
        </button>
      </div>
    </section>
  );
}

function UndoCheckPanel({ order, onClose, onFinished }: { order: Order; onClose: () => void; onFinished: (message: string) => void }) {
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  async function undo() {
    setSaving(true);
    setError(undefined);
    const { data, error: invokeError } = await supabase.functions.invoke('manage-orders', {
      body: { action: 'undo_check', order_id: order.id, message: reason },
    });
    setSaving(false);
    if (invokeError || data?.error) {
      setError(await errorOf(data, invokeError));
      return;
    }
    onFinished(`Order #${order.order_number} is unpaid again.`);
  }

  return (
    <section className="mt-4 border-t border-white/10 pt-4" aria-label="Undo check received">
      <h3 className="font-medium mb-1">Return order #{order.order_number} to unpaid?</h3>
      <p className="text-sm text-gray-400 mb-4">
        For a check that bounced or was recorded by mistake. The recorded check is removed (it stays in the Audit Log)
        and the order shows Unpaid again. The customer isn't emailed.
      </p>
      <label className="grid gap-1 mb-4 text-sm">
        <span className="font-medium">Reason (optional)</span>
        <textarea
          className="border rounded px-3 py-2 min-h-[4rem]"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Recorded in the Audit Log"
        />
      </label>
      {error && (
        <p className="text-sm text-red-400 mb-3" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={undo} isDisabled={saving}>
          {saving ? 'Saving…' : 'Return to unpaid'}
        </Button>
        <button type="button" className="text-sm text-gray-400 hover:text-white" onClick={onClose}>
          Keep as paid
        </button>
      </div>
    </section>
  );
}
