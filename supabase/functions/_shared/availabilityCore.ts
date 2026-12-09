// Shared logic extracted from get-availability so the exact same
// timezone-conversion and conflict-checking code (each independently
// found to have real, subtle bugs during development — a naive-UTC
// mistake, a malformed date string, a UTC-day-boundary miss on existing
// bookings) can never drift between it and get-month-availability. Pure
// computation only — no DB or network calls live here; both callers fetch
// their own inputs (a single day's worth vs. a whole month's) and pass
// them in.

import { calculateSunset } from './sunset.ts';

// Returns the UTC-offset-corrected wall-clock reading, in minutes, that a
// given UTC instant corresponds to in `timeZone` — e.g. for a Pacific
// coach in October (PDT, UTC-7), this returns -420. Computed via
// Intl.DateTimeFormat (Deno ships full ICU/tz data) rather than a fixed
// offset table, so DST transitions are handled correctly automatically.
export function getTimezoneOffsetMinutes(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
    .formatToParts(instant)
    .reduce((acc, p) => {
      if (p.type !== 'literal') acc[p.type] = p.value;
      return acc;
    }, {} as Record<string, string>);

  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  return (asUtc - instant.getTime()) / 60_000;
}

// Converts a LOCAL wall-clock date+time, as experienced in `timeZone`
// (e.g. provider_weekly_hours' "10:00" meaning 10am for that coach, not
// 10:00 UTC), into the correct UTC Date instant.
//
// IMPORTANT: `time` must already include seconds when it comes from
// Postgres (e.g. "10:00:00" from provider_weekly_hours) — this does NOT
// append its own ":00". Doing so once produced an invalid string like
// "...T10:00:00:00Z", which silently became an Invalid Date and made
// every slot comparison behave unpredictably. A literal "12:00" (no
// seconds) still works fine — JS's Date parser accepts minute-precision
// ISO strings, defaulting seconds to 0.
export function zonedTimeToUtc(date: string, time: string, timeZone: string): Date {
  const guess = new Date(`${date}T${time}Z`); // naive first guess, treating as UTC
  const offsetMinutes = getTimezoneOffsetMinutes(guess, timeZone);
  return new Date(guess.getTime() - offsetMinutes * 60_000);
}

// Day-of-week must be determined using the COACH's own calendar date, not
// UTC or the server's ambient timezone, since a date near midnight can
// fall on a different calendar day depending which zone you're asking
// from.
export function getDayOfWeekInTimezone(date: string, timeZone: string): number {
  const noon = zonedTimeToUtc(date, '12:00', timeZone); // any time safely mid-day avoids DST-edge ambiguity
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(noon);
  const map: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return map[weekday];
}

// The calendar date after a YYYY-MM-DD date.
export function nextDateString(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// A date as a day in the coach's timezone: local midnight to the next local
// midnight, as UTC instants. 23 or 25 hours long on daylight-saving change
// days — never assume 24.
export function localDayBounds(date: string, timeZone: string): { start: Date; end: Date } {
  return {
    start: zonedTimeToUtc(date, '00:00', timeZone),
    end: zonedTimeToUtc(nextDateString(date), '00:00', timeZone),
  };
}

// The span whose Google Calendar busy time can affect a local day's slots:
// the local day widened by the travel buffer on both sides, since a busy
// block that far outside the day still blocks slots inside it.
export function busyWindow(date: string, timeZone: string, bufferMinutes: number): { start: Date; end: Date } {
  const { start, end } = localDayBounds(date, timeZone);
  return { start: addMinutes(start, -bufferMinutes), end: addMinutes(end, bufferMinutes) };
}

// Today's date (YYYY-MM-DD) in a timezone — the coach's "today", which
// differs from the UTC date every evening in the Americas.
export function todayInTimezone(timeZone: string, now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

// Whole calendar days from one YYYY-MM-DD date to another.
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * 60_000);
}

export function overlapsAny(
  start: Date,
  end: Date,
  bookings: { starts_at: string; ends_at: string }[],
): boolean {
  return bookings.some((b) => start < new Date(b.ends_at) && end > new Date(b.starts_at));
}

export function overlapsAnyWithBuffer(
  start: Date,
  end: Date,
  blocks: { start: string; end: string }[],
  bufferMinutes: number,
): boolean {
  return blocks.some((b) => {
    const bufferedStart = addMinutes(new Date(b.start), -bufferMinutes);
    const bufferedEnd = addMinutes(new Date(b.end), bufferMinutes);
    return start < bufferedEnd && end > bufferedStart;
  });
}

