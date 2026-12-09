// create-booking
//
// Replaces: Amelia booking creation + WooCommerce order creation +
// the session-staged rider commit flow (rm_store_riders_in_session /
// rm_save_riders).
//
// Called after authnet-charge succeeds — or directly, with no charge, for
// a check payment. Creates the customer, order, order_item, booking, and
// all riders in one transaction (via an RPC so it's atomic — see
// supabase/migrations for `create_booking_tx`, TODO: add that migration
// once the checkout flow is finalized).
//
// The DB triggers (enforce_rider_rules) handle capacity + primary-rider
// logic automatically on insert — no need to duplicate that check here,
// but surface trigger errors as a friendly 409 rather than a raw 500. The
// database also refuses a booking that overlaps another of the coach's
// (bookings_no_provider_overlap, migration 0032) — the slot was taken between
// choosing it and paying — which is reported the same way.
//
// A signed-in customer's order is linked to their account (orders.profile_id).

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getAuthContext } from '../_shared/auth.ts';
import { recordAuditEvent } from '../_shared/audit.ts';
import { attachOrder, organizationFor, reservePayment } from '../_shared/paymentAttempts.ts';
import { reversePayment } from '../_shared/paymentReversal.ts';
import { addressOf, isAddress } from '../_shared/emailAddress.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

// SQLSTATE for an exclusion constraint violation: bookings_no_provider_overlap.
const OVERLAPPING_BOOKING = '23P01';

interface BillingDetails {
  first_name: string;
  last_name: string;
  company?: string;
  address_line1: string;
  address_line2?: string;
  city: string;
  state: string;
  postal_code: string;
  country: string;
  phone?: string;
  email?: string;
}

interface CreateBookingRequest {
  service_id: string;
  provider_id: string;
  location_id: string;
  bike_type_id: string;
  starts_at: string;
  ends_at: string;
  buyer: { name: string; email: string; phone: string };
  riders: Array<{
    name: string;
    email: string;
    phone: string;
    is_minor: boolean;
    parent_name?: string;
    parent_email?: string;
  }>;
  billing?: BillingDetails;
  notes?: string;
  terms_accepted: boolean;
  payment_transaction_id?: string; // Authorize.net transaction ID or Stripe PaymentIntent ID; absent for check
  payment_provider: 'authnet' | 'stripe' | 'check';
  total_cents: number;
}

// Whether the signed-in buyer may book an invitation-only lesson: admins, or
// customers matching one of its grants by name, email or both (migration
// 0034). Guests never can.
async function canBookRestrictedLesson(req: Request, serviceId: string) {
  const jwt = req.headers.get('Authorization')?.replace('Bearer ', '');
  if (!jwt) return false;
  const { data: userData } = await supabase.auth.getUser(jwt);
  const user = userData?.user;
  if (!user?.email) return false;
  const { data: profile } = await supabase.from('profiles').select('role, name').eq('id', user.id).maybeSingle();
  if (profile?.role === 'admin') return true;
  const { data: allowed } = await supabase.rpc('person_has_lesson_access', {
    p_name: user.user_metadata?.full_name ?? profile?.name ?? null,
    p_email: user.email,
    p_service_id: serviceId,
  });
  return allowed === true;
}

