// manage-orders
//
// Backs the Orders screen. Coaches see and change only their own
// organization's orders; admins see and change every organization's.
// Organization comes from each booking's coach (and each event's
// organization); an order imported from the old website names its own.
//
// POST actions:
//   list        — orders in scope, newest first, each with its card payment
//                 attempts (payment_attempts) and its overall
//                 required-forms status (forms: complete, riders_total,
//                 riders_complete, declined — riders who answered an
//                 approve/decline form (such as the Social Media Consent)
//                 with decline, and declined_forms, which ones; null for
//                 cancelled or event-only orders)
//   reschedule  — move a lesson to a new time (and location). The new slot
//                 must pass the exact same availability rules customers book
//                 with: it's re-checked through get-availability, leaving
//                 out the booking being moved so it doesn't block itself.
//   cancel      — cancel the order: bookings and order marked cancelled
//                 (kept for history), calendar events removed. No refund is
//                 issued automatically.
//   cancel_booking — cancel ONE lesson on the order: { booking_id,
//                 credit_forfeited?, message? }. A package session's credit
//                 comes back by default so it can be rebooked; forfeit it
//                 instead for a no-show (migration 0032). The order itself is
//                 only marked cancelled once nothing is left booked on it.
//   record_check — a check arrived for an unpaid check order (or an unpaid
//                 invoice, which becomes a check order): optional
//                 check_number, amount_cents (the order total when left
//                 out) and received_on (YYYY-MM-DD, today when left out,
//                 never in the coach's future). The order becomes paid.
//   undo_check  — a recorded check bounced or was recorded by mistake: the
//                 record is removed and the order is unpaid again, with an
//                 optional reason (message).
// Every reschedule and cancellation emails the customer (with an optional
// message from the coach). Check payments don't email anyone. Every change
// is recorded in the audit log.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getStaffAccess, orderInScope, StaffAccess } from '../_shared/staffAccess.ts';
import { ConfigChange, getActorProfile, recordAuditEvent } from '../_shared/audit.ts';
import { declinedForms, formsYearReader, loadSignedForms, riderForms } from '../_shared/formsStatus.ts';
import { lessonLabel } from '../_shared/lessonLabel.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

// SQLSTATE for an exclusion constraint violation: bookings_no_provider_overlap
// (migration 0032), when the slot was taken after availability was checked.
const OVERLAPPING_BOOKING = '23P01';

const ORDER_SELECT = `id, order_number, created_at, paid_at, status, subtotal_cents, discount_cents, coupon_code, fee_cents, total_cents, payment_provider, payment_transaction_id, notes,
  invoice_token, invoice_sent_at,
  order_fees(name, amount_cents, position),
  imported_from, imported_organization_id, import_details,
  imported_organization:organizations!orders_imported_organization_id_fkey(id, name),
  riders!riders_order_id_fkey(name, email, is_primary, created_at),
  payment_attempts(id, created_at, payment_type, environment, amount_cents, status, transaction_id, auth_code,
    response_code, reason_code, message, avs_result, cvv_result, card_brand, card_last4,
    reversal_reason, reversal_transaction_id, reversed_at, reversal_error),
  check_payments(check_number, amount_cents, received_on, recorded_by_name, recorded_at),
  customers(name, email, phone),
  order_items(id, description, quantity, unit_price_cents, discount_cents, services(id, name, duration_minutes),
    providers!order_items_provider_id_fkey(id, name, organization_id, organizations(id, name)),
    bookings!bookings_order_item_id_fkey(id, starts_at, ends_at, status, provider_id, location_id, service_id, package_purchase_item_id,
      google_calendar_event_id,
      bike_type_id, bike_types(id, name),
      providers(id, name, timezone, organization_id, organizations(id, name)),
      locations(id, name),
      riders(name, email, is_primary, created_at))),
  event_registrations(name, email, events(name, starts_at, organization_id, organizations(id, name, timezone)))`;

/**
 * What an order imported from the old website carries instead of lessons:
 * who rode, what was bought, and how it was paid. It has no bookings, coach
 * or calendar, because none of that happened in this system, so the screen
 * shows this block and offers only the check actions.
 */
