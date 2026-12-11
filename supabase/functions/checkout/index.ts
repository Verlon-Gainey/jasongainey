// checkout
//
// Buying a cart: several sessions of one lesson, a package, or a service
// that isn't scheduled (a Custom Painted Helmet). The cart holds one item;
// each session was scheduled separately in the booking flow. A service item
// — { kind: 'service', service_id, provider_id, quantity } — has no sessions
// or riders: it's priced and made by create_service_checkout (migration
// unscheduled_purchases), and the customer's notes go on the order.
//
// POST actions:
//   create  — { item: { kind: 'lesson', service_id } | { kind: 'package', package_id },
//              sessions: [{ service_id?, provider_id, location_id, bike_type_id, starts_at, ends_at,
//              riders: [...] }], buyer, billing?, notes?, accepted_documents,
//              payment_provider, coupon_code? }
//     accepted_documents: the form_versions ids of the pages the customer
//     agreed to (the organization's pages marked checkout_acceptance, such as
//     its Terms and Cancellation Policy). They must be the current versions:
//     somebody who read an older one is asked to read the new one first. They
//     are recorded against the order (order_accepted_documents).
//     Re-checks every session against the same availability rules customers
//     booked with, then creates the order, its lines and its sessions in one
//     transaction (create_lesson_checkout / create_package_checkout, which
//     also re-check price, access, package minimums and quantities).
//     Card: the order is unpaid and its sessions are held (pending_payment)
//     until confirm; the reply says what to charge. Check: everything is
//     confirmed now and the order stays unpaid until the check arrives, so
//     the emails and calendar events go out here.
//   confirm — { order_id, payment_provider, payment_transaction_id } after the
//     card was charged: the payment is matched to a real, approved, unused
//     charge for this order's organization and amount (payment_attempts), the
//     order becomes paid and its sessions confirmed, then emails and calendar
//     events go out. If anything fails the charge is reversed and the
//     checkout is marked failed, freeing the slots.
//   redeem  — { item_id, session: { provider_id, location_id, bike_type_id, starts_at, ends_at },
//     riders, buyer } schedules one session already paid for with a package
//     credit (migration 0032): no payment, its own $0 order, and the same
//     availability re-check. Only the account that bought the package can,
//     while it's active, has a credit left, and the session is before it
//     expires.
//     coupon_code: a coupon the customer entered (migration coupons). The
//     database prices it again; the order carries the discount. A coupon that
//     takes the order to $0 needs no payment: the order comes back paid and
//     is booked and announced here, like a check order.
//   quote   — { item, sessions, buyer, coupon_code } what the coupon takes off
//     this cart, for the checkout page: { code, description, subtotal_cents,
//     discount_cents, total_cents }, or why it can't be used. Nothing is held.
//   fees    — { item, sessions, buyer, coupon_code? } the organization's fees on
//     this cart (migration fee_rules): { fees: [{ name, amount_cents }] } the
//     ones every order pays, added when it's created, and card_fees:
//     [{ name, amount_cents, skips_debit }] the ones a card payment adds when
//     it's charged. The order's total from create includes the first; the
//     card charge's reply says the amount with the second. bin_lookup says
//     whether Authorize.net cards can be told apart (_shared/binLookup.ts):
//     without it, a fee that skips debit cards is never charged there.
//   card_funding — { bin } the first 6–8 digits of the card being typed in, so
//     an Authorize.net checkout can show which card fees this card pays:
//     { funding: 'credit' | 'debit' | 'prepaid' | 'unknown' }. authnet-charge
//     asks again; this is only the preview.
//   abandon — { order_id } the customer went back or the card was declined:
//     marks the checkout failed and frees its slots. The scheduled sweep does
//     the same for checkouts nobody finished. Neither touches an invoice
//     (migration provider_invoices), which confirm also pays: its sessions
//     stay booked while it's unpaid, and paying it sends only the receipt.
//
// A package purchase needs a signed-in customer: the credits belong to their
// account. Lessons can still be bought as a guest.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getAuthContext } from '../_shared/auth.ts';
import { recordAuditEvent } from '../_shared/audit.ts';
import { attachOrder, organizationFor, reservePayment } from '../_shared/paymentAttempts.ts';
import { reversePayment } from '../_shared/paymentReversal.ts';
import { addressOf, isAddress } from '../_shared/emailAddress.ts';
import { binLookupConfigured, lookupCardFunding, normalizeBin } from '../_shared/binLookup.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

