// manage-riders
//
// Replaces: [manage_riders] shortcode + rm_manage_riders_load / rm_save_riders
// AJAX handlers. Four ways in, checked in this order:
//   1. Admin (profiles.role = 'admin') — any order, no other check needed.
//   1b. Coach — any order whose lessons all belong to their organization.
//   2. Logged-in customer viewing an order linked to their own account
//      (orders.profile_id = auth.uid()) — no email re-entry needed, RLS-style
//      ownership check done explicitly here since this runs under the
//      service role, not the user's own session.
//   3. Guest — order number AND the email on that order must both match.
//      Order number alone is easily enumerable and was never intended as a
//      security boundary (see decisions log in docs/schema-design.md).
//
// All three failure paths return the same generic "order not found" so a
// wrong guess doesn't reveal which check failed.
//
// Saving: Rider 1 (the primary rider) can be edited but not removed; every
// other rider is replaced with the submitted list — in one transaction via
// save_booking_riders (migration 0017). Saves are checked first: the lesson
// must not have started, every rider needs a name and valid email, and the
// lesson's rider limit applies. Afterward the coach's calendar event is
// re-synced, and any email address that's new to the booking gets the
// Required Forms email. When a coach or admin changes the riders, the
// customer is also emailed what changed.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getAuthContext } from '../_shared/auth.ts';
import { getStaffAccess, StaffAccess } from '../_shared/staffAccess.ts';
import { getActorProfile, recordAuditEvent } from '../_shared/audit.ts';
import { sendEmail, escapeHtml } from '../_shared/email.ts';
import { attachOrder, reservePayment } from '../_shared/paymentAttempts.ts';
import { reversePayment } from '../_shared/paymentReversal.ts';
import { getSiteUrl } from '../_shared/siteUrl.ts';
import { lessonLabel } from '../_shared/lessonLabel.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const ORDER_NOT_FOUND = 'Order not found. Check your order number and email address.';
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface RiderInput {
  name?: string;
  email?: string;
  phone?: string | null;
  is_minor?: boolean;
  parent_name?: string | null;
  parent_email?: string | null;
  is_primary?: boolean;
}

const normalize = (r: RiderInput) => ({
  name: String(r.name ?? '').trim(),
  email: String(r.email ?? '').trim(),
  phone: String(r.phone ?? '').trim(),
  is_minor: Boolean(r.is_minor),
  parent_name: r.parent_name ?? null,
  parent_email: r.parent_email ?? null,
});

const isValidRider = (r: { name: string; email: string }) => Boolean(r.name) && EMAIL_PATTERN.test(r.email);

async function loadOrder(orderNumber: string) {
  return supabase
    .from('orders')
    .select(
      `id, order_number, profile_id, customers(id, name, email),
       order_items(service_id, services(name, max_riders, duration_minutes),
         bookings!bookings_order_item_id_fkey(id, starts_at, providers(id, name, email, timezone, organization_id), locations(name), bike_types(name),
           riders(id, name, email, phone, is_minor, parent_name, parent_email, is_primary, created_at)))`,
    )
    .eq('order_number', orderNumber)
    .single();
}

// Rider 1 (primary) first, then in the order riders were added.
function sortRiders(order: any) {
  for (const item of order.order_items ?? []) {
    for (const booking of item.bookings ?? []) {
      booking.riders = [...(booking.riders ?? [])].sort(
        (a: any, b: any) =>
          Number(b.is_primary) - Number(a.is_primary) || String(a.created_at).localeCompare(String(b.created_at)),
      );
    }
  }
  return order;
}

// Access here is scoped to the ORDER, not to a rider, and that is deliberate:
// whoever bought the lesson manages everyone on it.
//
// It is worth saying because it looks like an exception to the rule next door
// in get-calendar, which will not show one person another's sessions even
// when they share an email address. It isn't one. That rule is about identity
// — who a rider is — and this is about ownership: the buyer arranged and paid
// for the session. Ownership is the stronger claim, so a buyer sees every
// rider on their own order, and that holds however the two are related.
function isAuthorized(
  order: any,
  auth: { userId: string | null; role: string | null },
  email?: string,
  staff?: StaffAccess | null,
) {
  if (auth.role === 'admin') return true;
  if (staff?.role === 'provider') {
    const orgs = (order.order_items ?? []).flatMap((oi: any) => (oi.bookings ?? []).map((b: any) => b.providers?.organization_id));
    if (orgs.length > 0 && orgs.every((id: string) => id === staff.organizationId)) return true;
  }
  if (auth.userId && order.profile_id === auth.userId) return true;
  if (email) {
    const orderEmail = order.customers?.email?.toLowerCase().trim();
    return orderEmail === email.toLowerCase().trim();
  }
  return false;
}

