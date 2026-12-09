// sync-calendar-event
//
// Replaces: rider-manager-google-calendar.php — writes/updates the booking
// calendar event with an enriched description (rider names, emails, and
// per-rider required-forms links, plus the order's Forms Status page —
// see _shared/calendarEvent.ts), matching the useful part of the old
// custom logic. Native freebusy blocking against the coach's other two
// calendars is standard Google Calendar API usage (see get-availability) —
// nothing custom to replicate there.
//
// Every failure — Google sign-in, creating, updating or removing the event —
// is recorded in the audit log (event_type calendar_sync) with the coach and
// organization, so it shows on the Audit Log and the dashboards instead of
// failing silently. A coach who hasn't connected a calendar isn't a failure.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getValidAccessToken } from '../_shared/googleAuth.ts';
import { getSiteUrl } from '../_shared/siteUrl.ts';
import { buildCalendarEvent } from '../_shared/calendarEvent.ts';
import { recordAuditEvent } from '../_shared/audit.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

type SyncAction = 'sign_in' | 'create' | 'update' | 'remove';

const ACTION_LABELS: Record<SyncAction, string> = {
  sign_in: 'sign-in',
  create: 'create',
  update: 'update',
  remove: 'remove',
};

async function recordFailure(booking: any, action: SyncAction, error: string) {
  const coach = booking.providers;
  const order = booking.order_items?.orders;
  await recordAuditEvent(supabase, {
    event_type: 'calendar_sync',
    summary: `Calendar ${ACTION_LABELS[action]} failed${order?.order_number ? ` for order #${order.order_number}` : ''}${coach?.name ? ` (${coach.name})` : ''}`,
    order_id: order?.id ?? null,
    details: {
      status: 'failed',
      action,
      booking_id: booking.id,
      order_number: order?.order_number ?? null,
      provider_id: coach?.id ?? null,
      provider_name: coach?.name ?? null,
      organization_id: coach?.organization_id ?? null,
      error: error.slice(0, 500),
    },
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  // remove: delete the booking's event instead (a cancelled booking).
  const { booking_id, remove } = await req.json();

  const { data: booking, error } = await supabase
    .from('bookings')
    .select(
      `id, starts_at, ends_at, google_calendar_event_id,
       providers(id, name, organization_id, google_calendar_id, google_refresh_token,
               organizations(calendar_event_prefix)),
       locations(name), services(name), bike_types(name), riders(name, email, is_primary, created_at),
       order_items!bookings_order_item_id_fkey(orders(id, order_number))`,
    )
    .eq('id', booking_id)
    .single();
  if (error || !booking) return jsonError('Booking not found', 404);

  const coach = (booking as any).providers;
  if (!coach?.google_refresh_token || !coach.google_calendar_id) {
    // Coach hasn't completed the one-time OAuth connect — skip silently
    // rather than failing the booking flow over a calendar sync.
    return jsonSuccess({ synced: false, reason: 'provider_not_connected' });
  }

  let siteUrl: string;
  try {
    siteUrl = getSiteUrl();
  } catch (e) {
    return jsonError((e as Error).message, 500);
  }

  let accessToken: string;
  try {
    accessToken = await getValidAccessToken(coach.google_refresh_token);
  } catch (e) {
    const message = `Google sign-in failed: ${(e as Error).message}`;
    await recordFailure(booking, 'sign_in', message);
    return jsonError(message, 502);
  }

  const calendarUrl = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(coach.google_calendar_id)}/events`;

  if (remove) {
    if (!booking.google_calendar_event_id) return jsonSuccess({ removed: false, reason: 'no_event' });
    try {
      const deleteResponse = await fetch(`${calendarUrl}/${booking.google_calendar_event_id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      // 404/410: already gone from the calendar, which is the goal.
      if (!deleteResponse.ok && deleteResponse.status !== 404 && deleteResponse.status !== 410) {
        const message = `Google Calendar delete failed: ${await deleteResponse.text()}`;
        await recordFailure(booking, 'remove', message);
        return jsonError(message, 502);
      }
    } catch (e) {
      const message = `Google Calendar delete failed: ${(e as Error).message}`;
      await recordFailure(booking, 'remove', message);
      return jsonError(message, 502);
    }
    await supabase.from('bookings').update({ google_calendar_event_id: null }).eq('id', booking_id);
    return jsonSuccess({ removed: true });
  }

  const event = buildCalendarEvent(booking as any, siteUrl);
  const eventId = booking.google_calendar_event_id;
  const action: SyncAction = eventId ? 'update' : 'create';

  let result: any;
  try {
    const response = await fetch(eventId ? `${calendarUrl}/${eventId}` : calendarUrl, {
      method: eventId ? 'PATCH' : 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(event),
    });
    if (!response.ok) {
      const message = `Google Calendar sync failed: ${await response.text()}`;
      await recordFailure(booking, action, message);
      return jsonError(message, 502);
    }
    result = await response.json();
  } catch (e) {
    const message = `Google Calendar sync failed: ${(e as Error).message}`;
    await recordFailure(booking, action, message);
    return jsonError(message, 502);
  }

  if (!eventId) {
    await supabase
      .from('bookings')
      .update({ google_calendar_event_id: result.id })
      .eq('id', booking_id);
  }

  return jsonSuccess({ synced: true, event_id: result.id });
});