// SQLSTATE for bookings_no_provider_overlap (migration 0032).
const OVERLAPPING_BOOKING = '23P01';

// Take the display name off every address a rider gave before anything is
// validated or stored, so "Jane <jane@x.com>" is accepted and kept as the
// address alone. parent_email counts: get-calendar's minorsOf matches a
// signed form's parent_email to find whose sessions a parent may see.
const normalizeRiders = (session: Session) => {
  for (const rider of session.riders ?? []) {
    rider.email = addressOf(rider.email);
    if (rider.parent_email) rider.parent_email = addressOf(rider.parent_email);
  }
};

interface Session {
  service_id?: string;
  provider_id: string;
  location_id: string;
  bike_type_id: string;
  starts_at: string;
  ends_at: string;
  riders: { name: string; email: string; phone?: string; is_minor?: boolean; parent_name?: string; parent_email?: string }[];
}

// Database messages (22023, P0002, 42501, 55000) are written for people.
// Orders are made by create_checkout, which adds the organization's fees
// that always apply to the create_* function's order.
function checkoutError(error: { code?: string; message: string }) {
  if (error.code === OVERLAPPING_BOOKING) {
    return jsonError('One of those times was just booked by someone else. Pick another time.', 409);
  }
  const status =
    error.code === 'P0002' ? 404 : error.code === '42501' ? 403 : error.code === '22023' || error.code === '55000' ? 400 : 500;
  return jsonError(error.message, status);
}

// The coach's local date, for the availability re-check.
const localDate = (iso: string, timeZone: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));

// Every session still has to pass the rules it was booked under: working
// hours, buffers, travel time, the coach's calendar and one location a day.
// Each session is checked against what's already saved plus the cart's other
// sessions, just as the booking flow offered it.
async function sessionsAvailable(sessions: Session[], serviceOf: (session: Session) => string) {
  for (const [index, session] of sessions.entries()) {
    const otherSessions = sessions
      .filter((_, other) => other !== index)
      .map((s) => ({ provider_id: s.provider_id, starts_at: s.starts_at, ends_at: s.ends_at, location_id: s.location_id }));
    const { data: coach } = await supabase.from('providers').select('timezone').eq('id', session.provider_id).maybeSingle();
    if (!coach) {
      return { error: `Session ${index + 1}'s coach is no longer available. Go back and pick another time.`, status: 409 };
    }
    const { data: availability, error } = await supabase.functions.invoke('get-availability', {
      body: {
        service_id: serviceOf(session),
        provider_id: session.provider_id,
        date: localDate(session.starts_at, coach.timezone),
        location_id: session.location_id,
        bike_type_id: session.bike_type_id,
        pending_sessions: otherSessions,
      },
    });
    if (error) return { error: "We couldn't check availability. Please try again.", status: 502 };
    const open = (availability?.slots ?? []).some(
      (slot: { start: string; location_id: string }) =>
        slot.location_id === session.location_id && new Date(slot.start).getTime() === new Date(session.starts_at).getTime(),
    );
    if (!open) {
      return {
        error: `Session ${index + 1} is no longer available at that time. Go back and pick another time.`,
        status: 409,
      };
    }
  }
  return null;
}

// A rider can't be in two lessons at once: not two sessions in this cart,
// and not a session here and a lesson they already have from an earlier
// order. Two coaches can teach at the same time and place, so different
// riders' lessons may overlap freely. A rider is their name and email
// together, since siblings often share a parent's email. A rider is only
// busy for the lesson itself; the buffer after it is the coach's.
const riderKey = (r: { name: string; email: string }) =>
  `${String(r.name ?? '').trim().toLowerCase()}|${String(r.email ?? '').trim().toLowerCase()}`;

