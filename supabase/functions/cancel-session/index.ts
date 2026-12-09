// cancel-session
//
// A customer cancelling one of their own package sessions, from My Lessons.
//
// POST { booking_id, message? }
//
// Allowed only when all of these hold:
//   - the session was booked with a package credit (migration 0032), and
//     that package belongs to the signed-in account. Lessons paid for
//     directly aren't cancelled here: that would raise a refund, which staff
//     handle on the Orders screen.
//   - the lesson is still scheduled and hasn't started
//   - it's further away than the organization's cancellation cutoff
//     (organizations.cancellation_cutoff_hours, migration 0011)
//
// The credit comes back automatically: usage counts a cancelled session only
// when its credit was forfeited, which staff choose and customers never do.
// The calendar event is removed and the customer gets the same change email
// staff cancellations send.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getAuthContext } from '../_shared/auth.ts';
import { recordAuditEvent } from '../_shared/audit.ts';
import { lessonLabel } from '../_shared/lessonLabel.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const HOUR_MS = 60 * 60 * 1000;

function formatDateTime(iso: string, timeZone: string) {
  const d = new Date(iso);
  return `${d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone })} ${d
    .toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone })
    .toLowerCase()}`;
}

const plural = (count: number, word: string) => (count === 1 ? word : `${word}s`);

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();
  if (req.method !== 'POST') return jsonError('Method not allowed', 405);

  const auth = await getAuthContext(req, supabase);
  if (!auth.userId) return jsonError('Sign in to cancel a session.', 401);

  const { booking_id, message } = await req.json().catch(() => ({}));
  if (!booking_id) return jsonError('booking_id is required', 400);

  const { data: booking } = await supabase
    .from('bookings')
    .select(
      `id, starts_at, status, package_purchase_item_id,
       providers(timezone, organization_id, organizations(name, cancellation_cutoff_hours)),
       services(name), bike_types(name),
       order_items!bookings_order_item_id_fkey(order_id, orders(order_number)),
       package_purchase_items(purchase_id, package_purchases(profile_id, package_name, status, expires_at))`,
    )
    .eq('id', booking_id)
    .maybeSingle();

  const purchase = (booking as any)?.package_purchase_items?.package_purchases;
  // The same answer whether it isn't theirs or doesn't exist.
  if (!booking || !purchase || purchase.profile_id !== auth.userId) {
    return jsonError('Session not found.', 404);
  }
  if (booking.status !== 'confirmed') return jsonError('This session is already cancelled.', 409);

  const organization = (booking as any).providers?.organizations;
  const cutoffHours = organization?.cancellation_cutoff_hours ?? 24;
  const hoursAway = (new Date(booking.starts_at).getTime() - Date.now()) / HOUR_MS;
  if (hoursAway < cutoffHours) {
    return jsonError(
      hoursAway <= 0
        ? 'That session has already started. Contact us if you need help.'
        : `Sessions can only be cancelled more than ${cutoffHours} ${plural(cutoffHours, 'hour')} ahead. Contact us and we'll sort it out.`,
      409,
    );
  }

  const { error } = await supabase
    .from('bookings')
    // credit_forfeited stays false, so the credit is usable again.
    .update({ status: 'cancelled' })
    .eq('id', booking.id)
    .eq('status', 'confirmed');
  if (error) return jsonError(error.message, 500);

  await supabase.functions.invoke('sync-calendar-event', { body: { booking_id: booking.id, remove: true } });

  const orderId = (booking as any).order_items?.order_id;
  const timezone = (booking as any).providers.timezone;
  const lesson = `${lessonLabel((booking as any).services?.name ?? 'Lesson', (booking as any).bike_types?.name)} · ${formatDateTime(booking.starts_at, timezone)}`;
  const { data: emailResult } = orderId
    ? await supabase.functions.invoke('send-order-change-email', {
        body: {
          order_id: orderId,
          kind: 'cancelled',
          changes: [{ field: 'Cancelled session', from: lesson, to: null }],
          message: message ?? null,
        },
      })
    : { data: null };

  const { data: profile } = await supabase.from('profiles').select('name, email').eq('id', auth.userId).maybeSingle();
  await recordAuditEvent(supabase, {
    event_type: 'order_change',
    summary: `${profile?.name ?? 'A customer'} cancelled a package session: ${lesson}`,
    actor_user_id: auth.userId,
    actor_role: auth.role,
    actor_name: profile?.name ?? null,
    actor_email: profile?.email ?? null,
    order_id: orderId ?? null,
    details: {
      action: 'cancelled_by_customer',
      booking_id: booking.id,
      package_name: purchase.package_name,
      package_credit: 'returned',
      starts_at: booking.starts_at,
      cancellation_cutoff_hours: cutoffHours,
      message: message ?? null,
    },
  });

  return jsonSuccess({ cancelled: true, credit_returned: true, emailed: emailResult?.status === 'sent' });
});
