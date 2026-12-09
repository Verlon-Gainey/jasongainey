// get-availability
//
// Replaces: Amelia's native slot generation + amelia-smart-location-lock.php
//
// Rules applied, in order (see /docs/schema-design.md §2):
//   1. Generate hourly candidate slots within the coach's working hours for the date
//   2. Daily lock — if the date already has a booking, only offer slots at that
//      booking's location, on that booking's bike type
//   2b. Adjacency — if the date already has bookings, only offer the slots right
//      before or after each contiguous booked block (in availabilityCore)
//   3. Sunset - 1h cutoff on the lesson itself (not its buffer after), computed
//      from the location's lat/long
//   4. Drop slots overlapping an existing booking (+ service buffers)
//   5. Drop slots within 2h of external busy time: Google busy time on the coach's
//      booking calendar and free/busy calendars, minus booked lessons
//      (_shared/externalBusy.ts)
//
// The actual per-day slot math now lives in _shared/availabilityCore.ts,
// shared with get-month-availability — this function's job is fetching
// this ONE date's inputs and handing them to that shared computation, not
// duplicating the (already twice bug-fixed) timezone/conflict logic.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { getExternalBusyBlocks } from '../_shared/externalBusy.ts';
import {
  busyWindow,
  computeSlotsForDate,
  dayLockAllows,
  daysBetween,
  getDayOfWeekInTimezone,
  localDayBounds,
  parsePendingSessions,
  pendingSessionsForDay,
  todayInTimezone,
} from '../_shared/availabilityCore.ts';
import { resolveExcludedBooking } from '../_shared/staffAccess.ts';
import { personRecordIds } from '../_shared/personRecords.ts';

const TRAVEL_BUFFER_MINUTES = 120; // matches ASLL_TRAVEL_BUFFER_SECONDS = 7200
const SUNSET_CUTOFF_MINUTES = 60;
// SLOT_INTERVAL_MINUTES removed — now org.booking_slot_interval_minutes,
// admin-configurable (migration 0011), default 60 matches this old value.

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

interface AvailabilityRequest {
  service_id: string;
  provider_id: string;
  date: string; // YYYY-MM-DD
  location_id?: string; // if provided, restricts results to this one location
  // If provided, only locations where this bike type can be ridden
  // (bike_type_locations, migration 20261112155540).
  bike_type_id?: string;
  // Coach/admin rescheduling only: the booking being moved, left out so it
  // doesn't block its own new time. Ignored for anyone else.
  exclude_booking_id?: string;
  // The cart's other sessions with this coach, chosen but not yet booked,
  // block time and fix the day's location just as saved bookings do.
  pending_sessions?: unknown;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const { service_id, provider_id, date, location_id, bike_type_id, exclude_booking_id, pending_sessions }: AvailabilityRequest =
    await req.json();

  if (!service_id || !provider_id || !date) {
    return jsonError('service_id, provider_id, and date are required', 400);
  }

  // 1. Load service (duration/buffers) and confirm it's offered by this coach
  const { data: service, error: serviceErr } = await supabase
    .from('services')
    .select('id, duration_minutes, buffer_before_minutes, buffer_after_minutes')
    .eq('id', service_id)
    .single();
  if (serviceErr || !service) return jsonError('Service not found', 404);

  const { data: coachTeachesService } = await supabase
    .from('provider_services')
    .select('provider_id')
    .eq('provider_id', provider_id)
    .eq('service_id', service_id)
    .maybeSingle();
  if (!coachTeachesService) {
    return jsonSuccess({ slots: [], reason: 'provider_does_not_teach_service' });
  }

  // Fetched early (not just for the Google Calendar step below) since
  // working-hours conversion and day-of-week both need the coach's real
  // timezone — provider_weekly_hours stores LOCAL wall-clock times (e.g.
  // "10:00" means 10am Pacific for a Pacific-timezone coach), not UTC.
  const { data: coach } = await supabase
    .from('providers')
    .select('id, timezone, organization_id, google_refresh_token, google_calendar_id, google_calendar_ids_freebusy')
    .eq('id', provider_id)
    .single();
  if (!coach) return jsonError('Coach not found', 404);
  const coachTimezone = coach.timezone;
  const excludeBookingId = await resolveExcludedBooking(req, supabase, exclude_booking_id, provider_id);

  // Org-scoped scheduling settings (migration 0011) — booking window,
  // minimum notice, and slot interval are all admin-configurable per
  // organization now, not hardcoded. Defaults here match the DB column
  // defaults, covering the edge case of a coach with no organization_id
  // set at all (shouldn't normally happen, but fails safe rather than
  // crashing).
  const { data: org } = coach.organization_id
    ? await supabase
        .from('organizations')
        .select(
          'booking_max_advance_days, booking_min_notice_hours, booking_slot_interval_minutes',
        )
        .eq('id', coach.organization_id)
        .single()
    : { data: null };
  const maxAdvanceDays = org?.booking_max_advance_days ?? 30;
  const minNoticeHours = org?.booking_min_notice_hours ?? 0;
  const slotIntervalMinutes = org?.booking_slot_interval_minutes ?? 60;

  // Outside the configured booking window entirely — reject before doing
  // any of the more expensive per-slot work below. Counted in the coach's
  // own calendar days: the UTC date is already tomorrow every evening in
  // the Americas.
  const daysOut = daysBetween(todayInTimezone(coachTimezone), date);
  if (daysOut < 0 || daysOut > maxAdvanceDays) {
    return jsonSuccess({ slots: [], reason: 'outside_booking_window' });
  }
  const earliestBookableInstant = new Date(Date.now() + minNoticeHours * 60 * 60_000);