async function riderDoubleBooked(sessions: Session[], serviceOf: (session: Session) => string) {
  const serviceIds = [...new Set(sessions.map(serviceOf))];
  const { data: services } = await supabase.from('services').select('id, duration_minutes').in('id', serviceIds);
  const duration = new Map((services ?? []).map((s) => [s.id, s.duration_minutes as number]));
  const lessons = sessions.map((session) => {
    const start = new Date(session.starts_at);
    const minutes = duration.get(serviceOf(session));
    const end = minutes ? new Date(start.getTime() + minutes * 60_000) : new Date(session.ends_at);
    return { start, end, riders: new Map(session.riders.map((r) => [riderKey(r), r.name.trim()])) };
  });
  const overlaps = (a: { start: Date; end: Date }, b: { start: Date; end: Date }) => a.start < b.end && b.start < a.end;

  for (let a = 0; a < lessons.length; a++) {
    for (let b = a + 1; b < lessons.length; b++) {
      if (!overlaps(lessons[a], lessons[b])) continue;
      const shared = [...lessons[b].riders.keys()].find((key) => lessons[a].riders.has(key));
      if (shared) {
        return {
          error: `${lessons[b].riders.get(shared)} is in sessions ${a + 1} and ${b + 1}, which overlap. Go back and pick another time for one of them.`,
          status: 409,
        };
      }
    }
  }

  // Saved lessons that could overlap any session here, with their riders.
  const earliest = new Date(Math.min(...lessons.map((l) => l.start.getTime())));
  const latest = new Date(Math.max(...lessons.map((l) => l.end.getTime())));
  const { data: booked, error } = await supabase
    .from('bookings')
    .select('starts_at, ends_at, services(duration_minutes), riders(name, email)')
    // pending_payment: sessions held while a package checkout is charged.
    .in('status', ['confirmed', 'pending_payment'])
    .lt('starts_at', latest.toISOString())
    .gt('ends_at', earliest.toISOString());
  if (error) return { error: "We couldn't check your riders' other lessons. Please try again.", status: 502 };
  for (const booking of booked ?? []) {
    const start = new Date(booking.starts_at);
    const minutes = (booking as any).services?.duration_minutes as number | undefined;
    const saved = { start, end: minutes ? new Date(start.getTime() + minutes * 60_000) : new Date(booking.ends_at) };
    for (const [index, lesson] of lessons.entries()) {
      if (!overlaps(lesson, saved)) continue;
      const rider = ((booking as any).riders ?? []).find((r: { name: string; email: string }) =>
        lesson.riders.has(riderKey(r)),
      );
      if (rider) {
        const which = lessons.length > 1 ? `Session ${index + 1}` : 'This session';
        return {
          error: `${lesson.riders.get(riderKey(rider))} already has a lesson at that time. ${which} overlaps it. Pick another time.`,
          status: 409,
        };
      }
    }
  }
  return null;
}

// Confirmation email, rider forms emails and calendar events, once an order
// is really booked.
async function announce(orderId: string, bookingIds: string[]) {
  await supabase.functions.invoke('send-order-confirmation-email', { body: { order_id: orderId } });
  await supabase.functions.invoke('send-required-forms-email', { body: { order_id: orderId } });
  for (const bookingId of bookingIds) {
    await supabase.functions.invoke('sync-calendar-event', { body: { booking_id: bookingId } });
  }
}

