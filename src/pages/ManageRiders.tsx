import { FormEvent, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { supabase } from '../lib/supabaseClient';
import { getFunctionErrorMessage } from '../lib/functionError';
import { describeAppointment, formatDuration } from '../lib/bookingDetails';
import { Button } from '../components/ui/button';
import { addressOf, isAddress } from '../lib/emailAddress';
import CardFields, { CardFieldsHandle } from '../components/CardFields';
import StripeCardFields, { StripeCardFieldsHandle } from '../components/StripeCardFields';
import { loadOrganizationPayments, OrganizationPayments } from '../lib/paymentMethods';
import { loadSiteSettings } from '../lib/siteSettings';
import { lessonLabel } from '../lib/lessonLabel';

interface Rider {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  is_primary: boolean;
}

interface Booking {
  id: string;
  starts_at: string;
  providers: { name: string; timezone: string | null; organization_id: string | null } | null;
  locations: { name: string } | null;
  bike_types: { name: string } | null;
  riders: Rider[];
}

interface OrderItem {
  service_id: string;
  services: { name: string; max_riders: number; duration_minutes: number } | null;
  bookings: Booking[];
}

interface LookedUpOrder {
  id: string;
  order_number: number;
  order_items: OrderItem[];
}

/**
 * A rider somebody has asked to add beyond what the lesson takes. It is the
 * coach's call, so until they answer there is nothing to pay and nobody is
 * on the lesson.
 */
interface SeatRequest {
  id: string;
  booking_id: string;
  rider_name: string;
  rider_email: string;
  price_cents: number;
  status: 'pending' | 'approved' | 'declined' | 'paid';
  decline_reason: string | null;
}

interface RiderDraft {
  key: string;
  name: string;
  email: string;
  phone: string;
}

const inputClass = 'border border-white/30 rounded px-3 py-2 w-full min-w-0';

const toDraft = (r: Rider): RiderDraft => ({ key: r.id, name: r.name, email: r.email, phone: r.phone ?? '' });
const primaryDraftOf = (riders: Rider[]) => {
  const primary = riders.find((r) => r.is_primary);
  return primary ? toDraft(primary) : null;
};
const additionalDraftsOf = (riders: Rider[]) => riders.filter((r) => !r.is_primary).map(toDraft);
const signature = (drafts: (RiderDraft | null)[]) =>
  JSON.stringify(drafts.map((d) => d && [d.name.trim(), d.email.trim().toLowerCase(), d.phone.trim()]));
const isValid = (d: RiderDraft) => Boolean(d.name.trim()) && isAddress(d.email);

// Access requires BOTH the order number and the email address on that
// order — order number alone was never meant to be a security boundary
// (see decisions log in docs/schema-design.md). Admins and signed-in
// owners pass the manage-riders function's own check too.
//
// For each lesson on the order, Rider 1 (the primary rider) can be edited
// but not removed, and every other rider can be edited or removed, with new
// riders added up to the lesson's rider limit. Every rider needs a name and
// a valid email. New email addresses get the Required Forms email. Past
// lessons are read-only.
export default function ManageRiders() {
  // The order confirmation email links here with ?order=&email= filled in.
  const [params] = useSearchParams();
  const [orderNumber, setOrderNumber] = useState(params.get('order') ?? '');
  const [email, setEmail] = useState(params.get('email') ?? '');
  const [lookedUp, setLookedUp] = useState<{ orderNumber: string; email: string } | null>(null);
  const [order, setOrder] = useState<LookedUpOrder | null>(null);
  const [lookupError, setLookupError] = useState<string>();
  // Which lesson's riders are being worked on ('' = all collapsed).
  const [openBookingId, setOpenBookingId] = useState<string>();
  const [allowances, setAllowances] = useState<Record<string, number>>({});
  const [seatPrices, setSeatPrices] = useState<Record<string, number>>({});
  const [seatRequests, setSeatRequests] = useState<SeatRequest[]>([]);
  const [loading, setLoading] = useState(false);
  const autoLookupDone = useRef(false);

  async function lookup(orderValue = orderNumber, emailValue = email) {
    setLookupError(undefined);
    setLoading(true);
    const { data, error } = await supabase.functions.invoke(
      `manage-riders?order_number=${encodeURIComponent(orderValue.trim())}&email=${encodeURIComponent(emailValue.trim())}`,
      { method: 'GET' },
    );
    setLoading(false);
    if (error) {
      setOrder(null);
      setLookupError('Order not found. Check your order number and email address.');
    } else {
      setOrder(data.order);
      // How many riders each lesson may hold — its own limit plus any seat
      // already paid for — and what has been asked for on it.
      setAllowances(data.allowances ?? {});
      setSeatPrices(data.seat_prices ?? {});
      setSeatRequests(data.seat_requests ?? []);
      setOpenBookingId(undefined);
      setLookedUp({ orderNumber: orderValue.trim(), email: emailValue.trim() });
    }
  }

  // Arriving from the email link, look the order up straight away.
  useEffect(() => {
    if (autoLookupDone.current) return;
    autoLookupDone.current = true;
    const linkedOrder = params.get('order');
    const linkedEmail = params.get('email');
    if (linkedOrder && linkedEmail) lookup(linkedOrder, linkedEmail);
  }, []);

  function handleLookup(e: FormEvent) {
    e.preventDefault();
    if (orderNumber.trim() && email.trim()) lookup();
  }

  const bookings = (order?.order_items ?? []).flatMap((item) =>
    (item.bookings ?? []).map((booking) => ({ item, booking })),
  );

  return (
    <div className="max-w-3xl mx-auto px-6 py-16">
      <h1 className="text-3xl mb-2">Manage Riders</h1>
      <p className="text-brand-cream-muted mb-6">
        Update, add or remove the riders on your lesson. Enter your order number and the email
        address used at checkout.
      </p>

      <form onSubmit={handleLookup} className="grid gap-3 sm:grid-cols-[10rem_minmax(0,1fr)_auto] items-end mb-8">
        <label className="grid gap-1">
          <span className="text-sm font-bold">Order number</span>
          <input
            className={inputClass}
            inputMode="numeric"
            value={orderNumber}
            onChange={(e) => setOrderNumber(e.target.value)}
          />
        </label>
        <label className="grid gap-1">
          <span className="text-sm font-bold">Email address</span>
          <input
            type="email"
            className={inputClass}
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
        <Button type="submit" className="py-2.5" isDisabled={!orderNumber.trim() || !email.trim() || loading}>
          {loading ? 'Looking up…' : 'Look up order'}
        </Button>
      </form>

      {lookupError && (
        <p className="text-red-400 mb-6" role="alert">
          {lookupError}
        </p>
      )}

      {order && lookedUp && (
        <div className="space-y-6">
          <h2 className="text-2xl text-brand-gold">
            Order #{order.order_number}
            {bookings.length > 1 && (
              <span className="block text-sm font-sans text-brand-cream-muted">
                {bookings.length} lessons · open one at a time to add or change its riders
              </span>
            )}
          </h2>
          {bookings.map(({ item, booking }, index) => (
            <BookingRiders
              key={booking.id}
              item={item}
              booking={booking}
              // One lesson is open at a time: a package of five lessons with
              // 25 riders each is unreadable otherwise.
              open={(openBookingId ?? bookings[0]?.booking.id) === booking.id}
              collapsible={bookings.length > 1}
              position={index + 1}
              onToggle={() =>
                setOpenBookingId((current) =>
                  (current ?? bookings[0]?.booking.id) === booking.id ? '' : booking.id,
                )
              }
              orderNumber={lookedUp.orderNumber}
              email={lookedUp.email}
              allowance={allowances[booking.id] ?? item.services?.max_riders ?? 1}
              seatPriceCents={seatPrices[booking.id] ?? null}
              seatRequests={seatRequests.filter((r) => r.booking_id === booking.id)}
              onSeatRequested={(request) => setSeatRequests((prev) => [...prev, request])}
              // A paid seat changes the lesson itself — the rider is on it and
              // the limit has moved — so the order is read again rather than
              // patched in place.
              onSeatPaid={() => lookup(lookedUp.orderNumber, lookedUp.email)}
              otherLessons={bookings
                .filter((b) => b.booking.id !== booking.id && new Date(b.booking.starts_at).getTime() > Date.now())
                .map((b) => ({
                  id: b.booking.id,
                  name: lessonLabel(b.item.services?.name ?? 'Lesson', b.booking.bike_types?.name),
                  maxRiders: b.item.services?.max_riders ?? 1,
                }))}
              onCopied={(riders, bookingIds) =>
                setOrder((prev) =>
                  prev && {
                    ...prev,
                    order_items: prev.order_items.map((oi) => ({
                      ...oi,
                      bookings: oi.bookings.map((b) => (bookingIds.includes(b.id) ? { ...b, riders } : b)),
                    })),
                  },
                )
              }
              onSaved={(riders) =>
                setOrder((prev) =>
                  prev && {
                    ...prev,
                    order_items: prev.order_items.map((oi) => ({
                      ...oi,
                      bookings: oi.bookings.map((b) => (b.id === booking.id ? { ...b, riders } : b)),
                    })),
                  },
                )
              }
            />
          ))}
          {bookings.length === 0 && <p className="text-brand-cream-muted">This order has no lessons with riders to manage.</p>}
        </div>
      )}
    </div>
  );
}

function RiderFields({
  number,
  draft,
  onChange,
  onRemove,
}: {
  number: number;
  draft: RiderDraft;
  onChange: (field: keyof Omit<RiderDraft, 'key'>, value: string) => void;
  onRemove?: () => void;
}) {
  return (
    <fieldset className="border-t border-white/10 pt-3">
      <legend className="float-left w-full text-sm font-bold mb-2">
        Rider {number}
        {!onRemove && <span className="font-normal text-xs text-brand-cream-muted"> · can't be removed</span>}
      </legend>
      <div className="clear-left grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_9rem_4.5rem] items-end">
        <label className="grid gap-1">
          <span className="text-xs text-brand-cream-muted">Name *</span>
          <input className={inputClass} value={draft.name} onChange={(e) => onChange('name', e.target.value)} />
        </label>
        <label className="grid gap-1">
          <span className="text-xs text-brand-cream-muted">Email *</span>
          <input
            type="email"
            className={inputClass}
            value={draft.email}
            onChange={(e) => onChange('email', e.target.value)}
            onBlur={(e) => onChange('email', addressOf(e.target.value))}
          />
        </label>
        <label className="grid gap-1">
          <span className="text-xs text-brand-cream-muted">Phone</span>
          <input type="tel" className={inputClass} value={draft.phone} onChange={(e) => onChange('phone', e.target.value)} />
        </label>
        {onRemove ? (
          <button
            type="button"
            onClick={onRemove}
            className="text-sm text-brand-cream-muted hover:text-red-400 py-2 justify-self-start"
          >
            Remove
          </button>
        ) : (
          <span aria-hidden="true" />
        )}
      </div>
    </fieldset>
  );
}

/**
 * Paying for a seat the coach has approved.
 *
 * The same two card components checkout uses, and the same two endpoints: the
 * browser gets a transaction id, and the server decides whether it is real
 * and worth what the request says. Nothing is held until it is paid, which is
 * why this says so — an approved request is permission to buy a seat, not a
 * seat.
 */
function PaySeat({
  request,
  bookingId,
  organizationId,
  orderNumber,
  email,
  onPaid,
}: {
  request: SeatRequest;
  bookingId: string;
  organizationId: string | null;
  orderNumber: string;
  email: string;
  onPaid: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [payments, setPayments] = useState<OrganizationPayments>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const cardFieldsRef = useRef<CardFieldsHandle>(null);
  const stripeFieldsRef = useRef<StripeCardFieldsHandle>(null);

  useEffect(() => {
    if (open && organizationId) loadOrganizationPayments(organizationId).then(setPayments);
  }, [open, organizationId]);

  const price = `$${(request.price_cents / 100).toFixed(2)}`;

  async function pay() {
    setBusy(true);
    setError(undefined);
    try {
      const processor = payments?.card;
      if (!processor) throw new Error("Card payment isn't set up for this lesson's organization.");

      let paymentTransactionId: string;
      if (processor.type === 'stripe') {
        const { data: intent, error: intentError } = await supabase.functions.invoke('stripe-create-payment-intent', {
          body: {
            organization_id: organizationId,
            seat_request_id: request.id,
            amount_cents: request.price_cents,
            customer_email: email,
          },
        });
        if (intentError) throw intentError;
        const { paymentIntentId } = await stripeFieldsRef.current!.confirmPayment(intent.client_secret);
        paymentTransactionId = paymentIntentId;
      } else {
        const opaqueData = await cardFieldsRef.current!.tokenize();
        const { data: charge, error: chargeError } = await supabase.functions.invoke('authnet-charge', {
          body: {
            organization_id: organizationId,
            seat_request_id: request.id,
            amount_cents: request.price_cents,
            opaque_data: opaqueData,
            order_description: `${(await loadSiteSettings())?.site_name ?? ''}: extra rider for ${request.rider_name}`.replace(/^: /, ''),
            customer_email: email,
          },
        });
        if (chargeError) throw chargeError;
        paymentTransactionId = charge.transaction_id;
      }

      const { error: payError } = await supabase.functions.invoke('manage-riders', {
        body: {
          action: 'pay_seat',
          order_number: orderNumber,
          email,
          booking_id: bookingId,
          request_id: request.id,
          payment_transaction_id: paymentTransactionId,
          payment_provider: processor.type,
        },
      });
      if (payError) throw payError;
      onPaid();
    } catch (e: unknown) {
      setError(await getFunctionErrorMessage(e, "That payment didn't go through."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mb-3">
      <p className="text-brand-cream-muted">
        {request.rider_name} — approved by your coach. {price} confirms their seat; they aren't on the lesson until
        it's paid for.
      </p>
      {!open ? (
        <button type="button" onClick={() => setOpen(true)} className="text-brand-gold hover:underline">
          Pay {price}
        </button>
      ) : (
        <div className="mt-2 grid gap-2 max-w-md">
          {payments?.card?.type === 'stripe' ? (
            <StripeCardFields ref={stripeFieldsRef} publishableKey={payments.card.publishableKey} />
          ) : payments?.card?.type === 'authnet' ? (
            <CardFields
              ref={cardFieldsRef}
              apiLoginId={payments.card.apiLoginId}
              clientKey={payments.card.clientKey}
              environment={payments.card.environment}
            />
          ) : (
            <p className="text-brand-cream-muted">Loading payment…</p>
          )}
          <div className="flex items-center gap-3">
            <Button type="button" onClick={pay} disabled={busy || !payments?.card}>
              {busy ? 'Paying…' : `Pay ${price}`}
            </Button>
            <button type="button" className="text-brand-cream-muted hover:text-brand-gold" onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {error && <p className="text-red-400 mt-1">{error}</p>}
    </div>
  );
}

/**
 * One more rider than the lesson takes.
 *
 * Not a Buy button: the coach teaching the lesson decides whether another
 * rider works, and only once they have said yes is there anything to pay.
 * So this asks, shows what has already been asked, and says plainly what
 * happens next — a customer who thinks they have bought a seat and turns up
 * with somebody who has not got one is the failure worth designing out.
 */
function ExtraSeat({
  bookingId,
  orderNumber,
  email,
  requests,
  priceCents,
  organizationId,
  disabled,
  onRequested,
  onPaid,
}: {
  bookingId: string;
  orderNumber: string;
  email: string;
  requests: SeatRequest[];
  priceCents: number | null;
  organizationId: string | null;
  disabled: boolean;
  onRequested: (request: SeatRequest) => void;
  onPaid: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState({ name: '', email: '', phone: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const live = requests.filter((r) => r.status === 'pending' || r.status === 'approved');

  async function submit() {
    if (!draft.name.trim() || !isAddress(draft.email)) {
      setError('The extra rider needs a name and a valid email address.');
      return;
    }
    setBusy(true);
    setError(undefined);
    const { data, error: callError } = await supabase.functions.invoke('manage-riders', {
      body: {
        action: 'request_seat',
        order_number: orderNumber,
        email,
        booking_id: bookingId,
        rider: { name: draft.name.trim(), email: addressOf(draft.email), phone: draft.phone.trim() },
      },
    });
    setBusy(false);
    if (callError) {
      setError(await getFunctionErrorMessage(callError, "That request couldn't be sent."));
      return;
    }
    setOpen(false);
    setDraft({ name: '', email: '', phone: '' });
    onRequested(data.request as SeatRequest);
  }

  return (
    <div className="mb-5 text-sm">
      {requests.map((r) =>
        r.status === 'approved' ? (
          <PaySeat
            key={r.id}
            request={r}
            bookingId={bookingId}
            organizationId={organizationId}
            orderNumber={orderNumber}
            email={email}
            onPaid={onPaid}
          />
        ) : (
          <p key={r.id} className="mb-1 text-brand-cream-muted">
            {r.status === 'pending' && `${r.rider_name} — waiting on your coach. Nothing has been charged.`}
            {r.status === 'paid' && `${r.rider_name} — seat paid for. They're on the lesson.`}
            {r.status === 'declined' &&
              `${r.rider_name} — your coach couldn't fit them in${r.decline_reason ? `: ${r.decline_reason}` : '.'}`}
          </p>
        ),
      )}

      {disabled ? (
        <p className="text-brand-cream-muted">This lesson is at its rider limit.</p>
      ) : live.length > 0 ? null : open ? (
        <div className="grid gap-2 sm:grid-cols-3 mb-2">
          <input
            className={inputClass}
            placeholder="Rider name"
            value={draft.name}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          />
          <input
            className={inputClass}
            placeholder="Rider email"
            value={draft.email}
            onChange={(e) => setDraft({ ...draft, email: e.target.value })}
            onBlur={(e) => setDraft({ ...draft, email: addressOf(e.target.value) })}
          />
          <div className="flex gap-2">
            <input
              className={inputClass}
              placeholder="Rider phone"
              value={draft.phone}
              onChange={(e) => setDraft({ ...draft, phone: e.target.value })}
            />
            <Button type="button" onClick={submit} disabled={busy}>
              {busy ? 'Sending…' : 'Ask'}
            </Button>
          </div>
        </div>
      ) : (
        <button type="button" onClick={() => setOpen(true)} className="block text-brand-gold hover:underline">
          + Request additional rider
          {priceCents !== null && ` ($${(priceCents / 100).toFixed(2)})`}
        </button>
      )}

      {!disabled && live.length === 0 && (
        <p className="text-brand-cream-muted">
          This lesson is full. Your coach decides whether one more rider works — you'll be emailed either way, and
          the seat isn't charged for unless they approve it.
        </p>
      )}
      {error && <p className="text-red-400 mt-1">{error}</p>}
    </div>
  );
}

function BookingRiders({
  item,
  booking,
  orderNumber,
  email,
  open,
  collapsible,
  position,
  otherLessons,
  allowance,
  seatPriceCents,
  seatRequests,
  onToggle,
  onSaved,
  onCopied,
  onSeatRequested,
  onSeatPaid,
}: {
  item: OrderItem;
  booking: Booking;
  orderNumber: string;
  email: string;
  open: boolean;
  collapsible: boolean;
  position: number;
  otherLessons: { id: string; name: string; maxRiders: number }[];
  allowance: number;
  seatPriceCents: number | null;
  seatRequests: SeatRequest[];
  onToggle: () => void;
  onSaved: (riders: Rider[]) => void;
  onCopied: (riders: Rider[], bookingIds: string[]) => void;
  onSeatRequested: (request: SeatRequest) => void;
  onSeatPaid: () => void;
}) {
  // What the lesson takes today: its own limit plus any seat already bought
  // for it. The server enforces the same number.
  const maxRiders = allowance;
  const [primary, setPrimary] = useState<RiderDraft | null>(() => primaryDraftOf(booking.riders));
  const [others, setOthers] = useState<RiderDraft[]>(() => additionalDraftsOf(booking.riders));
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ kind: 'success' | 'error'; text: string }>();
  const nextKey = useRef(0);

  const isPast = new Date(booking.starts_at).getTime() <= Date.now();
  const appointment = describeAppointment(booking.starts_at, item.services?.duration_minutes, booking.providers?.timezone);
  const totalRiders = (primary ? 1 : 0) + others.length;
  const isDirty =
    signature([primary, ...others]) !== signature([primaryDraftOf(booking.riders), ...additionalDraftsOf(booking.riders)]);

  function updatePrimary(field: keyof Omit<RiderDraft, 'key'>, value: string) {
    setMessage(undefined);
    setPrimary((prev) => prev && { ...prev, [field]: value });
  }

  function updateOther(key: string, field: keyof Omit<RiderDraft, 'key'>, value: string) {
    setMessage(undefined);
    setOthers((prev) => prev.map((d) => (d.key === key ? { ...d, [field]: value } : d)));
  }

  function addRider() {
    setMessage(undefined);
    nextKey.current += 1;
    setOthers((prev) => [...prev, { key: `new-${nextKey.current}`, name: '', email: '', phone: '' }]);
  }

  function removeRider(key: string) {
    setMessage(undefined);
    setOthers((prev) => prev.filter((d) => d.key !== key));
  }

  // The same people at every lesson: saves this lesson, then puts the same
  // riders on the order's other lessons still to come. One that can't fit
  // them all (a smaller rider limit) is left alone and named.
  async function copyToOtherLessons() {
    const all = [...(primary ? [primary] : []), ...others];
    const invalid = all.findIndex((d) => !isValid(d));
    if (invalid !== -1) {
      setMessage({ kind: 'error', text: `Rider ${invalid + 1} needs a name and a valid email address.` });
      return;
    }
    const tooSmall = otherLessons.filter((l) => l.maxRiders < all.length);
    const targets = otherLessons.filter((l) => l.maxRiders >= all.length);
    if (
      !window.confirm(
        `Use these ${all.length} ${all.length === 1 ? 'rider' : 'riders'} for ${targets.length} other ${
          targets.length === 1 ? 'lesson' : 'lessons'
        } on this order? Their current riders are replaced.`,
      )
    ) {
      return;
    }
    setSaving(true);
    setMessage(undefined);
    const trimmed = (d: RiderDraft) => ({ name: d.name.trim(), email: d.email.trim(), phone: d.phone.trim() });
    if (isDirty) await save({ quiet: true });

    const copied: string[] = [];
    const failed: string[] = [];
    let savedRiders: Rider[] = [];
    for (const lesson of targets) {
      const { data, error } = await supabase.functions.invoke('manage-riders', {
        body: {
          order_number: orderNumber,
          email,
          booking_id: lesson.id,
          primary_rider: primary ? trimmed(primary) : null,
          riders: others.map(trimmed),
        },
      });
      if (error) failed.push(lesson.name);
      else {
        copied.push(lesson.id);
        savedRiders = data.riders as Rider[];
      }
    }
    setSaving(false);
    if (copied.length > 0) onCopied(savedRiders, copied);
    const notes = [
      copied.length > 0 ? `Riders copied to ${copied.length} other ${copied.length === 1 ? 'lesson' : 'lessons'}.` : null,
      tooSmall.length > 0 ? `${tooSmall.map((l) => l.name).join(', ')} can't hold that many riders.` : null,
      failed.length > 0 ? `${failed.join(', ')} couldn't be saved.` : null,
    ].filter(Boolean);
    setMessage({ kind: failed.length > 0 || copied.length === 0 ? 'error' : 'success', text: notes.join(' ') });
  }

  async function save({ quiet = false }: { quiet?: boolean } = {}) {
    const all = [...(primary ? [primary] : []), ...others];
    const invalid = all.findIndex((d) => !isValid(d));
    if (invalid !== -1) {
      setMessage({ kind: 'error', text: `Rider ${invalid + 1} needs a name and a valid email address.` });
      return;
    }
    setSaving(true);
    setMessage(undefined);
    const trimmed = (d: RiderDraft) => ({ name: d.name.trim(), email: d.email.trim(), phone: d.phone.trim() });
    const { data, error } = await supabase.functions.invoke('manage-riders', {
      body: {
        order_number: orderNumber,
        email,
        booking_id: booking.id,
        primary_rider: primary ? trimmed(primary) : null,
        riders: others.map(trimmed),
      },
    });
    setSaving(false);
    if (error) {
      setMessage({ kind: 'error', text: await getFunctionErrorMessage(error, "Couldn't save riders.") });
      return;
    }
    const savedRiders = data.riders as Rider[];
    onSaved(savedRiders);
    setPrimary(primaryDraftOf(savedRiders));
    setOthers(additionalDraftsOf(savedRiders));
    if (quiet) return;
    setMessage({
      kind: 'success',
      text:
        data.emailed > 0
          ? `Riders saved. ${data.emailed === 1 ? 'The new email address' : `The ${data.emailed} new email addresses`} will get the required forms link.`
          : 'Riders saved.',
    });
  }

  const title = item.services
    ? `${lessonLabel(item.services.name, booking.bike_types?.name)} – ${formatDuration(item.services.duration_minutes)}`
    : lessonLabel('Lesson', booking.bike_types?.name);
  const bodyId = `lesson-${booking.id}`;

  return (
    <section className="border-2 border-brand-gold rounded-2xl p-6">
      {collapsible ? (
        <h3>
          <button
            type="button"
            className="w-full text-left flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1"
            aria-expanded={open}
            aria-controls={bodyId}
            onClick={onToggle}
          >
            <span className="font-display font-extrabold text-xl text-brand-gold">
              Lesson {position}: {title}
            </span>
            <span className="text-sm text-brand-cream-muted">
              {appointment.date} · {totalRiders} of {maxRiders} {maxRiders === 1 ? 'rider' : 'riders'}
              {isDirty && <span className="text-brand-gold"> · unsaved changes</span>}
              <span aria-hidden="true"> {open ? '▾' : '▸'}</span>
            </span>
          </button>
        </h3>
      ) : (
        <h3 className="font-display font-extrabold text-xl text-brand-gold mb-2">{title}</h3>
      )}
      <div id={bodyId} hidden={collapsible && !open}>
      <div className={`text-sm space-y-0.5 mb-5 ${collapsible ? 'mt-4' : ''}`}>
        <p>
          <span className="font-bold">Date:</span> {appointment.date}
        </p>
        <p>
          <span className="font-bold">Time:</span> {appointment.time}
        </p>
        {booking.locations && (
          <p>
            <span className="font-bold">Location:</span> {booking.locations.name}
          </p>
        )}
        {booking.providers && (
          <p>
            <span className="font-bold">Coach:</span> {booking.providers.name}
          </p>
        )}
        <p className="text-brand-cream-muted pt-1">
          {totalRiders} of {maxRiders} {maxRiders === 1 ? 'rider' : 'riders'}
        </p>
      </div>

      {isPast ? (
        <>
          <p className="text-sm text-brand-cream-muted mb-4">
            This lesson has already started, so its riders can no longer be changed.
          </p>
          <ol className="text-sm space-y-2">
            {[...(primary ? [primary] : []), ...others].map((d, i) => (
              <li key={d.key}>
                <span className="font-bold">Rider {i + 1}:</span> {d.name}{' '}
                <span className="text-brand-cream-muted">{[d.email, d.phone].filter(Boolean).join(' · ')}</span>
              </li>
            ))}
          </ol>
        </>
      ) : (
        <>
          <div className="space-y-4 mb-4">
            {primary && <RiderFields number={1} draft={primary} onChange={updatePrimary} />}
            {others.map((d, i) => (
              <RiderFields
                key={d.key}
                number={i + 2}
                draft={d}
                onChange={(field, value) => updateOther(d.key, field, value)}
                onRemove={() => removeRider(d.key)}
              />
            ))}
          </div>

          {/* Room left: add a rider. Full: ask the coach for one more seat —
              which is a request, not a purchase, because the coach decides
              and nothing is charged until they say yes. */}
          {totalRiders < maxRiders ? (
            <button type="button" onClick={addRider} className="block text-sm text-brand-gold hover:underline mb-5">
              + Add rider
            </button>
          ) : (
            <ExtraSeat
              bookingId={booking.id}
              orderNumber={orderNumber}
              email={email}
              requests={seatRequests}
              priceCents={seatPriceCents}
              organizationId={booking.providers?.organization_id ?? null}
              disabled={isPast}
              onRequested={onSeatRequested}
              onPaid={onSeatPaid}
            />
          )}

          {message && (
            <p className={`text-sm mb-3 ${message.kind === 'success' ? 'text-green-400' : 'text-red-400'}`} role="status">
              {message.text}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={() => save()} isDisabled={!isDirty || saving}>
              {saving ? 'Saving…' : 'Save riders'}
            </Button>
            {otherLessons.length > 0 && (
              <button
                type="button"
                className="text-sm text-brand-gold hover:underline disabled:opacity-50"
                disabled={saving || totalRiders === 0}
                onClick={copyToOtherLessons}
              >
                Use these riders for the other {otherLessons.length === 1 ? 'lesson' : `${otherLessons.length} lessons`}
              </button>
            )}
          </div>
        </>
      )}
      </div>
    </section>
  );
}
