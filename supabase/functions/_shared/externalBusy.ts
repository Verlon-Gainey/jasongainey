import { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { getValidAccessToken, queryFreeBusy } from './googleAuth.ts';
import { subtractBookedTime } from './availabilityCore.ts';

export interface CoachCalendars {
  id: string;
  google_refresh_token: string | null;
  google_calendar_id: string | null; // the booking calendar lessons are written to
  google_calendar_ids_freebusy: string[] | null; // other calendars checked for conflicts
}

// A coach's external busy time between two instants, for the travel buffer:
// Google busy time from the booking calendar and every free/busy calendar,
// minus the app's own booked lessons (subtractBookedTime). The booking
// calendar is always checked — anything else on it (a meeting, time off)
// blocks booking — though set-coach-calendars keeps it out of the saved
// free/busy list. Lessons cut out are those of every coach writing to the
// same booking calendar, held (pending_payment) or confirmed, including one
// being rescheduled: its old event shouldn't block the times around it.
//
// Returns [] when the coach hasn't connected Google, and treats a failed
// Google query as no external conflicts, as before, so availability never
// fails outright.
export async function getExternalBusyBlocks(
  supabase: SupabaseClient,
  coach: CoachCalendars | null,
  start: Date,
  end: Date,
): Promise<{ start: string; end: string }[]> {
  const calendarIds = [
    ...new Set([coach?.google_calendar_id, ...(coach?.google_calendar_ids_freebusy ?? [])].filter(Boolean)),
  ] as string[];
  if (!coach?.google_refresh_token || calendarIds.length === 0) return [];

  let busy: { start: string; end: string }[];
  try {
    const accessToken = await getValidAccessToken(coach.google_refresh_token);
    busy = await queryFreeBusy(accessToken, calendarIds, start.toISOString(), end.toISOString());
  } catch (e) {
    console.error('Google freebusy query failed, treating as no external conflicts:', e);
    return [];
  }
  if (busy.length === 0) return [];

  const coachIds = [coach.id];
  if (coach.google_calendar_id) {
    const { data: sharing } = await supabase
      .from('providers')
      .select('id')
      .eq('google_calendar_id', coach.google_calendar_id);
    for (const c of sharing ?? []) if (!coachIds.includes(c.id)) coachIds.push(c.id);
  }
  const { data: booked, error } = await supabase
    .from('bookings')
    .select('starts_at, ends_at')
    .in('provider_id', coachIds)
    .in('status', ['confirmed', 'pending_payment'])
    .lt('starts_at', end.toISOString())
    .gt('ends_at', start.toISOString());
  if (error) {
    // Without the lessons, all busy time counts as external: fewer slots
    // offered rather than a double-booking.
    console.error('Loading bookings to exclude from busy time failed:', error.message);
    return busy;
  }
  return subtractBookedTime(busy, booked ?? []);
}