async function auditPurchase(req: Request, orderId: string, summary: string, details: Record<string, unknown>) {
  const auth = await getAuthContext(req, supabase);
  const { data: order } = await supabase
    .from('orders')
    .select('status, total_cents, discount_cents, fee_cents, coupon_code, payment_provider, customers(name, email)')
    .eq('id', orderId)
    .maybeSingle();
  const customer = (order as any)?.customers;
  await recordAuditEvent(supabase, {
    event_type: 'purchase',
    summary,
    actor_user_id: auth.userId,
    actor_role: auth.role,
    actor_name: customer?.name ?? null,
    actor_email: customer?.email ?? null,
    order_id: orderId,
    details: {
      customer_name: customer?.name ?? null,
      customer_email: customer?.email ?? null,
      total_cents: order?.total_cents ?? null,
      payment_provider: order?.payment_provider ?? null,
      order_status: order?.status ?? null,
      ...(order?.coupon_code ? { coupon_code: order.coupon_code, discount_cents: order.discount_cents } : {}),
      ...(order?.fee_cents ? { fee_cents: order.fee_cents } : {}),
      ...details,
    },
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();
  if (req.method !== 'POST') return jsonError('Method not allowed', 405);

  const body = await req.json().catch(() => ({}));
  const auth = await getAuthContext(req, supabase);

  if (body.action === 'abandon') {
    if (!body.order_id) return jsonError('order_id is required', 400);
    const { data: released } = await supabase.rpc('fail_checkout', { p_order_id: body.order_id });
    return jsonSuccess({ released: released === true });
  }

  if (body.action === 'quote') {
    if (body.item?.kind === 'service' && !body.item?.provider_id) return jsonError('Choose who it is from.', 400);
    const { data: quote, error } = await supabase.rpc('checkout_coupon_quote', {
      p: { item: body.item ?? {}, sessions: body.sessions ?? [], buyer: body.buyer ?? {}, coupon_code: body.coupon_code ?? '' },
    });
    if (error) return checkoutError(error);
    return jsonSuccess({
      code: quote.code,
      description: quote.description,
      subtotal_cents: quote.subtotal_cents,
      discount_cents: quote.discount_cents,
      total_cents: quote.total_cents,
    });
  }

  if (body.action === 'fees') {
    if (body.item?.kind === 'service' && !body.item?.provider_id) return jsonError('Choose who it is from.', 400);
    const { data: fees, error } = await supabase.rpc('checkout_fee_quote', {
      p: { item: body.item ?? {}, sessions: body.sessions ?? [], buyer: body.buyer ?? {}, coupon_code: body.coupon_code ?? '' },
    });
    if (error) return checkoutError(error);
    return jsonSuccess({ fees: fees.fees ?? [], card_fees: fees.card_fees ?? [], bin_lookup: binLookupConfigured() });
  }

  if (body.action === 'card_funding') {
    if (!normalizeBin(body.bin)) return jsonError('bin must be the first 6 to 8 digits of the card number', 400);
    return jsonSuccess({ funding: await lookupCardFunding(supabase, body.bin) });
  }

  if (body.action === 'redeem') {
    if (!auth.userId) return jsonError('Sign in to schedule a package session.', 401);
    const session: Session = { ...(body.session ?? {}), riders: body.riders ?? [] };
    const buyer = body.buyer ?? {};
    if (!session.provider_id || !session.location_id || !session.bike_type_id || !session.starts_at || !session.ends_at) {
      return jsonError('Choose a coach, bike type, location and time.', 400);
    }
    normalizeRiders(session);
    const invalidRider = (session.riders ?? []).findIndex((r) => !String(r.name ?? '').trim() || !isAddress(r.email));
    if ((session.riders ?? []).length === 0 || invalidRider !== -1) {
      return jsonError('Every rider needs a name and a valid email address.', 400);
    }
    // The lesson comes from the credit, not the request.
    const { data: item } = await supabase
      .from('package_purchase_items')
      .select('service_id, package_purchases(profile_id)')
      .eq('id', body.item_id ?? '')
      .maybeSingle();
    if (!item || (item as any).package_purchases?.profile_id !== auth.userId) {
      return jsonError('Package not found.', 404);
    }

    const doubleBooked = await riderDoubleBooked([session], () => item.service_id);
    if (doubleBooked) return jsonError(doubleBooked.error, doubleBooked.status);
    const unavailable = await sessionsAvailable([session], () => item.service_id);
    if (unavailable) return jsonError(unavailable.error, unavailable.status);

    const { data: redeemed, error } = await supabase.rpc('redeem_package_credit', {
      p: {
        item_id: body.item_id,
        profile_id: auth.userId,
        buyer: { name: buyer.name, email: buyer.email, phone: buyer.phone ?? null },
        session,
      },
    });
    if (error) return checkoutError(error);

    await auditPurchase(req, redeemed.order_id, await purchaseSummary(redeemed.order_id), {
      purchase_type: 'package_credit',
      package_purchase_item_id: body.item_id,
      credits_left: redeemed.credits_left,
      booking_ids: [redeemed.booking_id],
    });
    await announce(redeemed.order_id, [redeemed.booking_id]);
    return jsonSuccess(redeemed);
  }

  if (body.action === 'confirm') {
    const { order_id, payment_provider, payment_transaction_id } = body;
    if (!order_id || !payment_provider || !payment_transaction_id) {
      return jsonError('order_id, payment_provider and payment_transaction_id are required', 400);
    }
    const { data: order } = await supabase
      .from('orders')
      .select('status, total_cents, invoice_token')
      .eq('id', order_id)
      .maybeSingle();
    if (!order) return jsonError('Checkout not found', 404);
    if (order.status !== 'pending') return jsonError('This checkout is no longer waiting for payment.', 409);

    // Only a real card payment the server recorded — approved, for this
    // organization and this amount, and not used by another order.
    const reserved = await reservePayment(supabase, {
      paymentType: payment_provider,
      transactionId: payment_transaction_id,
      organizationId: await organizationFor(supabase, { order_id }),
      amountCents: order.total_cents,
    });
    if ('error' in reserved) {
      await supabase.rpc('fail_checkout', { p_order_id: order_id });
      return jsonError(reserved.error, reserved.status);
    }

    const { data: confirmed, error } = await supabase.rpc('confirm_checkout', { p_order_id: order_id });
    if (error) {
      const reversal = await reversePayment(supabase, reserved.attemptId, 'booking_failed');
      const reversed = reversal.outcome === 'voided' || reversal.outcome === 'refunded';
      await supabase.rpc('fail_checkout', { p_order_id: order_id });
      return jsonError(
        `${error.message} ${reversed ? 'Your card payment was reversed.' : 'If your card was charged, contact us.'}`,
        400,
      );
    }
    // An invoice had no payment method until now; reservePayment has just
    // matched this one to a real charge of that type.
    await supabase
      .from('orders')
      .update({ payment_transaction_id, payment_provider })
      .eq('id', order_id);
    await attachOrder(supabase, reserved.attemptId, order_id);

    const bookingIds = (confirmed?.booking_ids ?? []) as string[];
    await auditPurchase(req, order_id, await purchaseSummary(order_id), {
      purchase_type: confirmed?.purchase_id ? 'package' : bookingIds.length ? 'lesson' : 'service',
      package_purchase_id: confirmed?.purchase_id ?? null,
      expires_at: confirmed?.expires_at ?? null,
      booking_ids: bookingIds,
    });
    if (order.invoice_token) {
      // An invoice's sessions were booked, put on the calendar and sent their
      // forms when it was made: paying it only needs the receipt.
      await supabase.functions.invoke('send-order-confirmation-email', { body: { order_id } });
    } else {
      await announce(order_id, bookingIds);
    }
    return jsonSuccess({ order_id, booking_ids: bookingIds, expires_at: confirmed?.expires_at ?? null });
  }

  // ---------- create ----------
  const item = body.item ?? {};
  const sessions: Session[] = Array.isArray(body.sessions) ? body.sessions : [];
  const buyer = body.buyer ?? {};
  buyer.email = addressOf(buyer.email);
  if (!String(buyer.name ?? '').trim() || !isAddress(buyer.email)) {
    return jsonError('Enter your name and a valid email address.', 400);
  }
  if (item.kind === 'service') return createServiceCheckout(req, body, buyer, auth);
  if (sessions.length === 0) return jsonError('Schedule at least one session.', 400);
  // Checked before the availability round-trips, which cost a request each.
  const { data: maxSessions } = await supabase.rpc('max_sessions_per_order');
  if (typeof maxSessions === 'number' && sessions.length > maxSessions) {
    return jsonError(`You can book at most ${maxSessions} sessions at a time.`, 400);
  }
  for (const [index, session] of sessions.entries()) {
    if (!session.provider_id || !session.location_id || !session.bike_type_id || !session.starts_at || !session.ends_at) {
      return jsonError(`Session ${index + 1} is missing its coach, bike type, location or time.`, 400);
    }
    normalizeRiders(session);
    const invalid = (session.riders ?? []).findIndex((r) => !String(r.name ?? '').trim() || !isAddress(r.email));
    if ((session.riders ?? []).length === 0 || invalid !== -1) {
      return jsonError(`Session ${index + 1}: every rider needs a name and a valid email address.`, 400);
    }
  }
  if (item.kind === 'package' && !auth.userId) {
    return jsonError('Sign in to buy a package.', 401);
  }

  // What the customer has to agree to is the selling organization's.
  const sellerId =
    item.kind === 'package'
      ? ((await supabase.from('packages').select('organization_id').eq('id', item.package_id ?? '').maybeSingle()).data
          ?.organization_id ?? null)
      : await organizationFor(supabase, { provider_id: sessions[0].provider_id });
  const accepted = await acceptedDocuments(sellerId, body.accepted_documents);
  if (typeof accepted === 'string') return jsonError(accepted, 409);

  // Nothing is charged for a check order, so nothing upstream verified this
  // buyer may skip card payment — check the admin rules (migration 0033)
  // before anything is created.
  if (body.payment_provider === 'check') {
    const { data: allowed } = await supabase.rpc(
      item.kind === 'package' ? 'check_payment_allowed_for_package' : 'check_payment_allowed',
      item.kind === 'package'
        ? { p_package_id: item.package_id, p_buyer_name: buyer.name, p_buyer_email: buyer.email }
        : {
            p_service_id: item.service_id,
            p_buyer_name: buyer.name,
            p_buyer_email: buyer.email,
            p_provider_id: sessions[0].provider_id,
          },
    );
    if (!allowed) return jsonError('Check payment is not available for this purchase', 403);
  }

  const serviceOf = (session: Session) => (item.kind === 'package' ? session.service_id! : item.service_id);
  const doubleBooked = await riderDoubleBooked(sessions, serviceOf);
  if (doubleBooked) return jsonError(doubleBooked.error, doubleBooked.status);
  const unavailable = await sessionsAvailable(sessions, serviceOf);
  if (unavailable) return jsonError(unavailable.error, unavailable.status);

  const payload = {
    profile_id: auth.role === 'customer' ? auth.userId : null,
    payment_provider: body.payment_provider,
    buyer: { name: buyer.name, email: buyer.email, phone: buyer.phone ?? null },
    billing: body.billing ?? {},
    notes: body.notes ?? null,
    coupon_code: String(body.coupon_code ?? '').trim() || null,
    sessions,
  };
  const { data: created, error } =
    item.kind === 'package'
      ? await supabase.rpc('create_checkout', {
          p_kind: 'package',
          p: { ...payload, profile_id: auth.userId, package_id: item.package_id },
        })
      : await supabase.rpc('create_checkout', { p_kind: 'lesson', p: { ...payload, service_id: item.service_id } });
  if (error) return checkoutError(error);

  if (accepted.length > 0) {
    const { error: acceptError } = await supabase
      .from('order_accepted_documents')
      .insert(accepted.map((form_version_id) => ({ order_id: created.order_id, form_version_id })));
    if (acceptError) console.error('Could not record the accepted documents:', acceptError.message);
  }

  // A check order is booked straight away and stays unpaid until the check
  // arrives, and one a coupon made free is paid already: either way its
  // emails and calendar events go out now.
  if (body.payment_provider === 'check' || created.paid) {
    const bookingIds = (created.booking_ids ?? []) as string[];
    await auditPurchase(req, created.order_id, await purchaseSummary(created.order_id), {
      purchase_type: item.kind,
      package_purchase_id: created.purchase_id ?? null,
      booking_ids: bookingIds,
    });
    await announce(created.order_id, bookingIds);
  }

  return jsonSuccess(created);
});

// A service that isn't scheduled: no sessions, riders or availability, just
// the provider who does it, how many, and the agreement and payment rules
// lessons follow.
async function createServiceCheckout(
  req: Request,
  body: any,
  buyer: { name: string; email: string; phone?: string },
  auth: { userId: string | null; role: string | null },
) {
  const item = body.item;
  if (!item.service_id || !item.provider_id) return jsonError('Choose what to order and who it is from.', 400);
  const sellerId = await organizationFor(supabase, { provider_id: item.provider_id });
  const accepted = await acceptedDocuments(sellerId, body.accepted_documents);
  if (typeof accepted === 'string') return jsonError(accepted, 409);

  if (body.payment_provider === 'check') {
    const { data: allowed } = await supabase.rpc('check_payment_allowed', {
      p_service_id: item.service_id,
      p_buyer_name: buyer.name,
      p_buyer_email: buyer.email,
      p_provider_id: item.provider_id,
    });
    if (!allowed) return jsonError('Check payment is not available for this purchase', 403);
  }

  const { data: created, error } = await supabase.rpc('create_checkout', {
    p_kind: 'service',
    p: {
      service_id: item.service_id,
      provider_id: item.provider_id,
      quantity: item.quantity ?? 1,
      profile_id: auth.role === 'customer' ? auth.userId : null,
      // Whoever is signed in, for an invitation-only service granted to
      // their account rather than to the billing name.
      account_id: auth.userId,
      payment_provider: body.payment_provider,
      buyer: { name: buyer.name, email: buyer.email, phone: buyer.phone ?? null },
      billing: body.billing ?? {},
      notes: body.notes ?? null,
      coupon_code: String(body.coupon_code ?? '').trim() || null,
    },
  });
  if (error) return checkoutError(error);

  if (accepted.length > 0) {
    const { error: acceptError } = await supabase
      .from('order_accepted_documents')
      .insert(accepted.map((form_version_id) => ({ order_id: created.order_id, form_version_id })));
    if (acceptError) console.error('Could not record the accepted documents:', acceptError.message);
  }

  // As for lessons: a check order or a free one is announced now; a card
  // order when its payment is confirmed.
  if (body.payment_provider === 'check' || created.paid) {
    await auditPurchase(req, created.order_id, await purchaseSummary(created.order_id), { purchase_type: 'service' });
    await announce(created.order_id, []);
  }
  return jsonSuccess(created);
}

// The pages the customer had to agree to, checked against what they were
// shown: every one of the organization's current checkout pages, by version.
// Returns their version ids, or why the customer has to look again.
async function acceptedDocuments(organizationId: string | null, shown: unknown): Promise<string[] | string> {
  if (!organizationId) return [];
  const { data: pages } = await supabase
    .from('current_form_texts')
    .select('form_version_id, form_name')
    .eq('organization_id', organizationId)
    .eq('placement', 'page')
    .eq('checkout_acceptance', true);
  const ids = new Set(Array.isArray(shown) ? shown.map(String) : []);
  const unseen = (pages ?? []).filter((p) => !ids.has(p.form_version_id));
  if (unseen.length > 0) {
    return `Please read and agree to the ${unseen.map((p) => p.form_name).join(' and ')}. ` +
      'If you already did, it has just been updated: reload the page to see the new version.';
  }
  return (pages ?? []).map((p) => p.form_version_id);
}

// "Pat Rider purchased 3 × MTB Private Lesson" / "… purchased the 3 pack".
async function purchaseSummary(orderId: string) {
  const { data } = await supabase
    .from('orders')
    .select('customers(name), payment_provider, package_purchases(package_name), order_items(quantity, services(name))')
    .eq('id', orderId)
    .maybeSingle();
  const who = (data as any)?.customers?.name ?? 'Someone';
  const packageName = (data as any)?.package_purchases?.package_name;
  if (packageName) return `${who} purchased the ${packageName} package`;
  if ((data as any)?.payment_provider === 'package_credit') {
    const lesson = ((data as any)?.order_items ?? [])[0]?.services?.name ?? 'a lesson';
    return `${who} scheduled ${lesson} with a package credit`;
  }
  // A lesson has a line per session; a service one line with its quantity.
  const lines = ((data as any)?.order_items ?? []).filter((i: any) => i.services?.name);
  const count = lines.reduce((total: number, i: any) => total + (i.quantity ?? 1), 0);
  const name = lines[0]?.services?.name ?? 'a lesson';
  return `${who} purchased ${count > 1 ? `${count} × ` : ''}${name}`;
}