/**
 * Asking the coach for one more rider than the lesson takes.
 *
 * Nothing is charged here and nobody is seated: the request goes to the coach
 * teaching the lesson, and only if they approve does the customer pay. The
 * database does the real checking — the lesson must be full, in the future,
 * and under the cap — so this validates the rider and lets
 * request_rider_seat speak for everything else.
 */
async function requestSeat(order: any, booking: any, orderItem: any, body: any) {
  const rider = normalize(body.rider ?? {});
  if (!isValidRider(rider)) {
    return jsonError('The extra rider needs a name and a valid email address.', 400);
  }

  const requester = {
    name: String(body.requested_by_name ?? order.customers?.name ?? rider.name).trim(),
    email: String(body.requested_by_email ?? order.customers?.email ?? rider.email).trim(),
  };

  const { data: request, error } = await supabase.rpc('request_rider_seat', {
    p_booking_id: booking.id,
    p_requester: requester,
    p_rider: rider,
  });
  if (error) return jsonError(error.message, error.code === 'P0002' ? 404 : 409);

  const lessonName = orderItem.services?.name
    ? lessonLabel(orderItem.services.name, booking.bike_types?.name)
    : 'a lesson';
  const when = new Date(booking.starts_at).toLocaleString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit',
    timeZone: booking.providers.timezone,
  });
  const price = `$${((request?.price_cents ?? 0) / 100).toFixed(2)}`;

  // The coach decides, so the coach is who gets told. One email, with enough
  // in it to answer without opening anything — and a link for when they want
  // to see the lesson before they do.
  if (booking.providers?.email) {
    const html =
      `<p>${escapeHtml(requester.name)} has asked to add a rider to ` +
      `<strong>${escapeHtml(lessonName)}</strong> on ${escapeHtml(when)}` +
      `${booking.locations?.name ? ` at ${escapeHtml(booking.locations.name)}` : ''}.</p>` +
      `<p>The extra rider is ${escapeHtml(rider.name)} (${escapeHtml(rider.email)}). ` +
      `The lesson is already full, so this would be one more than it takes. The seat would cost ${price}, ` +
      `and nothing is charged unless you approve it.</p>` +
      `<p><a href="${getSiteUrl()}/dashboard">Approve or decline on your dashboard</a></p>`;
    await sendEmail(supabase, {
      to: booking.providers.email,
      recipientName: booking.providers.name,
      subject: `Extra rider requested — ${lessonName}, ${when}`,
      html,
      text: html.replace(/<[^>]+>/g, ''),
      emailType: 'seat_request',
      label: 'Seat Request',
      orderId: order.id,
    });
  }

  await recordAuditEvent(supabase, {
    event_type: 'order_change',
    summary: `Extra rider requested for ${lessonName}`,
    order_id: order.id,
    details: {
      action: 'seat_requested',
      booking_id: booking.id,
      request_id: request?.id,
      rider_email: rider.email,
      price_cents: request?.price_cents,
    },
  });

  return jsonSuccess({ request });
}

/**
 * Paying for a seat the coach has already approved.
 *
 * The card has been taken by the browser through the same endpoints checkout
 * uses; what arrives here is a transaction id, and reservePayment is what
 * decides whether it is real, for this organization, for this amount, and not
 * already spent on something else. Nothing below trusts the amount the
 * browser sent — the price is the one quoted when the request was approved.
 *
 * Anything that fails after the money is reserved reverses it, because the
 * alternative is a customer charged for a seat nobody is sitting in.
 */