  // 2. Which locations is this service allowed at? If the caller already
  // chose a specific location (the booking flow now asks for this before
  // date/time), restrict to just that one rather than mixing every
  // allowed location's slots into one undifferentiated list.
  let locationsQuery = supabase
    .from('service_locations')
    .select('location_id, locations(id, name, latitude, longitude)')
    .eq('service_id', service_id);
  if (location_id) locationsQuery = locationsQuery.eq('location_id', location_id);
  const { data: allowedLocations } = await locationsQuery;

  let candidateLocations = (allowedLocations ?? []).map((r: any) => r.locations);

  // 2a. And where the chosen bike type can be ridden — its own grid, beside
  // the lesson's.
  if (bike_type_id) {
    const { data: bikeLocationRows } = await supabase
      .from('bike_type_locations')
      .select('location_id')
      .eq('bike_type_id', bike_type_id);
    const bikeLocationIds = new Set((bikeLocationRows ?? []).map((r) => r.location_id));
    candidateLocations = candidateLocations.filter((l: any) => bikeLocationIds.has(l.id));
  }

  // 2b. Intersect with which locations THIS COACH actually services —
  // a real, separate constraint from "which locations the service is
  // offered at." Not every coach who teaches a service can teach it
  // everywhere that service is offered.
  const { data: coachLocationRows } = await supabase
    .from('provider_locations')
    .select('location_id')
    .eq('provider_id', provider_id);
  const coachLocationIds = new Set((coachLocationRows ?? []).map((r) => r.location_id));
  candidateLocations = candidateLocations.filter((l: any) => coachLocationIds.has(l.id));

  // 3. Daily lock — the day's first booking fixes the coach's location and
  // bike type for the rest of it (get_day_lock), and the cart's other
  // sessions that day fix them the same way.
  const { data: dayLockRows } = await supabase.rpc('get_day_lock', {
    p_provider_id: provider_id,
    p_date: date,
    p_exclude_booking_id: excludeBookingId,
  });
  const { start: dayStartUtc, end: dayEndUtc } = localDayBounds(date, coachTimezone);
  const pendingForDay = pendingSessionsForDay(
    parsePendingSessions(pending_sessions),
    { start: dayStartUtc, end: dayEndUtc },
    provider_id,
  );
  candidateLocations = candidateLocations.filter((l: any) =>
    dayLockAllows(dayLockRows?.[0], pendingForDay, { location_id: l.id, bike_type_id }),
  );

  if (candidateLocations.length === 0) {
    return jsonSuccess({ slots: [], reason: 'no_available_location' });
  }

  // 4. Coach working hours for this day of week — day-of-week is
  // determined in the COACH's own timezone (a date near midnight could
  // fall on a different calendar day in UTC than it does locally for the
  // coach), not UTC and not the server's ambient timezone.
  const dayOfWeek = getDayOfWeekInTimezone(date, coachTimezone);
  const { data: hours } = await supabase
    .from('provider_weekly_hours')
    .select('start_time, end_time')
    .eq('provider_id', provider_id)
    .eq('day_of_week', dayOfWeek);

  if (!hours || hours.length === 0) {
    return jsonSuccess({ slots: [], reason: 'provider_not_working' });
  }

  // 5. Existing bookings that day, for conflict checking. Bounded by the
  // COACH's local day (midnight to midnight in their timezone), not a
  // naive UTC date-string range — an evening booking in Pacific time can
  // land on the following UTC calendar date, and a naive UTC range would
  // silently miss it as a real conflict.
  // Under every record of theirs: a person providing for several
  // organizations is busy wherever they're booked.
  const { data: existingBookings } = await supabase
    .from('bookings')
    .select('id, starts_at, ends_at')
    .in('provider_id', await personRecordIds(supabase, provider_id))
    // pending_payment: sessions held while a package checkout is charged.
    .in('status', ['confirmed', 'pending_payment'])
    .gte('starts_at', dayStartUtc.toISOString())
    .lt('starts_at', dayEndUtc.toISOString());
  const bookingsForDay = [...(existingBookings ?? []).filter((b) => b.id !== excludeBookingId), ...pendingForDay];

  // 6. External busy time from the coach's Google Calendars, booked lessons
  // cut out — for the coach's local day, widened by the travel buffer, since
  // busy time that close to the day still blocks slots in it.
  const window = busyWindow(date, coachTimezone, TRAVEL_BUFFER_MINUTES);
  const externalBusy = await getExternalBusyBlocks(supabase, coach, window.start, window.end);

  const slots = computeSlotsForDate({
    date,
    serviceDurationMinutes: service.duration_minutes,
    serviceBufferAfterMinutes: service.buffer_after_minutes,
    coachTimezone,
    candidateLocations,
    hoursForDay: hours,
    existingBookingsForDay: bookingsForDay,
    externalBusyForDay: externalBusy,
    earliestBookableInstant,
    slotIntervalMinutes,
    sunsetCutoffMinutes: SUNSET_CUTOFF_MINUTES,
    travelBufferMinutes: TRAVEL_BUFFER_MINUTES,
  });

  return jsonSuccess({ slots });
});

// ── Helpers ────────────────────────────────────────────────────────────

function jsonSuccess(body: unknown) {
  return new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json', ...corsHeaders() },
  });
}

function jsonError(message: string, status: number) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders() },
  });
}

function corsResponse() {
  return new Response('ok', { headers: corsHeaders() });
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  };
}
