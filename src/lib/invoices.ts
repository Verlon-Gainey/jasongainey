import { callAdmin } from './adminApi';
import { SITE_URL } from './siteUrl';

// Invoices (migration provider_invoices): orders a provider makes for a
// customer, often from events already on their Google Calendar, and bills
// them for. Read and written through the manage-invoices Edge Function.

export interface CalendarEvent {
  id: string;
  summary: string;
  description: string;
  location: string;
  starts_at: string;
  ends_at: string;
  recurring: boolean;
  html_link: string | null;
  attendees: { email: string; name: string | null }[];
  /** The session it's already linked to, if any. */
  linked: {
    booking_id: string;
    order_id: string | null;
    order_number: number | null;
    order_status: string | null;
    customer_name: string | null;
  } | null;
}

export async function loadCalendarEvents(providerId: string, from: string, to: string) {
  return callAdmin<{ timezone: string; events: CalendarEvent[] }>('manage-invoices', {
    action: 'calendar_events',
    provider_id: providerId,
    from,
    to,
  });
}

export async function linkCalendarEvents(orderId: string, links: { booking_id: string; calendar_event_id: string }[]) {
  return callAdmin<{ linked: { booking_id: string; synced: boolean; replaced_event_removed: boolean | null }[] }>(
    'manage-invoices',
    { action: 'link_events', order_id: orderId, links },
  );
}

export async function sendInvoice(orderId: string, message: string) {
  return callAdmin<{ emailed: boolean }>('manage-invoices', { action: 'send', order_id: orderId, message });
}

export const invoicePayUrl = (token: string) => `${SITE_URL}/invoice/${token}`;

/** YYYY-MM-DD of an instant in a timezone. */
export function dayIn(iso: string, timeZone: string) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}

/** "Thu, Dec 10 · 10:00 AM – 12:00 PM" in a timezone. */
export function eventWhen(startsAt: string, endsAt: string, timeZone: string) {
  const day = new Date(startsAt).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone });
  const time = (iso: string) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone });
  return `${day} · ${time(startsAt)} – ${time(endsAt)}`;
}