function importedDetail(o: any) {
  const d = o.import_details ?? {};
  return {
    organization_id: o.imported_organization_id,
    paid_at: o.paid_at,
    invoice_number: d.invoice_number ?? null,
    payment_method: d.payment_method_title ?? null,
    card: d.card_type && d.card_last4 ? `${d.card_type} ····${d.card_last4}` : null,
    coupons: d.coupons ?? [],
    riders: sortRiders(o.riders ?? []).map((r: any) => ({ name: r.name, email: r.email, is_primary: r.is_primary })),
    items: (o.order_items ?? []).map((i: any) => ({
      description: i.description ?? i.services?.name ?? 'Lesson',
      service_name: i.services?.name ?? null,
      quantity: i.quantity,
      total_cents: i.quantity * i.unit_price_cents,
    })),
  };
}

// "October 6, 2026 12:30 pm", in the coach's local time.
function formatDateTime(iso: string, timeZone: string) {
  const d = new Date(iso);
  const date = d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone });
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone }).toLowerCase();
  return `${date} ${time}`;
}

// YYYY-MM-DD of an instant in the coach's timezone.
function localDate(iso: string, timeZone: string) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

// "September 14, 2026" for a YYYY-MM-DD day.
function formatDay(day: string) {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

// The timezone an order's days are counted in: its first lesson's coach,
// else its event's or package's organization, else the site's. The database
// works it out (order_timezone), so the check's received day here and the
// paid_at record_check_payment derives from it are read the same way.
async function orderTimezone(orderId: string): Promise<string> {
  const { data, error } = await supabase.rpc('order_timezone', { p_order_id: orderId });
  if (error || !data) throw new Error(`Couldn't work out the order's timezone: ${error?.message ?? 'none'}`);
  return data as string;
}

function sortRiders(riders: any[]) {
  return [...(riders ?? [])].sort(
    (a, b) => Number(b.is_primary) - Number(a.is_primary) || String(a.created_at).localeCompare(String(b.created_at)),
  );
}

async function loadOrder(orderId: string) {
  const { data } = await supabase.from('orders').select(ORDER_SELECT).eq('id', orderId).maybeSingle();
  return data as any;
}

async function audit(
  staff: StaffAccess,
  order: any,
  action: 'rescheduled' | 'cancelled' | 'check_received' | 'check_undone',
  summary: string,
  details: Record<string, unknown>,
) {
  const actor = await getActorProfile(supabase, staff.userId);
  await recordAuditEvent(supabase, {
    event_type: 'order_change',
    summary,
    actor_user_id: staff.userId,
    actor_role: staff.role === 'service' ? null : staff.role,
    actor_name: actor.name,
    actor_email: actor.email,
    order_id: order.id,
    details: {
      action,
      order_number: order.order_number,
      customer_name: order.customers?.name ?? null,
      customer_email: order.customers?.email ?? null,
      ...details,
    },
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();
  if (req.method !== 'POST') return jsonError('Method not allowed', 405);

  const staff = await getStaffAccess(req, supabase);
  if (!staff || staff.role === 'service') return jsonError('Coach or admin access required', 403);

  const body = await req.json();

  if (body.action === 'list') {
    const { data, error } = await supabase.from('orders').select(ORDER_SELECT).order('created_at', { ascending: false });
    if (error) return jsonError(error.message, 500);
    const orders = (data ?? []).filter((o: any) => orderInScope(o, staff)) as any[];

    // Imported WooCommerce orders are orders like any other, in the same list
    // so nobody has to know which system sold a lesson to find it. They carry
    // no bookings, so the screen shows what they do carry instead.
    for (const o of orders) {
      if (o.imported_from) {
        o.is_legacy = true;
        o.legacy = importedDetail(o);
      }
    }

    // Overall forms status per order: complete only when every rider on
    // every scheduled lesson has signed both forms for that lesson's year.
    const formsYear = await formsYearReader(supabase);
    const years = [
      ...new Set(
        orders.flatMap((o) =>
          (o.order_items ?? []).flatMap((item: any) =>
            (item.bookings ?? []).map((b: any) => formsYear(b.starts_at, b.providers?.organization_id)),
          ),
        ),
      ),
    ] as number[];
    const { signed, error: formsError } = await loadSignedForms(supabase, years);

    for (const o of orders) {
      let lessons = 0;
      let ridersTotal = 0;
      let ridersComplete = 0;
      let declined = 0;
      const declinedNames = new Set<string>();
      for (const item of o.order_items ?? []) {
        for (const b of item.bookings ?? []) {
          b.riders = sortRiders(b.riders);
          if (b.status === 'cancelled') continue;
          lessons++;
          const year = formsYear(b.starts_at, b.providers?.organization_id);
          for (const r of b.riders) {
            ridersTotal++;
            const forms = riderForms(signed, r.name, r.email, year, b.providers?.organization_id, o.id);
            if (forms.every((f) => f.completed)) ridersComplete++;
            const names = declinedForms(forms);
            if (names.length) declined++;
            names.forEach((name) => declinedNames.add(name));
          }
        }
      }
      o.forms =
        formsError || lessons === 0
          ? null
          : {
              complete: ridersTotal > 0 && ridersComplete === ridersTotal,
              riders_total: ridersTotal,
              riders_complete: ridersComplete,
              declined,
              declined_forms: [...declinedNames],
            };
    }
    return jsonSuccess({ orders, role: staff.role });
  }

  if (!body.order_id) return jsonError('order_id is required', 400);
  const order = await loadOrder(body.order_id);
  if (!order || !orderInScope(order, staff)) return jsonError('Order not found', 404);
  const message: string | null = typeof body.message === 'string' && body.message.trim() ? body.message.trim() : null;

  // An imported order has no lessons to move or cancel, and was sold on the
  // old site: the only thing left to do with one is settle an open check.
  if (order.imported_from && !['record_check', 'undo_check'].includes(body.action)) {
    return jsonError('This order was imported from the previous website and can only have a check payment recorded here.', 409);
  }

  if (body.action === 'reschedule') {
    const { booking_id, starts_at, location_id } = body;
    if (!booking_id || !starts_at || !location_id) {
      return jsonError('booking_id, starts_at and location_id are required', 400);
    }
    if (order.status === 'cancelled') return jsonError('This order has been cancelled.', 409);

    let booking: any = null;
    let service: any = null;
    for (const item of order.order_items ?? []) {
      const match = (item.bookings ?? []).find((b: any) => b.id === booking_id);
      if (match) {
        booking = match;
        service = item.services;
      }
    }
    if (!booking) return jsonError('Order not found', 404);
    if (booking.status !== 'confirmed') return jsonError('Only a scheduled lesson can be rescheduled.', 409);

    const newStart = new Date(starts_at);
    if (Number.isNaN(newStart.getTime())) return jsonError('starts_at must be a valid time', 400);
    if (newStart.toISOString() === new Date(booking.starts_at).toISOString() && location_id === booking.location_id) {
      return jsonError('Choose a different time or location.', 400);
    }

    // Same rules as customer booking: ask get-availability for that day's
    // slots at that location, leaving this booking out.
    const timezone = booking.providers.timezone;
    const { data: availability, error: availabilityError } = await supabase.functions.invoke('get-availability', {
      body: {
        service_id: booking.service_id,
        provider_id: booking.provider_id,
        date: localDate(newStart.toISOString(), timezone),
        location_id,
        // Moving it keeps its bike: only locations teaching it on that bike.
        bike_type_id: booking.bike_type_id,
        exclude_booking_id: booking.id,
      },
    });
    if (availabilityError) return jsonError("Couldn't check availability. Try again.", 502);
    const slot = (availability?.slots ?? []).find(
      (s: any) => s.location_id === location_id && new Date(s.start).toISOString() === newStart.toISOString(),
    );
    if (!slot) return jsonError('That time is no longer available. Pick another time.', 409);

    const { data: newLocation } = await supabase.from('locations').select('name').eq('id', location_id).single();

    const { error: updateError } = await supabase
      .from('bookings')
      .update({ starts_at: slot.start, ends_at: slot.end, location_id })
      .eq('id', booking.id)
      .eq('status', 'confirmed');
    if (updateError) {
      if (updateError.code === OVERLAPPING_BOOKING) {
        return jsonError('That time was just booked. Pick another time.', 409);
      }
      return jsonError(updateError.message, 500);
    }

    const changes = [];
    if (new Date(booking.starts_at).toISOString() !== newStart.toISOString()) {
      changes.push({ field: 'Date/Time', from: formatDateTime(booking.starts_at, timezone), to: formatDateTime(slot.start, timezone) });
    }
    if (booking.location_id !== location_id) {
      changes.push({ field: 'Location', from: booking.locations?.name ?? null, to: newLocation?.name ?? null });
    }

    await supabase.functions.invoke('sync-calendar-event', { body: { booking_id: booking.id } });
    const { data: emailResult } = await supabase.functions.invoke('send-order-change-email', {
      body: { order_id: order.id, kind: 'updated', changes, message },
    });
    await audit(staff, order, 'rescheduled', `Order #${order.order_number} rescheduled for ${order.customers?.name ?? 'customer'}`, {
      booking_id: booking.id,
      service_name: service?.name ? lessonLabel(service.name, booking.bike_types?.name) : null,
      changes,
      message,
    });

    return jsonSuccess({ updated: true, changes, emailed: emailResult?.status === 'sent' });
  }

  if (body.action === 'cancel') {
    if (order.status === 'cancelled') return jsonError('This order is already cancelled.', 409);

    const bookingIds = (order.order_items ?? []).flatMap((item: any) =>
      (item.bookings ?? []).filter((b: any) => b.status === 'confirmed').map((b: any) => b.id),
    );
    if (bookingIds.length > 0) {
      const { error: bookingError } = await supabase.from('bookings').update({ status: 'cancelled' }).in('id', bookingIds);
      if (bookingError) return jsonError(bookingError.message, 500);
    }
    const { error: orderError } = await supabase.from('orders').update({ status: 'cancelled' }).eq('id', order.id);
    if (orderError) return jsonError(orderError.message, 500);

    for (const id of bookingIds) {
      await supabase.functions.invoke('sync-calendar-event', { body: { booking_id: id, remove: true } });
    }
    const { data: emailResult } = await supabase.functions.invoke('send-order-change-email', {
      body: { order_id: order.id, kind: 'cancelled', message },
    });
    await audit(staff, order, 'cancelled', `Order #${order.order_number} cancelled for ${order.customers?.name ?? 'customer'}`, {
      previous_status: order.status,
      booking_ids: bookingIds,
      message,
    });

    return jsonSuccess({ cancelled: true, emailed: emailResult?.status === 'sent' });
  }

  if (body.action === 'cancel_booking') {
    if (order.status === 'cancelled') return jsonError('This order has been cancelled.', 409);
    const booking = (order.order_items ?? [])
      .flatMap((item: any) => (item.bookings ?? []).map((b: any) => ({ booking: b, service: item.services })))
      .find((x: any) => x.booking.id === body.booking_id);
    if (!booking) return jsonError('Lesson not found on this order', 404);
    if (booking.booking.status !== 'confirmed') return jsonError('Only a scheduled lesson can be cancelled.', 409);

    const forfeited = body.credit_forfeited === true;
    const { error: cancelError } = await supabase
      .from('bookings')
      .update({ status: 'cancelled', credit_forfeited: forfeited })
      .eq('id', booking.booking.id)
      .eq('status', 'confirmed');
    if (cancelError) return jsonError(cancelError.message, 500);
    await supabase.functions.invoke('sync-calendar-event', { body: { booking_id: booking.booking.id, remove: true } });

    // Nothing left booked: the order is cancelled too, as a whole-order
    // cancellation would have done.
    const stillBooked = (order.order_items ?? []).flatMap((item: any) =>
      (item.bookings ?? []).filter((b: any) => b.status === 'confirmed' && b.id !== booking.booking.id),
    );
    if (stillBooked.length === 0) {
      await supabase.from('orders').update({ status: 'cancelled' }).eq('id', order.id);
    }

    const timezone = booking.booking.providers.timezone;
    const changes: ConfigChange[] = [
      {
        field: 'Cancelled lesson',
        from: `${lessonLabel(booking.service?.name ?? 'Lesson', booking.booking.bike_types?.name)} · ${formatDateTime(booking.booking.starts_at, timezone)}`,
        to: null,
      },
    ];
    const { data: emailResult } = await supabase.functions.invoke('send-order-change-email', {
      body: { order_id: order.id, kind: stillBooked.length === 0 ? 'cancelled' : 'updated', changes, message },
    });
    await audit(
      staff,
      order,
      'cancelled',
      `Lesson cancelled on order #${order.order_number} for ${order.customers?.name ?? 'customer'}`,
      {
        booking_id: booking.booking.id,
        service_name: booking.service?.name ? lessonLabel(booking.service.name, booking.booking.bike_types?.name) : null,
        starts_at: booking.booking.starts_at,
        package_credit: booking.booking.package_purchase_item_id ? (forfeited ? 'forfeited' : 'returned') : null,
        order_cancelled: stillBooked.length === 0,
        message,
      },
    );

    return jsonSuccess({
      cancelled: true,
      order_cancelled: stillBooked.length === 0,
      credit_forfeited: forfeited,
      emailed: emailResult?.status === 'sent',
    });
  }

  if (body.action === 'record_check') {
    // An unpaid invoice has no payment method yet: a check settles it too.
    const unpaidInvoice = !!order.invoice_token && !order.payment_provider;
    if (order.payment_provider !== 'check' && !unpaidInvoice) return jsonError("This order wasn't paid by check.", 409);
    if (order.status !== 'pending') return jsonError('Only an unpaid check order can be marked paid.', 409);

    const checkNumber =
      typeof body.check_number === 'string' && body.check_number.trim() ? body.check_number.trim().slice(0, 50) : null;
    const amountCents =
      body.amount_cents === undefined || body.amount_cents === null || body.amount_cents === ''
        ? order.total_cents
        : Number(body.amount_cents);
    if (!Number.isInteger(amountCents) || amountCents < 0) {
      return jsonError('Enter the check amount in dollars and cents, like 349.00.', 400);
    }

    let timezone: string;
    try {
      timezone = await orderTimezone(order.id);
    } catch (e) {
      return jsonError((e as Error).message, 500);
    }
    const today = localDate(new Date().toISOString(), timezone);
    // A day of leeway for a device whose timezone is ahead of the coach's.
    const latest = localDate(new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(), timezone);
    const receivedOn = body.received_on ? String(body.received_on) : today;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(receivedOn) || Number.isNaN(Date.parse(`${receivedOn}T00:00:00Z`))) {
      return jsonError('Enter the day the check was received.', 400);
    }
    if (receivedOn > latest) return jsonError("The received date can't be in the future.", 400);

    const actor = await getActorProfile(supabase, staff.userId);
    const { data: recorded, error: recordError } = await supabase.rpc('record_check_payment', {
      p_order_id: order.id,
      p_check_number: checkNumber,
      p_amount_cents: amountCents,
      p_received_on: receivedOn,
      p_recorded_by: staff.userId,
      p_recorded_by_name: actor.name,
    });
    if (recordError) return jsonError(recordError.message, recordError.code === '22023' ? 409 : 500);

    const differs = amountCents !== order.total_cents;
    const changes = [
      { field: 'Payment', from: 'Unpaid', to: 'Paid' },
      ...(checkNumber ? [{ field: 'Check number', from: null, to: checkNumber }] : []),
      { field: 'Check amount', from: null, to: `${money(amountCents)}${differs ? ` (order total ${money(order.total_cents)})` : ''}` },
      { field: 'Check received', from: null, to: formatDay(receivedOn) },
    ];
    await audit(
      staff,
      order,
      'check_received',
      `Check received for order #${order.order_number} from ${order.customers?.name ?? 'customer'}`,
      { changes, check_number: checkNumber, amount_cents: amountCents, order_total_cents: order.total_cents, received_on: receivedOn },
    );

    return jsonSuccess({ check_payment: recorded, amount_differs: differs });
  }

  if (body.action === 'undo_check') {
    if (order.payment_provider !== 'check' || order.status !== 'paid') {
      return jsonError('Only a paid check order can be returned to unpaid.', 409);
    }
    const { data: removed, error: undoError } = await supabase.rpc('undo_check_payment', { p_order_id: order.id });
    if (undoError) return jsonError(undoError.message, undoError.code === '22023' ? 409 : 500);

    const previous = removed?.order_id ? removed : null;
    const changes = [
      { field: 'Payment', from: 'Paid', to: 'Unpaid' },
      ...(previous
        ? [
            {
              field: 'Check removed',
              from: `${previous.check_number ? `#${previous.check_number} · ` : ''}${money(previous.amount_cents)} received ${formatDay(previous.received_on)}`,
              to: null,
            },
          ]
        : []),
    ];
    await audit(staff, order, 'check_undone', `Check payment undone for order #${order.order_number}`, {
      changes,
      previous_check: previous,
      message,
    });

    return jsonSuccess({ undone: true });
  }

  return jsonError('Unknown action', 400);
});
