// decide-seat-request
//
// A coach answering a request to put one more rider on one of their lessons.
//
// POST { request_id, approve: boolean, reason? }
//
// Only the coach teaching that lesson can answer it — not an admin, not
// another coach in the organization. The question is whether this coach can
// take another rider on this ride, and anyone else answering it is guessing
// with authority. decide_rider_seat_request enforces that in the database
// too; this function's check is so the caller gets a sensible error rather
// than a raised exception.
//
// A wrong or unknown request id returns the same "not found" a request
// belonging to another coach does, so ids reveal nothing.
//
// The customer is emailed either way: approved, with what it costs and where
// to pay; declined, with the coach's reason if they gave one. Nothing has
// been charged at this point — payment only happens after approval — so a
// decline costs the customer nothing and needs no refund.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getAuthContext } from '../_shared/auth.ts';
import { getStaffAccess } from '../_shared/staffAccess.ts';
import { recordAuditEvent } from '../_shared/audit.ts';
import { sendEmail, escapeHtml } from '../_shared/email.ts';
import { notifyProviders } from '../_shared/providerNotices.ts';
import { getSiteUrl } from '../_shared/siteUrl.ts';
import { lessonLabel } from '../_shared/lessonLabel.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const NOT_FOUND = 'Request not found.';

function money(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();
  if (req.method !== 'POST') return jsonError('POST only', 405);

  const auth = await getAuthContext(req, supabase);
  const staff = auth.role === 'provider' || auth.role === 'admin' ? await getStaffAccess(req, supabase) : null;
  if (!staff?.coachId) {
    // Admins included: an admin account with no coach record is not the
    // person teaching the lesson.
    return jsonError('Only the coach teaching this lesson can answer this request.', 403);
  }

  const { request_id, approve, reason } = await req.json();
  if (!request_id || typeof approve !== 'boolean') {
    return jsonError('request_id and approve are required', 400);
  }

  const { data: request, error: loadError } = await supabase
    .from('rider_seat_requests')
    .select(
      `id, status, price_cents, rider_name, rider_email, requested_by_name, requested_by_email,
       bookings(id, starts_at, provider_id, services(name), bike_types(name), providers(name, timezone, organization_id),
         order_items!bookings_order_item_id_fkey(orders(id, order_number)))`,
    )
    .eq('id', request_id)
    .maybeSingle();
  if (loadError || !request) return jsonError(NOT_FOUND, 404);

  const booking = (request as any).bookings;
  if (booking?.provider_id !== staff.coachId) return jsonError(NOT_FOUND, 404);

  const { data: decided, error } = await supabase.rpc('decide_rider_seat_request', {
    p_request_id: request_id,
    p_provider_id: staff.coachId,
    p_approve: approve,
    p_reason: reason ?? null,
  });
  if (error) {
    // P0002 is the database's own "not found", including the wrong-coach
    // case; anything else is a real conflict worth showing.
    return jsonError(error.code === 'P0002' ? NOT_FOUND : error.message, error.code === 'P0002' ? 404 : 409);
  }

  const lessonName = booking?.services?.name
    ? lessonLabel(booking.services.name, booking.bike_types?.name)
    : 'your lesson';
  const when = new Date(booking?.starts_at).toLocaleString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit',
    timeZone: booking.providers.timezone,
  });
  const orderNumber = booking?.order_items?.orders?.order_number;
  const manageUrl = `${getSiteUrl()}/manage-riders${orderNumber ? `?order=${orderNumber}` : ''}`;

  const subject = approve
    ? `Approved: an extra rider on ${lessonName}`
    : `Not this time: an extra rider on ${lessonName}`;
  const body = approve
    ? `<p>${escapeHtml(booking?.providers?.name ?? 'Your coach')} has approved ${escapeHtml(request.rider_name)} joining ` +
      `<strong>${escapeHtml(lessonName)}</strong> on ${escapeHtml(when)}.</p>` +
      `<p>The seat costs ${money(request.price_cents)}. It isn't held until it's paid for — ` +
      `<a href="${manageUrl}">pay for it on Manage Riders</a>.</p>`
    : `<p>${escapeHtml(booking?.providers?.name ?? 'Your coach')} can't fit ${escapeHtml(request.rider_name)} into ` +
      `<strong>${escapeHtml(lessonName)}</strong> on ${escapeHtml(when)}.</p>` +
      (reason ? `<p>${escapeHtml(reason)}</p>` : '') +
      `<p>Nothing has been charged.</p>`;
  const text = body.replace(/<[^>]+>/g, '');

  const customerEmailStatus = await sendEmail(supabase, {
    to: request.requested_by_email,
    recipientName: request.requested_by_name,
    subject,
    html: body,
    text,
    emailType: 'seat_request_decided',
    label: approve ? 'Seat Request Approved' : 'Seat Request Declined',
    organizationId: booking.providers.organization_id,
  });

  await notifyProviders(supabase, {
    providerIds: [booking.provider_id],
    orderId: booking?.order_items?.orders?.id ?? null,
    subject: `You ${approve ? 'approved' : 'declined'} an extra rider on ${lessonName}`,
    headline: approve
      ? `You approved ${request.rider_name} joining ${lessonName} on ${when}. ${request.requested_by_name || 'The customer'} has been asked to pay ${money(request.price_cents)} for the seat, which isn't held until it's paid.`
      : `You declined ${request.rider_name} joining ${lessonName} on ${when}. ${request.requested_by_name || 'The customer'} has been told.`,
    details: [
      ['Requested by', `${request.requested_by_name ?? ''} <${request.requested_by_email}>`.trim()],
      ...(reason ? [['Your reason', String(reason)] as [string, string]] : []),
    ],
    label: approve ? 'Seat Request Approved' : 'Seat Request Declined',
    organizationId: booking.providers.organization_id,
    customerEmailStatus,
  });

  await recordAuditEvent(supabase, {
    event_type: 'order_change',
    summary: `Extra rider ${approve ? 'approved' : 'declined'} for ${lessonName}`,
    details: {
      action: approve ? 'seat_request_approved' : 'seat_request_declined',
      request_id,
      booking_id: booking?.id,
      price_cents: request.price_cents,
      ...(reason ? { reason } : {}),
    },
  });

  return jsonSuccess({ request: decided });
});