function billingColumns(billing?: BillingDetails) {
  if (!billing) return {};
  return {
    billing_first_name: billing.first_name,
    billing_last_name: billing.last_name,
    billing_company: billing.company || null,
    billing_address_line1: billing.address_line1,
    billing_address_line2: billing.address_line2 || null,
    billing_city: billing.city,
    billing_state: billing.state,
    billing_postal_code: billing.postal_code,
    billing_country: billing.country,
    billing_phone: billing.phone || null,
    billing_email: billing.email || null,
  };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const body: CreateBookingRequest = await req.json();

  if (!body.terms_accepted) {
    return jsonError('The terms and conditions must be accepted', 400);
  }

  // Every rider needs a name and a valid email (their required forms link
  // goes there) — the booking flow enforces this too; this is the backstop.
  if (!Array.isArray(body.riders) || body.riders.length === 0) {
    return jsonError('At least one rider is required', 400);
  }
  for (const rider of body.riders) {
    rider.email = addressOf(rider.email);
    if (rider.parent_email) rider.parent_email = addressOf(rider.parent_email);
  }
  const invalidRider = body.riders.findIndex((r) => !String(r.name ?? '').trim() || !isAddress(r.email));
  if (invalidRider !== -1) {
    return jsonError(`Rider ${invalidRider + 1} needs a name and a valid email address.`, 400);
  }
  // The buyer went unchecked: this function is reachable on its own
  // (verify_jwt = false), so whatever it was handed reached customers.email,
  // which get-calendar and the manage-riders link both match on.
  body.buyer = body.buyer ?? ({} as typeof body.buyer);
  body.buyer.email = addressOf(body.buyer.email);
  if (!String(body.buyer.name ?? '').trim() || !isAddress(body.buyer.email)) {
    return jsonError('Enter your name and a valid email address.', 400);
  }

  // An invitation-only lesson is only for signed-in customers who were
  // granted it — the booking flow never shows it to anyone else; this is the
  // backstop.
  const { data: bookedService } = await supabase
    .from('services')
    .select('restricted')
    .eq('id', body.service_id)
    .single();
  if (bookedService?.restricted && !(await canBookRestrictedLesson(req, body.service_id))) {
    return jsonError('This lesson is not available', 403);
  }

  // The price is the coach's organization's price for this lesson
  // (migration 0021) — never a client-supplied total. Card charges are
  // priced the same way (authnet-charge, stripe-create-payment-intent).
  const { data: lessonPrice, error: priceErr } = await supabase.rpc('lesson_price_cents', {
    p_service_id: body.service_id,
    p_provider_id: body.provider_id,
  });
  if (priceErr) return jsonError(priceErr.message, 500);
  if (lessonPrice === null) return jsonError("This lesson isn't available with this coach.", 409);
  const totalCents: number = lessonPrice;

  const isCheckPayment = body.payment_provider === 'check';
  // A card payment reserved for this order (payment_attempts, migration 0029).
  let paymentAttemptId: string | null = null;

  if (isCheckPayment) {
    // Nothing was charged, so nothing upstream verified this buyer may skip
    // card payment — re-check the admin allowlist (migration 0013) rather
    // than trusting the client's choice of payment method.
    const { data: allowed, error: allowedErr } = await supabase.rpc('check_payment_allowed', {
      p_service_id: body.service_id,
      p_buyer_name: body.buyer.name,
      p_buyer_email: body.buyer.email,
      p_provider_id: body.provider_id,
    });
    if (allowedErr) return jsonError(allowedErr.message, 500);
    if (!allowed) return jsonError('Check payment is not available for this booking', 403);

  } else {
    // Only a real card payment the server recorded — approved, for this
    // coach's organization and this price, and not used by another order —
    // books a paid lesson. The transaction ID alone proves nothing.
    const reserved = await reservePayment(supabase, {
      paymentType: body.payment_provider,
      transactionId: body.payment_transaction_id,
      organizationId: await organizationFor(supabase, { provider_id: body.provider_id }),
      amountCents: totalCents,
    });
    if ('error' in reserved) return jsonError(reserved.error, reserved.status);
    paymentAttemptId = reserved.attemptId;
  }

  // From here on, a failure reverses the reserved payment: the buyer paid, but
  // no order was made.
  const fail = async (message: string, status: number) => {
    if (!paymentAttemptId) return jsonError(message, status);
    const reversal = await reversePayment(supabase, paymentAttemptId, 'booking_failed');
    const reversed = reversal.outcome === 'voided' || reversal.outcome === 'refunded';
    return jsonError(`${message} ${reversed ? 'Your card payment was reversed.' : 'If your card was charged, contact us.'}`, status);
  };

  // TODO: re-validate availability server-side (call the same logic as
  // get-availability) immediately before insert, to close the race-condition
  // window between the customer picking a slot and completing checkout.

  const auth = await getAuthContext(req, supabase);

  const { data: customer, error: customerErr } = await supabase
    .from('customers')
    .insert({ name: body.buyer.name, email: body.buyer.email, phone: body.buyer.phone })
    .select()
    .single();
  if (customerErr) return fail(customerErr.message, 500);

  const { data: order, error: orderErr } = await supabase
    .from('orders')
    .insert({
      customer_id: customer.id,
      // Staff booking for someone else don't become the order's owner.
      profile_id: auth.role === 'customer' ? auth.userId : null,
      // Check orders are booked unpaid until the check arrives.
      status: isCheckPayment ? 'pending' : 'paid',
      paid_at: isCheckPayment ? null : new Date().toISOString(),
      subtotal_cents: totalCents,
      total_cents: totalCents,
      payment_transaction_id: body.payment_transaction_id ?? null,
      payment_provider: body.payment_provider,
      notes: body.notes?.trim() || null,
      terms_accepted_at: new Date().toISOString(),
      ...billingColumns(body.billing),
    })
    .select()
    .single();
  if (orderErr) return fail(orderErr.message, 500);

  const { data: orderItem, error: itemErr } = await supabase
    .from('order_items')
    .insert({
      order_id: order.id,
      service_id: body.service_id,
      // One lesson booked = one line item, regardless of rider count —
      // this is a flat group price (e.g. $349 for up to 3 riders), not a
      // per-rider price. Previously this used quantity = rider count and
      // unit_price = total / rider count, which assumed the opposite
      // (unit_price × quantity = total) and silently broke that identity
      // the moment more than one rider was added. Rider headcount is
      // already tracked properly via the riders table itself — it never
      // needed to also be encoded here.
      quantity: 1,
      unit_price_cents: totalCents,
    })
    .select()
    .single();
  if (itemErr) return fail(itemErr.message, 500);

  const { data: booking, error: bookingErr } = await supabase
    .from('bookings')
    .insert({
      order_item_id: orderItem.id,
      provider_id: body.provider_id,
      location_id: body.location_id,
      service_id: body.service_id,
      bike_type_id: body.bike_type_id,
      starts_at: body.starts_at,
      ends_at: body.ends_at,
    })
    .select()
    .single();
  if (bookingErr) {
    if (bookingErr.code === OVERLAPPING_BOOKING) {
      // Nothing was booked, so don't leave a paid order behind (its line goes with it).
      await supabase.from('orders').delete().eq('id', order.id);
      await supabase.from('customers').delete().eq('id', customer.id);
      return fail('That time was just booked by someone else. Pick another time.', 409);
    }
    return fail(bookingErr.message, 500);
  }

  const { data: riders, error: ridersErr } = await supabase
    .from('riders')
    .insert(body.riders.map((r) => ({ ...r, booking_id: booking.id })))
    .select();
  if (ridersErr) {
    // Likely a capacity or trigger error — surface as 409, not 500
    return fail(ridersErr.message, 409);
  }
  await attachOrder(supabase, paymentAttemptId, order.id);

  // Admin audit log: the purchase, with who bought what for how many riders.
  // Signed-in buyers are linked to their account; guests have no actor id.
  const { data: serviceRow } = await supabase.from('services').select('name').eq('id', body.service_id).single();
  const serviceName = serviceRow?.name ?? 'Lesson';
  const riderCount = riders?.length ?? body.riders.length;
  await recordAuditEvent(supabase, {
    event_type: 'purchase',
    summary: `${body.buyer.name} purchased ${serviceName} (${riderCount} ${riderCount === 1 ? 'rider' : 'riders'})`,
    actor_user_id: auth.userId,
    actor_role: auth.role,
    actor_name: body.buyer.name,
    actor_email: body.buyer.email,
    order_id: order.id,
    details: {
      purchase_type: 'lesson',
      customer_name: body.buyer.name,
      customer_email: body.buyer.email,
      service_id: body.service_id,
      service_name: serviceName,
      rider_count: riderCount,
      rider_names: body.riders.map((r) => r.name),
      total_cents: totalCents,
      payment_provider: body.payment_provider,
      order_status: order.status,
      booking_id: booking.id,
      starts_at: body.starts_at,
    },
  });

  // Fire-and-forget: order confirmation to the purchaser, forms email per
  // rider, calendar event sync
  await supabase.functions.invoke('send-order-confirmation-email', {
    body: { order_id: order.id },
  });
  await supabase.functions.invoke('send-required-forms-email', {
    body: { order_id: order.id },
  });
  await supabase.functions.invoke('sync-calendar-event', {
    body: { booking_id: booking.id },
  });

  return jsonSuccess({ order_id: order.id, booking_id: booking.id, riders });
});