// Google busy time with the app's own booked lessons cut out. Lesson events
// are written to the booking calendar spanning exactly starts_at to ends_at,
// and Google returns them as busy like anything else; only what's left is
// external (a meeting, time off) and gets the travel buffer. A busy block
// merging a lesson with an appointment right after it keeps just the
// appointment's part — the same rule the old site's location-lock plugin used.
export function subtractBookedTime(
  busy: { start: string; end: string }[],
  booked: { starts_at: string; ends_at: string }[],
): { start: string; end: string }[] {
  const cuts = booked
    .map((b) => ({ start: new Date(b.starts_at).getTime(), end: new Date(b.ends_at).getTime() }))
    .filter((c) => c.end > c.start);
  const remaining: { start: string; end: string }[] = [];
  for (const block of busy) {
    let pieces = [{ start: new Date(block.start).getTime(), end: new Date(block.end).getTime() }];
    for (const cut of cuts) {
      pieces = pieces.flatMap((p) => {
        if (cut.end <= p.start || cut.start >= p.end) return [p];
        const kept = [];
        if (cut.start > p.start) kept.push({ start: p.start, end: cut.start });
        if (cut.end < p.end) kept.push({ start: cut.end, end: p.end });
        return kept;
      });
    }
    for (const p of pieces) {
      remaining.push({ start: new Date(p.start).toISOString(), end: new Date(p.end).toISOString() });
    }
  }
  return remaining;
}

export interface SlotComputationParams {
  date: string; // YYYY-MM-DD
  serviceDurationMinutes: number;
  serviceBufferAfterMinutes: number;
  coachTimezone: string;
  candidateLocations: { id: string; latitude: number; longitude: number }[];
  hoursForDay: { start_time: string; end_time: string }[]; // already filtered to this date's day-of-week
  existingBookingsForDay: { starts_at: string; ends_at: string }[]; // already filtered to this date
  externalBusyForDay: { start: string; end: string }[]; // already filtered to this date
  earliestBookableInstant: Date;
  slotIntervalMinutes: number;
  sunsetCutoffMinutes: number;
  travelBufferMinutes: number;
}

// Merges a day's bookings into contiguous blocks: bookings that touch or
// overlap (one ends exactly when the next starts) form one block. Each
// booking's ends_at already includes its buffer, so "touching" means back
// to back including the buffer.
export function contiguousBlocks(
  bookings: { starts_at: string; ends_at: string }[],
): { start: Date; end: Date }[] {
  const sorted = bookings
    .map((b) => ({ start: new Date(b.starts_at), end: new Date(b.ends_at) }))
    .sort((a, b) => a.start.getTime() - b.start.getTime());
  const blocks: { start: Date; end: Date }[] = [];
  for (const b of sorted) {
    const last = blocks[blocks.length - 1];
    if (last && b.start <= last.end) {
      if (b.end > last.end) last.end = b.end;
    } else {
      blocks.push({ ...b });
    }
  }
  return blocks;
}

