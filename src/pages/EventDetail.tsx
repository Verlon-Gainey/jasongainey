import { useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { supabase } from '../lib/supabaseClient';
import { getFunctionErrorMessage } from '../lib/functionError';
import CardFields, { CardFieldsHandle } from '../components/CardFields';
import StripeCardFields, { StripeCardFieldsHandle } from '../components/StripeCardFields';
import { loadOrganizationPayments, OrganizationPayments } from '../lib/paymentMethods';
import { addressOf, isAddress } from '../lib/emailAddress';
import { loadSiteSettings, useContactEmail } from '../lib/siteSettings';

// The columns this page reads. An internal event is ours to sell; an
// external one is somebody else's, with their sign-up link instead of a
// price (the events_external_* constraints).
type EventRow = {
  id: string;
  name: string;
  description: string | null;
  starts_at: string;
  organization_id: string;
  status: 'open' | 'sold_out' | 'cancelled' | 'completed';
} & (
  | { kind: 'internal'; price_cents: number; host_name: null; host_url: null }
  | { kind: 'external'; price_cents: null; host_name: string; host_url: string | null }
);

// A coupon as the server priced it for this event (register-event, quote).
interface AppliedCoupon {
  code: string;
  description: string;
  subtotal_cents: number;
  discount_cents: number;
  total_cents: number;
}

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export default function EventDetail() {
  const { eventId } = useParams();
  const cardFieldsRef = useRef<CardFieldsHandle>(null);
  const stripeFieldsRef = useRef<StripeCardFieldsHandle>(null);
  const [event, setEvent] = useState<EventRow | null>(null);
  const [organizationName, setOrganizationName] = useState<string>();
  const contactEmail = useContactEmail(event?.organization_id);
  const [payments, setPayments] = useState<OrganizationPayments>();
  const [form, setForm] = useState({ name: '', email: '', phone: '', is_minor: false });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const [confirmed, setConfirmed] = useState(false);
  const [couponInput, setCouponInput] = useState('');
  const [coupon, setCoupon] = useState<AppliedCoupon>();
  const [couponError, setCouponError] = useState<string>();
  const [applyingCoupon, setApplyingCoupon] = useState(false);

  // Whether a coupon applies can depend on who is using it, so a different
  // email means applying it again.
  function setEmail(email: string) {
    if (coupon && email.trim().toLowerCase() !== form.email.trim().toLowerCase()) setCoupon(undefined);
    setForm({ ...form, email });
  }

  async function applyCoupon() {
    if (!event || !couponInput.trim()) return;
    setApplyingCoupon(true);
    setCouponError(undefined);
    try {
      const { data, error: quoteError } = await supabase.functions.invoke('register-event', {
        body: { action: 'quote', event_id: event.id, email: form.email, coupon_code: couponInput.trim() },
      });
      if (quoteError) throw quoteError;
      setCoupon(data as AppliedCoupon);
      setCouponInput('');
    } catch (e) {
      setCouponError(await getFunctionErrorMessage(e, "That coupon couldn't be applied"));
    } finally {
      setApplyingCoupon(false);
    }
  }

  useEffect(() => {
    supabase
      .from('events')
      .select('*')
      .eq('id', eventId)
      .single()
      .then(({ data }) => setEvent(data));
  }, [eventId]);

  useEffect(() => {
    // The event's organization: its name, and its turned-on card processor
    // with public keys only (migration 0019).
    if (!event?.organization_id) return;
    supabase
      .from('organizations_public')
      .select('name')
      .eq('id', event.organization_id)
      .single()
      .then(({ data }) => setOrganizationName(data?.name));
    loadOrganizationPayments(event.organization_id).then(setPayments);
  }, [event?.organization_id]);

  async function register() {
    if (!event) return;
    setSubmitting(true);
    setError(undefined);
    try {
      let paymentTransactionId: string | undefined;
      const processor = payments?.card;
      // What to charge: the server prices the coupon again and refuses a
      // different amount.
      const amountCents = coupon ? coupon.total_cents : event.price_cents;
      const couponCode = coupon?.code;
      if (amountCents === 0) {
        // The coupon covers it: nothing to charge.
      } else if (!processor) {
        throw new Error("Online payment isn't set up for this event yet.");
      } else if (processor.type === 'stripe') {
        const { data: intent, error: intentError } = await supabase.functions.invoke(
          'stripe-create-payment-intent',
          {
            body: {
              organization_id: event.organization_id,
              event_id: event.id,
              amount_cents: amountCents,
              customer_email: form.email,
              coupon_code: couponCode,
            },
          },
        );
        if (intentError) throw intentError;

        const { paymentIntentId } = await stripeFieldsRef.current!.confirmPayment(
          intent.client_secret,
        );
        paymentTransactionId = paymentIntentId;
      } else {
        const opaqueData = await cardFieldsRef.current!.tokenize();
        const { data: charge, error: chargeError } = await supabase.functions.invoke(
          'authnet-charge',
          {
            body: {
              organization_id: event.organization_id,
              event_id: event.id,
              amount_cents: amountCents,
              coupon_code: couponCode,
              opaque_data: opaqueData,
              order_description: `${(await loadSiteSettings())?.site_name ?? organizationName ?? ''} event: ${event.name}`.trim(),
              customer_email: form.email,
            },
          },
        );
        if (chargeError) throw chargeError;
        paymentTransactionId = charge.transaction_id;
      }

      const { error: regError } = await supabase.functions.invoke('register-event', {
        body: {
          event_id: eventId,
          ...form,
          payment_transaction_id: paymentTransactionId,
          payment_provider: paymentTransactionId ? processor?.type : undefined,
          amount_cents: amountCents,
          coupon_code: couponCode,
        },
      });
      if (regError) throw regError;

      setConfirmed(true);
    } catch (e: unknown) {
      setError(await getFunctionErrorMessage(e, 'Registration failed'));
    } finally {
      setSubmitting(false);
    }
  }

  if (!event) return null;

  if (confirmed) {
    return (
      <div className="max-w-xl mx-auto px-6 py-16 text-center">
        <h1 className="text-2xl font-semibold mb-4">You're registered!</h1>
        <p className="text-gray-600">Check your email for required forms.</p>
      </div>
    );
  }

  // Someone else's event: we are going, riders are welcome to come and find
  // us, but their sign-up and their money are the host's. There is nothing to
  // register for here, so nothing is offered — sending them to a payment form
  // for slots we do not control would be worse than sending them away.
  if (event.kind === 'external') {
    return (
      <div className="max-w-xl mx-auto px-6 py-16">
        <h1 className="text-2xl font-semibold mb-2">{event.name}</h1>
        <p className="text-gray-500 mb-6">
          {new Date(event.starts_at).toLocaleString()} · Hosted by {event.host_name}
        </p>
        {event.description && <p className="mb-6 whitespace-pre-line">{event.description}</p>}
        {event.status === 'cancelled' ? (
          <p className="text-red-600">This event has been cancelled.</p>
        ) : (
          <>
            <p className="mb-4">
              We'll be coaching at this event. {event.host_name} runs the sign-ups and takes the
              entries, so register with them rather than here.
            </p>
            {event.host_url && (
              <a
                className="inline-block border rounded px-4 py-2"
                href={event.host_url}
                target="_blank"
                rel="noreferrer noopener"
              >
                Sign up with {event.host_name}
              </a>
            )}
          </>
        )}
      </div>
    );
  }

  const card = payments?.card ?? null;
  const free = coupon !== undefined && coupon.total_cents === 0;

  return (
    <div className="max-w-xl mx-auto px-6 py-16">
      <h1 className="text-2xl font-semibold mb-2">{event.name}</h1>
      <p className="text-gray-500 mb-6">
        {new Date(event.starts_at).toLocaleString()} · {money(event.price_cents)}
      </p>

      {event.status === 'sold_out' ? (
        <p className="text-red-600">This event is sold out.</p>
      ) : (
        <div className="grid gap-4">
          <div className="grid gap-3">
            <input
              className="border rounded px-3 py-2"
              placeholder="Name"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
            <input
              className="border rounded px-3 py-2"
              placeholder="Email"
              value={form.email}
              onChange={(e) => setEmail(e.target.value)}
              onBlur={(e) => setEmail(addressOf(e.target.value))}
            />
            <input
              className="border rounded px-3 py-2"
              placeholder="Phone"
              value={form.phone}
              onChange={(e) => setForm({ ...form, phone: e.target.value })}
            />
          </div>

          {coupon ? (
            <div className="border rounded px-3 py-2 text-sm">
              <p>
                Coupon <strong>{coupon.code}</strong> ({coupon.description}): −{money(coupon.discount_cents)}{' '}
                <button type="button" className="underline" onClick={() => setCoupon(undefined)} disabled={submitting}>
                  Remove
                </button>
              </p>
              <p className="font-semibold">Total: {money(coupon.total_cents)}</p>
            </div>
          ) : (
            <div>
              <label htmlFor="event-coupon" className="text-sm block mb-1">
                Coupon code
              </label>
              <div className="flex gap-2">
                <input
                  id="event-coupon"
                  className="border rounded px-3 py-2 flex-1"
                  autoComplete="off"
                  value={couponInput}
                  onChange={(e) => {
                    setCouponInput(e.target.value);
                    setCouponError(undefined);
                  }}
                />
                <button
                  type="button"
                  className="border rounded px-4 disabled:opacity-50"
                  onClick={applyCoupon}
                  disabled={applyingCoupon || !couponInput.trim() || !isAddress(form.email)}
                  title={isAddress(form.email) ? undefined : 'Enter your email first'}
                >
                  {applyingCoupon ? 'Applying…' : 'Apply'}
                </button>
              </div>
              {couponError && <p className="text-red-600 text-sm mt-1">{couponError}</p>}
            </div>
          )}

          {free && <p className="text-sm">Your coupon covers the whole price, so there's nothing to pay.</p>}

          {organizationName && !free && (
            <p className="text-sm text-gray-500">
              You will see a payment to <strong>{organizationName}</strong> on your statement.
            </p>
          )}

          {payments && !card && !free && (
            <p className="text-sm" role="alert">
              Online payment isn't available for this event yet. Please contact us{contactEmail ? ` at ${contactEmail}` : ''} to register.
            </p>
          )}
          {!free && card?.type === 'stripe' && <StripeCardFields ref={stripeFieldsRef} publishableKey={card.publishableKey} />}
          {!free && card?.type === 'authnet' && (
            <CardFields ref={cardFieldsRef} environment={card.environment} apiLoginId={card.apiLoginId} clientKey={card.clientKey} />
          )}

          {form.email.trim() && !isAddress(form.email) && (
            <p className="text-red-600">Enter a valid email address.</p>
          )}
          {error && <p className="text-red-600">{error}</p>}
          <button
            className="px-6 py-3 bg-black text-white rounded disabled:opacity-50"
            disabled={submitting || !form.name.trim() || !isAddress(form.email) || (!card && !free)}
            onClick={register}
          >
            {submitting ? 'Processing…' : free ? 'Register' : 'Register & Pay'}
          </button>
        </div>
      )}
    </div>
  );
}
