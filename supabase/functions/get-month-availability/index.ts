// get-month-availability
//
// Powers the color-coded month calendar (see docs/schema-design.md and
// the reference screenshot this was built from) — for each day in the
// requested month, reports only whether ANY slot exists, not the full
// slot list (that's still get-availability's job, called once the
// customer picks an actual day). Requires a specific location_id: by the
// time someone reaches the calendar in the booking flow, coach, service,
// and location are already chosen via the mutually-filtering dropdowns, so
// a month view without a specific location wouldn't correspond to
// anything real.
//
// The whole point of this being a SEPARATE function from calling
// get-availability once per day: the expensive parts (a Google Calendar
// freebusy query, fetching existing bookings) get fetched ONCE for the
// entire month here, not once per day — up to 31 Google API calls
// collapses to 1. Everything else reuses the exact same
// _shared/availabilityCore.ts logic get-availability uses, so this can
// never silently drift out of sync with the single-day behavior.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getExternalBusyBlocks } from '../_shared/externalBusy.ts';
import {
  addMinutes,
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

const TRAVEL_BUFFER_MINUTES = 120;
const SUNSET_CUTOFF_MINUTES = 60;

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

interface MonthAvailabilityRequest {
  service_id: string;
  provider_id: string;
  location_id: string;
  bike_type_id?: string; // if provided, it has to be ridable here — see get-availability
  month: string; // "YYYY-MM"
  exclude_booking_id?: string; // coach/admin rescheduling only — see get-availability
  pending_sessions?: unknown; // the cart's other sessions — see get-availability
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const { service_id, provider_id, location_id, bike_type_id, month, exclude_booking_id, pending_sessions }: MonthAvailabilityRequest =
    await req.json();
  const pendingSessions = parsePendingSessions(pending_sessions);

  if (!service_id || !provider_id || !location_id || !month) {
    return jsonError('service_id, provider_id, location_id, and month are required', 400);
  }
  const [yearStr, monthStr] = month.split('-');
  const year = Number(yearStr);
  const monthIndex = Number(monthStr) - 1; // 0-based, for JS Date
  if (!year || monthIndex < 0 || monthIndex > 11) {
    return jsonError('month must be in "YYYY-MM" format', 400);
  }

  const { data: service, error: serviceErr } = await supabase
    .from('services')
    .select('id, duration_minutes, buffer_after_minutes')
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
    return jsonSuccess({ days: [], reason: 'provider_does_not_teach_service' });
  }

  const { data: coach } = await supabase
    .from('providers')
    .select('id, timezone, organization_id, google_refresh_token, google_calendar_id, google_calendar_ids_freebusy')
    .eq('id', provider_id)
    .single();
  if (!coach) return jsonError('Coach not found', 404);
  const coachTimezone = coach.timezone;
  const excludeBookingId = await resolveExcludedBooking(req, supabase, exclude_booking_id, provider_id);

  const { data: org } = coach.organization_id
    ? await supabase
        .from('organizations')
        .select('booking_max_advance_days, booking_min_notice_hours, booking_slot_interval_minutes')
        .eq('id', coach.organization_id)
        .single()
    : { data: null };
  const maxAdvanceDays = org?.booking_max_advance_days ?? 30;
  const minNoticeHours = org?.booking_min_notice_hours ?? 0;
  const slotIntervalMinutes = org?.booking_slot_interval_minutes ?? 60;
  const earliestBookableInstant = new Date(Date.now() + minNoticeHours * 60 * 60_000);

  // Confirm this location is valid for BOTH the service and this coach —
  // same intersection get-availability applies, just checked once here
  // rather than per day — and for the bike type, when one is given.
  const [{ data: serviceLocationRow }, { data: coachLocationRow }, { data: location }, { data: bikeLocationRow }] =
    await Promise.all([
      supabase
        .from('service_locations')
        .select('location_id')
        .eq('service_id', service_id)
        .eq('location_id', location_id)
        .maybeSingle(),
      supabase
        .from('provider_locations')
        .select('location_id')
        .eq('provider_id', provider_id)
        .eq('location_id', location_id)
        .maybeSingle(),
      supabase.from('locations').select('id, latitude, longitude').eq('id', location_id).single(),
      bike_type_id
        ? supabase
            .from('bike_type_locations')
            .select('location_id')
            .eq('bike_type_id', bike_type_id)
            .eq('location_id', location_id)
            .maybeSingle()
        : Promise.resolve({ data: { location_id } }),
    ]);
  if (!serviceLocationRow || !coachLocationRow || !location || !bikeLocationRow) {
    return jsonSuccess({ days: [], reason: 'no_available_location' });
  }

  // Working hours for ALL 7 days of week fetched once, grouped by
  // day_of_week — get-availability fetches just one day's; here every
  // day in the month needs a lookup, so the whole week's worth is fetched
  // up front instead of once per day.
  const { data: allHours } = await supabase
    .from('provider_weekly_hours')
    .select('day_of_week, start_time, end_time')
    .eq('provider_id', provider_id);
  const hoursByDayOfWeek = new Map<number, { start_time: string; end_time: string }[]>();
  for (const row of allHours ?? []) {
    const list = hoursByDayOfWeek.get(row.day_of_week) ?? [];
    list.push({ start_time: row.start_time, end_time: row.end_time });
    hoursByDayOfWeek.set(row.day_of_week, list);
  }

  const daysInMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  const firstDateStr = `${year}-${String(monthIndex + 1).padStart(2, '0')}-01`;
  const lastDateStr = `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(daysInMonth).padStart(2, '0')}`;

  // Existing bookings for the WHOLE MONTH fetched once — bounded by the
  // coach's local month (midnight on day 1 to midnight after the last
  // day, in their timezone), same reasoning as get-availability's
  // per-day boundary: a naive UTC range can miss a real conflict for an
  // evening booking that lands on the next UTC calendar date.
  const monthStartUtc = localDayBounds(firstDateStr, coachTimezone).start;
  const monthEndUtc = localDayBounds(lastDateStr, coachTimezone).end;

  // Under every record of theirs: a person providing for several
  // organizations is busy wherever they're booked.
  const { data: monthBookings } = await supabase
    .from('bookings')
    .select('id, starts_at, ends_at')
    .in('provider_id', await personRecordIds(supabase, provider_id))
    // pending_payment: sessions held while a package checkout is charged.
    .in('status', ['confirmed', 'pending_payment'])
    .gte('starts_at', monthStartUtc.toISOString())
    .lt('starts_at', monthEndUtc.toISOString());

  // ONE Google Calendar freebusy query covering the entire month — this
  // is the real efficiency win over calling get-availability 28-31 times.
  // Widened by the travel buffer at both ends, since busy time just outside
  // the month still blocks slots on its first and last days.
  const monthExternalBusy = await getExternalBusyBlocks(
    supabase,
    coach,
    addMinutes(monthStartUtc, -TRAVEL_BUFFER_MINUTES),
    addMinutes(monthEndUtc, TRAVEL_BUFFER_MINUTES),
  );

  const days: { date: string; hasAvailability: boolean }[] = [];

  // The booking window is counted in the coach's own calendar days.
  const today = todayInTimezone(coachTimezone);

  for (let day = 1; day <= daysInMonth; day++) {
    const dateStr = `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

    // Outside the admin-configured booking window entirely.
    const daysOut = daysBetween(today, dateStr);
    if (daysOut < 0 || daysOut > maxAdvanceDays) {
      days.push({ date: dateStr, hasAvailability: false });
      continue;
    }

    const dayOfWeek = getDayOfWeekInTimezone(dateStr, coachTimezone);
    const hoursForDay = hoursByDayOfWeek.get(dayOfWeek) ?? [];
    if (hoursForDay.length === 0) {
      days.push({ date: dateStr, hasAvailability: false });
      continue;
    }

    // Daily lock — location and bike type (get_day_lock). Cheap RPC, kept
    // per-day rather than reimplemented in JS from the month's bookings to
    // avoid any risk of its logic drifting from the canonical DB-side
    // definition.
    const { data: dayLockRows } = await supabase.rpc('get_day_lock', {
      p_provider_id: provider_id,
      p_date: dateStr,
      p_exclude_booking_id: excludeBookingId,
    });
    const { start: dayStartUtc, end: dayEndUtc } = localDayBounds(dateStr, coachTimezone);
    const pendingForDay = pendingSessionsForDay(pendingSessions, { start: dayStartUtc, end: dayEndUtc }, provider_id);
    if (!dayLockAllows(dayLockRows?.[0], pendingForDay, { location_id, bike_type_id })) {
      days.push({ date: dateStr, hasAvailability: false });
      continue;
    }

    const dayBusyWindow = busyWindow(dateStr, coachTimezone, TRAVEL_BUFFER_MINUTES);
    const bookingsForDay = [
      ...(monthBookings ?? []).filter(
        (b) => b.id !== excludeBookingId && new Date(b.starts_at) < dayEndUtc && new Date(b.ends_at) > dayStartUtc,
      ),
      ...pendingForDay,
    ];
    const externalBusyForDay = monthExternalBusy.filter(
      (b) => new Date(b.start) < dayBusyWindow.end && new Date(b.end) > dayBusyWindow.start,
    );

    const slots = computeSlotsForDate({
      date: dateStr,
      serviceDurationMinutes: service.duration_minutes,
      serviceBufferAfterMinutes: service.buffer_after_minutes,
      coachTimezone,
      candidateLocations: [location],
      hoursForDay,
      existingBookingsForDay: bookingsForDay,
      externalBusyForDay: externalBusyForDay,
      earliestBookableInstant,
      slotIntervalMinutes,
      sunsetCutoffMinutes: SUNSET_CUTOFF_MINUTES,
      travelBufferMinutes: TRAVEL_BUFFER_MINUTES,
    });

    days.push({ date: dateStr, hasAvailability: slots.length > 0 });
  }

  return jsonSuccess({ days });
});