// For each location × working-hours window, the candidate start times are:
//   - no bookings that day: the regular grid, anchored to the window start
//     and stepped by the slot interval;
//   - already booked that day (adjacency rule): only the slots immediately
//     adjacent to each contiguous booked block — the one ending exactly when
//     the block starts, and the one starting exactly when it ends. These can
//     fall off the hourly grid (a 10:00 booking with a 30 min buffer ends at
//     12:30, so 12:30 is offered).
// Every candidate then passes the same checks either way — working hours,
// sunset cutoff, minimum notice, booking conflicts and Google Calendar busy
// time — so the adjacency rule only ever removes slots.
export function computeSlotsForDate(
  params: SlotComputationParams,
): { start: string; end: string; location_id: string }[] {
  const slots: { start: string; end: string; location_id: string }[] = [];
  const slotLengthMinutes = params.serviceDurationMinutes + params.serviceBufferAfterMinutes;
  const blocks = contiguousBlocks(params.existingBookingsForDay);

  for (const location of params.candidateLocations) {
    const sunset = calculateSunset(
      location.latitude,
      location.longitude,
      new Date(`${params.date}T12:00:00Z`),
    );
    const cutoff = sunset ? addMinutes(sunset, -params.sunsetCutoffMinutes) : null;

    for (const window of params.hoursForDay) {
      const windowStart = zonedTimeToUtc(params.date, window.start_time, params.coachTimezone);
      const windowEnd = zonedTimeToUtc(params.date, window.end_time, params.coachTimezone);

      const candidateStarts: Date[] = [];
      if (blocks.length === 0) {
        // Always anchored to window.start_time and stepped by a fixed
        // interval — never resynced to wherever the last conflict ends.
        for (let cursor = windowStart; cursor < windowEnd; cursor = addMinutes(cursor, params.slotIntervalMinutes)) {
          candidateStarts.push(cursor);
        }
      } else {
        for (const block of blocks) {
          candidateStarts.push(addMinutes(block.start, -slotLengthMinutes), block.end);
        }
      }

      for (const slotStart of candidateStarts) {
        const slotEnd = addMinutes(slotStart, slotLengthMinutes);

        const withinWindow = slotStart >= windowStart && slotEnd <= windowEnd;
        // Only the riding needs daylight: the buffer after the lesson is the
        // coach packing up or travelling, so it may run past the cutoff.
        const lessonEnd = addMinutes(slotStart, params.serviceDurationMinutes);
        const beforeSunsetCutoff = !cutoff || lessonEnd <= cutoff;
        const meetsMinNotice = slotStart >= params.earliestBookableInstant;
        const noInternalConflict = !overlapsAny(slotStart, slotEnd, params.existingBookingsForDay);
        const noExternalConflict = !overlapsAnyWithBuffer(
          slotStart,
          slotEnd,
          params.externalBusyForDay,
          params.travelBufferMinutes,
        );
        const alreadyListed = slots.some(
          (s) => s.location_id === location.id && s.start === slotStart.toISOString(),
        );

        if (
          withinWindow &&
          beforeSunsetCutoff &&
          meetsMinNotice &&
          noInternalConflict &&
          noExternalConflict &&
          !alreadyListed
        ) {
          slots.push({
            start: slotStart.toISOString(),
            end: slotEnd.toISOString(),
            location_id: location.id,
          });
        }
      }
    }
  }

  return slots.sort((a, b) => a.start.localeCompare(b.start));
}

// Sessions already chosen in the same cart but not yet booked. The booking
// flow sends every one of them the moment its time is picked, and one with
// the same coach counts as one of that coach's bookings (duration plus
// buffer, back to back, one location and one bike type a day). One with another coach blocks
// nothing here: its riders aren't known yet when times are offered, and two
// coaches can teach different riders at once — checkout refuses the same
// rider in two overlapping sessions. Caller-supplied, so they can only ever
// take slots away; anything malformed is dropped.
export interface PendingSession {
  provider_id?: string;
  starts_at: string;
  ends_at: string;
  location_id: string;
  bike_type_id?: string;
}

const MAX_PENDING_SESSIONS = 50;

export function parsePendingSessions(value: unknown): PendingSession[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, MAX_PENDING_SESSIONS)
    .filter(
      (s): s is PendingSession =>
        !!s &&
        (s.provider_id === undefined || typeof s.provider_id === 'string') &&
        typeof s.starts_at === 'string' &&
        typeof s.ends_at === 'string' &&
        typeof s.location_id === 'string' &&
        (s.bike_type_id === undefined || typeof s.bike_type_id === 'string') &&
        !Number.isNaN(Date.parse(s.starts_at)) &&
        Date.parse(s.ends_at) > Date.parse(s.starts_at),
    )
    .map((s) => ({
      provider_id: s.provider_id,
      starts_at: s.starts_at,
      ends_at: s.ends_at,
      location_id: s.location_id,
      bike_type_id: s.bike_type_id,
    }));
}

// This coach's pending sessions that fall on a local day, as the coach sees
// it. One sent without a coach is taken as this coach's.
export function pendingSessionsForDay(
  pending: PendingSession[],
  day: { start: Date; end: Date },
  coachId: string,
): PendingSession[] {
  return pending.filter(
    (s) =>
      (!s.provider_id || s.provider_id === coachId) && new Date(s.starts_at) < day.end && new Date(s.ends_at) > day.start,
  );
}

// The coach's day is held to one location and one bike type: those of the
// day's first booking (get_day_lock) and of the cart's sessions on it. A
// candidate is open only if it matches every one of them.
export function dayLockAllows(
  lock: { location_id: string | null; bike_type_id: string | null } | null | undefined,
  pendingForDay: PendingSession[],
  candidate: { location_id: string; bike_type_id?: string },
): boolean {
  const held = [...(lock ? [lock] : []), ...pendingForDay];
  return held.every(
    (h) =>
      (!h.location_id || h.location_id === candidate.location_id) &&
      (!h.bike_type_id || !candidate.bike_type_id || h.bike_type_id === candidate.bike_type_id),
  );
}
