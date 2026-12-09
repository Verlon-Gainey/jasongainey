// register-event
//
// New Edge Function (no direct WordPress equivalent — old system used a
// WooCommerce product with fixed stock as a capacity hack). Handles sign-up
// for the Events feature designed in /docs/schema-design.md §1: one-off,
// single price/capacity, no waiting list, same waiver/consent forms as
// lesson riders.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getAuthContext } from '../_shared/auth.ts';
import { recordAuditEvent } from '../_shared/audit.ts';
import { attachOrder, reservePayment } from '../_shared/paymentAttempts.ts';
import { reversePayment } from '../_shared/paymentReversal.ts';
import { addressOf, isAddress } from '../_shared/emailAddress.ts';
import { eventCouponQuote, type CouponQuote } from '../_shared/pricing.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

interface RegisterEventRequest {
  event_id: string;
  name: string;
  email: string;
  phone: string;
  is_minor: boolean;
  parent_name?: string;
  parent_email?: string;
  payment_transaction_id?: string; // none when a coupon makes it free
  payment_provider?: 'authnet' | 'stripe';
  amount_cents: number;
  coupon_code?: string; // migration coupons
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const body: RegisterEventRequest = await req.json();

  // quote: what a coupon takes off this event, for the event page. Nothing
  // is registered.
  if ((body as any).action === 'quote') {
    const quote = await eventCouponQuote(supabase, body.event_id, body.coupon_code ?? '', addressOf(body.email ?? ''));
    if ('error' in quote) return jsonError(quote.error, quote.status);
    return jsonSuccess({
      code: quote.code,
      description: quote.description,
      subtotal_cents: quote.subtotal_cents,
      discount_cents: quote.discount_cents,
      total_cents: quote.total_cents,
    });
  }

  // Nothing checked these before, and this function is reachable on its own
  // (verify_jwt = false), so whatever it was handed reached customers.email
  // and event_registrations.email. A display name is taken off rather than
  // refused; what is left has to be an address, since the confirmation and
  // required-forms emails go there and get-calendar matches on it.
  body.email = addressOf(body.email);
  if (body.parent_email) body.parent_email = addressOf(body.parent_email);
  if (!String(body.name ?? '').trim() || !isAddress(body.email)) {
    return jsonError('Enter your name and a valid email address.', 400);
  }

  const { data: event, error: eventErr } = await supabase
    .from('events')
    .select('id, name, kind, price_cents, status, organization_id, host_name')
    .eq('id', body.event_id)
    .single();
  if (eventErr || !event) return jsonError('Event not found', 404);
  // An external event is somebody else's: they take the entries and the
  // money, and there is no price here to charge. The database refuses the
  // registration too (enforce_event_capacity), but a caller deserves the
  // reason rather than a trigger's exception.
  if (event.kind === 'external') {
    return jsonError(
      `${event.host_name ?? 'The host'} runs sign-ups for this event, so it can't be booked here.`,
      409,
    );
  }
  if (event.status !== 'open') return jsonError('This event is not open for registration', 409);

  // A coupon is priced again here, never taken from the browser. Its limits
  // are enforced once more when the order is written (enforce_coupon_limits).
  let coupon: CouponQuote | null = null;
  if (body.coupon_code?.trim()) {
    const quote = await eventCouponQuote(supabase, event.id, body.coupon_code, body.email);
    if ('error' in quote) return jsonError(quote.error, quote.status);
    coupon = quote;
  }
  const subtotalCents = event.price_cents ?? 0;
  const totalCents = coupon ? coupon.total_cents : subtotalCents;
  const free = coupon !== null && totalCents === 0;

  // Only a real card payment the server recorded — approved, for this
  // event's organization and price, and not used by another order —
  // registers the rider. The transaction ID alone proves nothing. A coupon
  // that makes it free leaves nothing to pay.
  let attemptId: string | null = null;
  if (!free) {
    if (!body.payment_provider || !body.payment_transaction_id) return jsonError('Payment is required.', 400);
    const reserved = await reservePayment(supabase, {
      paymentType: body.payment_provider,
      transactionId: body.payment_transaction_id,
      organizationId: event.organization_id,
      amountCents: totalCents,
    });
    if ('error' in reserved) return jsonError(reserved.error, reserved.status);
    attemptId = reserved.attemptId;
  }
  // A failure from here on reverses the payment: the rider paid, but wasn't
  // registered.
  const fail = async (message: string, status: number) => {
    if (!attemptId) return jsonError(message, status);
    const reversal = await reversePayment(supabase, attemptId, 'booking_failed');
    const reversed = reversal.outcome === 'voided' || reversal.outcome === 'refunded';
    return jsonError(`${message} ${reversed ? 'Your card payment was reversed.' : 'If your card was charged, contact us.'}`, status);
  };

  const { data: customer, error: customerErr } = await supabase
    .from('customers')
    .insert({ name: body.name, email: body.email, phone: body.phone })
    .select()
    .single();
  if (customerErr) return fail(customerErr.message, 500);

  const { data: order, error: orderErr } = await supabase
    .from('orders')
    .insert({
      customer_id: customer.id,
      status: 'paid',
      paid_at: new Date().toISOString(),
      subtotal_cents: subtotalCents,
      discount_cents: coupon?.discount_cents ?? 0,
      total_cents: totalCents,
      payment_transaction_id: free ? null : body.payment_transaction_id,
      payment_provider: free ? 'coupon' : body.payment_provider,
      coupon_id: coupon?.coupon_id ?? null,
      coupon_code: coupon?.code ?? null,
      discount_reduces_commission: coupon?.reduces_commission ?? true,
    })
    .select()
    .single();
  if (orderErr) return fail(orderErr.message, 500);

  const { data: registration, error: regErr } = await supabase
    .from('event_registrations')
    .insert({
      event_id: body.event_id,
      order_id: order.id,
      name: body.name,
      email: body.email,
      phone: body.phone,
      is_minor: body.is_minor,
      parent_name: body.parent_name,
      parent_email: body.parent_email,
    })
    .select()
    .single();
  if (regErr) {
    // Nobody was registered, so the order is no sale and gives back any
    // coupon use it took.
    await supabase.from('orders').update({ status: 'failed' }).eq('id', order.id);
    return fail(regErr.message, 409); // likely capacity trigger
  }
  if (attemptId) await attachOrder(supabase, attemptId, order.id);

  // Admin audit log: an event registration is a purchase for one rider.
  const auth = await getAuthContext(req, supabase);
  await recordAuditEvent(supabase, {
    event_type: 'purchase',
    summary: `${body.name} purchased ${event.name} (1 rider)`,
    actor_user_id: auth.userId,
    actor_role: auth.role,
    actor_name: body.name,
    actor_email: body.email,
    order_id: order.id,
    details: {
      purchase_type: 'event',
      customer_name: body.name,
      customer_email: body.email,
      event_id: body.event_id,
      service_name: event.name,
      rider_count: 1,
      rider_names: [body.name],
      total_cents: totalCents,
      payment_provider: order.payment_provider,
      order_status: order.status,
      ...(coupon ? { coupon_code: coupon.code, discount_cents: coupon.discount_cents } : {}),
      registration_id: registration.id,
    },
  });

  await supabase.functions.invoke('send-order-confirmation-email', {
    body: { order_id: order.id },
  });
  await supabase.functions.invoke('send-required-forms-email', {
    body: { event_registration_id: registration.id },
  });

  return jsonSuccess({ order_id: order.id, registration_id: registration.id });
});
