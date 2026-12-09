// The Google Calendar event for a booking: each rider (Rider 1 first) with a
// link to their own required forms, and a link to the order's Forms Status
// page, where the coach can confirm every rider's forms in one place.
//
// The title carries the organization's calendar_event_prefix when it has one
// (migration 0052), so a non-production environment can mark its events as
// test data on what may be the coach's own calendar. Null means no prefix,
// which is what production gets.
// Pure — shared by sync-calendar-event and its tests.
import { lessonLabel } from './lessonLabel.ts';

export function buildCalendarEvent(booking: any, siteUrl: string) {
  const riders = [...(booking.riders ?? [])].sort(
    (a: any, b: any) =>
      Number(!!b.is_primary) - Number(!!a.is_primary) || String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')),
  );

  const riderLines = riders
    .map((r: any) => {
      const formsLink = `${siteUrl}/required-forms?name=${encodeURIComponent(r.name)}&email=${encodeURIComponent(r.email)}`;
      return `${r.name} — ${r.email}\n  Forms: ${formsLink}`;
    })
    .join('\n\n');

  const orderNumber = booking.order_items?.orders?.order_number;
  const formsStatusUrl = orderNumber ? `${siteUrl}/forms-status?order=${orderNumber}` : `${siteUrl}/forms-status`;

  const title = `${lessonLabel(booking.services?.name, booking.bike_types?.name)} — ${booking.locations?.name}`;
  // Trimmed so the stored value can't introduce double spacing, and blank is
  // treated as absent even though the column's check should prevent it.
  const prefix = (booking.providers?.organizations?.calendar_event_prefix ?? '').trim();

  return {
    summary: prefix ? `${prefix} ${title}` : title,
    description: `Riders:\n\n${riderLines}\n\nForms Status: ${formsStatusUrl}`,
    start: { dateTime: booking.starts_at },
    end: { dateTime: booking.ends_at },
    attendees: riders.map((r: any) => ({ email: r.email, displayName: r.name })),
  };
}