async function paySeat(order: any, booking: any, orderItem: any, body: any) {
  const requestId = body.request_id;
  if (!requestId) return jsonError('request_id is required', 400);

  const { data: request } = await supabase
    .from('rider_seat_requests')
    .select('id, booking_id, status, price_cents, rider_name, rider_email')
    .eq('id', requestId)
    .maybeSingle();
  // Belonging to THIS booking matters: the caller proved they own this order,
  // not somebody else's.
  if (!request || request.booking_id !== booking.id) return jsonError('Request not found.', 404);
  if (request.status === 'paid') return jsonError('That seat has already been paid for.', 409);
  if (request.status !== 'approved') return jsonError('That request has not been approved yet.', 409);

  const organizationId = booking.providers?.organization_id ?? null;
  const reserved = await reservePayment(supabase, {
    paymentType: body.payment_provider,
    transactionId: body.payment_transaction_id,
    organizationId,
    amountCents: request.price_cents,
  });
  if ('error' in reserved) return jsonError(reserved.error, reserved.status);

  const fail = async (message: string, status: number) => {
    const reversal = await reversePayment(supabase, reserved.attemptId, 'booking_failed');
    const reversed = reversal.outcome === 'voided' || reversal.outcome === 'refunded';
    return jsonError(
      `${message} ${reversed ? 'Your card payment was reversed.' : 'If your card was charged, contact us.'}`,
      status,
    );
  };

  // Its own order, not an addition to the one already paid: that order is
  // settled, and reopening a paid total to append to it would make every
  // report that has already counted it wrong.
  const { data: seatOrder, error: orderError } = await supabase
    .from('orders')
    .insert({
      customer_id: order.customers?.id ?? null,
      profile_id: order.profile_id ?? null,
      status: 'paid',
      subtotal_cents: request.price_cents,
      total_cents: request.price_cents,
      paid_at: new Date().toISOString(),
      payment_transaction_id: body.payment_transaction_id,
      payment_provider: body.payment_provider,
    })
    .select()
    .single();
  if (orderError) return fail(orderError.message, 500);

  // Buys the slot and seats the rider in one transaction, through the same
  // function the admin path uses.
  const { data: rider, error: seatError } = await supabase.rpc('pay_rider_seat_request', {
    p_request_id: requestId,
    p_order_id: seatOrder.id,
  });
  if (seatError) {
    await supabase.from('orders').delete().eq('id', seatOrder.id);
    return fail(seatError.message, 409);
  }
  await attachOrder(supabase, reserved.attemptId, seatOrder.id);

  // The lesson now has one more rider on it: the coach's calendar should say
  // so, and the new rider needs the forms every rider needs.
  await supabase.functions.invoke('sync-calendar-event', { body: { booking_id: booking.id } });
  await supabase.functions.invoke('send-order-confirmation-email', { body: { order_id: seatOrder.id } });
  await supabase.functions.invoke('send-required-forms-email', {
    body: { order_id: order.id, rider_emails: [String(request.rider_email).toLowerCase()] },
  });

  await recordAuditEvent(supabase, {
    event_type: 'purchase',
    summary: `${request.rider_name} bought a seat on ${orderItem.services?.name ? lessonLabel(orderItem.services.name, booking.bike_types?.name) : 'a lesson'}`,
    actor_name: request.rider_name,
    actor_email: request.rider_email,
    order_id: seatOrder.id,
    details: {
      purchase_type: 'rider_seat',
      request_id: requestId,
      booking_id: booking.id,
      extends_order_number: order.order_number,
      total_cents: request.price_cents,
      payment_provider: body.payment_provider,
    },
  });

  return jsonSuccess({ order_id: seatOrder.id, rider });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const auth = await getAuthContext(req, supabase);
  const staff = auth.role === 'provider' || auth.role === 'admin' ? await getStaffAccess(req, supabase) : null;

  if (req.method === 'GET') {
    const url = new URL(req.url);
    const orderNumber = url.searchParams.get('order_number');
    const email = url.searchParams.get('email') ?? undefined;

    if (!orderNumber) return jsonError('order_number is required', 400);
    if (!auth.userId && !email) return jsonError('email is required', 400);

    const { data: order, error } = await loadOrder(orderNumber);
    if (error || !order) return jsonError(ORDER_NOT_FOUND, 404);
    if (!isAuthorized(order, auth, email, staff)) return jsonError(ORDER_NOT_FOUND, 404);

    // What has been asked for on these lessons, so the page can show a
    // pending request rather than an "Add rider" button that would fail.
    const bookingIds = ((order as any).order_items ?? []).flatMap((oi: any) =>
      (oi.bookings ?? []).map((b: any) => b.id),
    );
    const { data: seatRequests } = bookingIds.length
      ? await supabase
          .from('rider_seat_requests')
          .select('id, booking_id, rider_name, rider_email, price_cents, status, decline_reason, created_at')
          .in('booking_id', bookingIds)
          .order('created_at')
      : { data: [] };

    // Per booking: how many riders it may hold (its own limit plus any seat
    // already paid for), and what one more seat would cost. Both come from
    // the database so the page shows the figure the customer will actually be
    // asked for, rather than working it out from the catalogue.
    const allowances: Record<string, number> = {};
    const seatPrices: Record<string, number> = {};
    for (const id of bookingIds) {
      const [{ data: allowance }, { data: price }] = await Promise.all([
        supabase.rpc('booking_rider_allowance', { p_booking_id: id }),
        supabase.rpc('booking_extra_rider_price_cents', { p_booking_id: id }),
      ]);
      allowances[id] = Number(allowance ?? 0);
      seatPrices[id] = Number(price ?? 0);
    }

    return jsonSuccess({
      order: sortRiders(order),
      seat_requests: seatRequests ?? [],
      allowances,
      seat_prices: seatPrices,
    });
  }

  if (req.method === 'POST') {
    // primary_rider: Rider 1's details (optional — omitted leaves Rider 1
    // unchanged). riders: every other rider on the booking.
    const body = await req.json();
    const { order_number, email, booking_id, primary_rider, riders } = body;
    // 'save' (the default, and what the deployed page sends) replaces the
    // booking's riders. 'request_seat' asks the coach for one more.
    const action: 'save' | 'request_seat' | 'pay_seat' = body.action ?? 'save';

    if (!booking_id) return jsonError('booking_id is required', 400);
    if (action === 'save' && !Array.isArray(riders)) {
      return jsonError('booking_id and riders are required', 400);
    }
    if (!order_number) return jsonError('order_number is required', 400);

    const { data: order, error } = await loadOrder(order_number);
    if (error || !order) return jsonError(ORDER_NOT_FOUND, 404);
    if (!isAuthorized(order, auth, email, staff)) return jsonError(ORDER_NOT_FOUND, 404);

    const orderItem = (order as any).order_items?.find((oi: any) =>
      oi.bookings?.some((b: any) => b.id === booking_id),
    );
    if (!orderItem) return jsonError(ORDER_NOT_FOUND, 404);
    const booking = orderItem.bookings.find((b: any) => b.id === booking_id);

    if (new Date(booking.starts_at).getTime() <= Date.now()) {
      return jsonError("Riders can't be changed once the lesson has started.", 409);
    }

    if (action === 'request_seat') return requestSeat(order, booking, orderItem, body);
    if (action === 'pay_seat') return paySeat(order, booking, orderItem, body);

    const primary = primary_rider ? normalize(primary_rider) : null;
    if (primary && !isValidRider(primary)) {
      return jsonError('Rider 1 needs a name and a valid email address.', 400);
    }

    const additions = (riders as RiderInput[]).filter((r) => !r.is_primary).map(normalize);
    const invalidIndex = additions.findIndex((r) => !isValidRider(r));
    if (invalidIndex !== -1) {
      return jsonError(`Rider ${invalidIndex + 2} needs a name and a valid email address.`, 400);
    }

    // Not services.max_riders: a seat bought for this booking raises the
    // number, and save_booking_riders allows exactly this many.
    const { data: allowanceData } = await supabase.rpc('booking_rider_allowance', { p_booking_id: booking_id });
    const maxRiders = Number(allowanceData ?? orderItem.services?.max_riders ?? 1);
    if (1 + additions.length > maxRiders) {
      return jsonError(`This lesson allows up to ${maxRiders} ${maxRiders === 1 ? 'rider' : 'riders'}.`, 409);
    }

    const previousEmails = new Set((booking.riders ?? []).map((r: any) => String(r.email).toLowerCase().trim()));

    const { data: saved, error: saveErr } = await supabase.rpc('save_booking_riders', {
      p_booking_id: booking_id,
      p_primary: primary ? { name: primary.name, email: primary.email, phone: primary.phone } : null,
      p_additional: additions,
    });
    if (saveErr) return jsonError(saveErr.message, 409);

    await supabase.functions.invoke('sync-calendar-event', { body: { booking_id } });

    const submittedEmails = [...(primary ? [primary.email] : []), ...additions.map((r) => r.email)];
    const newRiderEmails = [...new Set(submittedEmails.map((e) => e.toLowerCase()).filter((e) => !previousEmails.has(e)))];
    if (newRiderEmails.length > 0) {
      await supabase.functions.invoke('send-required-forms-email', {
        body: { order_id: (order as any).id, rider_emails: newRiderEmails },
      });
    }

    // Staff changes are the customer's to hear about; a customer editing
    // their own riders already knows.
    if (staff) {
      const describe = (riders: any[]) =>
        [...riders]
          .sort((a, b) => Number(b.is_primary) - Number(a.is_primary) || String(a.created_at).localeCompare(String(b.created_at)))
          .map((r) => `${r.name} <${String(r.email).toLowerCase()}>`);
      const before = describe(booking.riders ?? []);
      const after = describe(saved ?? []);
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        const changes = [{ field: 'Riders', from: before, to: after }];
        await supabase.functions.invoke('send-order-change-email', {
          body: { order_id: (order as any).id, kind: 'updated', changes },
        });
        const actor = await getActorProfile(supabase, staff.userId);
        await recordAuditEvent(supabase, {
          event_type: 'order_change',
          summary: `Order #${(order as any).order_number} riders updated`,
          actor_user_id: staff.userId,
          actor_role: staff.role === 'service' ? null : staff.role,
          actor_name: actor.name,
          actor_email: actor.email,
          order_id: (order as any).id,
          details: { action: 'riders_updated', order_number: (order as any).order_number, booking_id, changes },
        });
      }
    }

    return jsonSuccess({ updated: true, riders: saved, emailed: newRiderEmails.length });
  }

  return jsonError('Method not allowed', 405);
});
