// approve-booking
//
// A coach approving a lesson booked on a bike type restricted at its location
// (bike_type_locations.access, migration 20261113174256). The customer has
// already paid and the time is held; approving accepts the booking.
//
// POST { booking_id }
//
// Only the coach teaching the lesson can approve it, as with seat requests:
// whether the lesson can go ahead on that bike there is their call.
// approve_booking enforces that in the database too. An unknown booking,
// another coach's, and one that needs no approval all answer "not found", so
// ids reveal nothing.
//
// There is no decline here. A lesson that can't go ahead as booked is the
// conversation the checkout notice promised ("your coach will reach out"):
// the coach changes it, or cancels and refunds it, on the Orders screen.
//
// The customer is emailed that the lesson is approved.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getAuthContext } from '../_shared/auth.ts';
import { getStaffAccess } from '../_shared/staffAccess.ts';
import { recordAuditEvent } from '../_shared/audit.ts';
import { sendEmail, escapeHtml } from '../_shared/email.ts';
import { notifyProviders } from '../_shared/providerNotices.ts';
import { lessonLabel } from '../_shared/lessonLabel.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const NOT_FOUND = 'Booking not found.';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();
  if (req.method !== 'POST') return jsonError('POST only', 405);

  const auth = await getAuthContext(req, supabase);
  const staff = auth.role === 'provider' || auth.role === 'admin' ? await getStaffAccess(req, supabase) : null;
  if (!staff?.coachId) {
    return jsonError('Only the coach teaching this lesson can approve it.', 403);
  }

  const { booking_id } = await req.json();
  if (!booking_id || typeof booking_id !== 'string') return jsonError('booking_id is required', 400);

  const { data: booking, error: loadError } = await supabase
    .from('bookings')
    .select(
      `id, starts_at, provider_id, needs_provider_approval, services(name), bike_types(name), locations(name),
       providers(name, timezone, organization_id),
       order_items!bookings_order_item_id_fkey(orders(id, order_number, customers(name, email)))`,
    )
    .eq('id', booking_id)
    .maybeSingle();
  if (loadError || !booking) return jsonError(NOT_FOUND, 404);
  const b = booking as any;
  if (b.provider_id !== staff.coachId || !b.needs_provider_approval) return jsonError(NOT_FOUND, 404);

  const { error } = await supabase.rpc('approve_booking', { p_booking_id: booking_id, p_provider_id: staff.coachId });
  if (error) {
    return jsonError(error.code === 'P0002' ? NOT_FOUND : error.message, error.code === 'P0002' ? 404 : 409);
  }

  const lessonName = lessonLabel(b.services?.name ?? 'Lesson', b.bike_types?.name);
  const when = new Date(b.starts_at).toLocaleString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit',
    timeZone: b.providers?.timezone,
  });
  const order = b.order_items?.orders;
  const customer = order?.customers;
  const coachName = b.providers?.name ?? 'Your coach';

  let customerEmailStatus: 'sent' | 'failed' | null = null;
  if (customer?.email) {
    const html =
      `<p>${escapeHtml(coachName)} has approved <strong>${escapeHtml(lessonName)}</strong> on ${escapeHtml(when)}` +
      `${b.locations?.name ? ` at ${escapeHtml(b.locations.name)}` : ''}. Your booking is accepted.</p>` +
      (order?.order_number ? `<p>Order #${order.order_number}.</p>` : '');
    customerEmailStatus = await sendEmail(supabase, {
      to: customer.email,
      recipientName: customer.name,
      subject: `Approved: ${lessonName}`,
      html,
      text: html.replace(/<[^>]+>/g, ''),
      emailType: 'booking_approved',
      label: 'Booking Approved',
      organizationId: b.providers?.organization_id,
    });
  }

  await notifyProviders(supabase, {
    providerIds: [b.provider_id],
    orderId: order?.id ?? null,
    subject: `You approved ${lessonName}${customer?.name ? ` for ${customer.name}` : ''}`,
    headline:
      `You approved ${lessonName} on ${when}${b.locations?.name ? ` at ${b.locations.name}` : ''}.` +
      (customer?.email ? ` ${customer.name || 'The customer'} has been told the booking is accepted.` : ''),
    label: 'Booking Approved',
    organizationId: b.providers?.organization_id,
    customerEmailStatus,
  });

  await recordAuditEvent(supabase, {
    event_type: 'order_change',
    summary: `Lesson approved by ${coachName}: ${lessonName}${order?.order_number ? ` (order #${order.order_number})` : ''}`,
    details: { action: 'booking_approved', booking_id, order_number: order?.order_number ?? null },
  });

  return jsonSuccess({ approved: true });
});
