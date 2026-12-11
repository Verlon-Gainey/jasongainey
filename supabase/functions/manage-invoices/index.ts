// manage-invoices
//
// Backs the Invoices screen: a provider schedules sessions for a customer,
// often from events they already put on their Google Calendar by hand, and
// sends the customer an invoice to pay (migration provider_invoices).
// Providers work within their own organization; admins within any.
//
// POST actions:
//   options         — what an invoice can be made of: the providers in scope
//                     (and whether their calendar is connected), the
//                     scheduled services each offers at their price, and the
//                     locations and bike types each service is taught at.
//   calendar_events — { provider_id, from, to } (YYYY-MM-DD, in the
//                     provider's timezone) the timed events on the provider's
//                     booking calendar, each with the session it's linked to,
//                     if any. A recurring event comes back as its separate
//                     occurrences, so each can become its own session.
//   create          — { customer: { name, email, phone? }, notes?, send?, message?,
//                     sessions: [{ service_id, provider_id, location_id, bike_type_id,
//                     starts_at, ends_at, riders, calendar_event_id? }] }
//                     The order and its sessions, booked now and unpaid
//                     (create_invoice_order). A session made from a calendar
//                     event takes that event over: it's rewritten with what a
//                     booked session's event says, instead of a second event
//                     being added. send: email the invoice now.
//   link_events     — { order_id, links: [{ booking_id, calendar_event_id }] }
//                     Any order's sessions, invoiced or not: each takes over
//                     the event, which is rewritten to match the session. An
//                     event the app had added for that session is removed, as
//                     the hand-made one replaces it.
//   send            — { order_id, message? } email (or re-email) an unpaid
//                     invoice. The first time, the riders' required-forms
//                     email goes out with it.
//
// A session's event isn't rewritten until the session exists, and every
// calendar failure is recorded by sync-calendar-event like any other, so a
// Google problem never loses an invoice. Every change is in the audit log.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getStaffAccess, orderInScope, StaffAccess } from '../_shared/staffAccess.ts';
import { getActorProfile, recordAuditEvent } from '../_shared/audit.ts';
import { getValidAccessToken } from '../_shared/googleAuth.ts';
import { addressOf, isAddress } from '../_shared/emailAddress.ts';
import { loadInvoice, money, sendInvoiceEmail } from '../_shared/invoice.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

// SQLSTATEs: an exclusion constraint (a provider's overlapping sessions, or
// their day lock) and a unique one (an event already linked to a session).
const EXCLUSION = '23P01';
const UNIQUE = '23505';

const DAY_MS = 86_400_000;

function dbError(error: { code?: string; message: string }) {
  if (error.code === EXCLUSION) {
    return jsonError(
      error.message.includes('bookings_no_provider_overlap')
        ? 'One of these sessions overlaps another session already booked with that provider.'
        : error.message,
      409,
    );
  }
  if (error.code === UNIQUE && error.message.includes('bookings_one_session_per_calendar_event')) {
    return jsonError('One of those calendar events is already linked to another session.', 409);
  }
  const status =
    error.code === 'P0002' ? 404 : error.code === '42501' ? 403 : error.code === '22023' || error.code === '55000' ? 400 : 500;
  return jsonError(error.message, status);
}

async function audit(staff: StaffAccess, orderId: string, summary: string, details: Record<string, unknown>) {
  const actor = await getActorProfile(supabase, staff.userId);
  await recordAuditEvent(supabase, {
    event_type: 'order_change',
    summary,
    actor_user_id: staff.userId,
    actor_role: staff.role === 'service' ? null : staff.role,
    actor_name: actor.name,
    actor_email: actor.email,
    order_id: orderId,
    details,
  });
}

interface CalendarProvider {
  id: string;
  name: string;
  timezone: string;
  organization_id: string;
  google_calendar_id: string | null;
  google_refresh_token: string | null;
}

async function providerInScope(staff: StaffAccess, providerId: unknown): Promise<CalendarProvider | null> {
  if (typeof providerId !== 'string' || !providerId) return null;
  const { data } = await supabase
    .from('providers')
    .select('id, name, timezone, organization_id, google_calendar_id, google_refresh_token')
    .eq('id', providerId)
    .maybeSingle();
  if (!data || (staff.organizationId && data.organization_id !== staff.organizationId)) return null;
  return data as CalendarProvider;
}

const eventsUrl = (calendarId: string) =>
  `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`;

// The calendar's access token, or why there isn't one.
async function calendarAccess(provider: CalendarProvider): Promise<{ token: string } | { error: string; status: number }> {
  if (!provider.google_refresh_token || !provider.google_calendar_id) {
    return { error: `${provider.name} hasn't connected a Google Calendar.`, status: 409 };
  }
  try {
    return { token: await getValidAccessToken(provider.google_refresh_token) };
  } catch (e) {
    return { error: `Google sign-in failed for ${provider.name}: ${(e as Error).message}`, status: 502 };
  }
}

// The event, if it's on this calendar and hasn't been deleted.
async function fetchEvent(token: string, calendarId: string, eventId: string) {
  const response = await fetch(`${eventsUrl(calendarId)}/${encodeURIComponent(eventId)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 404 || response.status === 410) return null;
  if (!response.ok) throw new Error(`Google Calendar: ${await response.text()}`);
  const event = await response.json();
  return event.status === 'cancelled' ? null : event;
}

// Midnight starting a YYYY-MM-DD day in a timezone, as an instant.
function startOfDay(day: string, timeZone: string) {
  const guess = new Date(`${day}T00:00:00Z`);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(guess);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asLocal = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
  return new Date(guess.getTime() - (asLocal - guess.getTime()));
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();
  if (req.method !== 'POST') return jsonError('Method not allowed', 405);

  const staff = await getStaffAccess(req, supabase);
  if (!staff || staff.role === 'service') return jsonError('Provider or admin access required', 403);
  const body = await req.json().catch(() => ({}));

  if (body.action === 'options') {
    let providerQuery = supabase
      .from('providers')
      .select('id, name, timezone, active, organization_id, google_calendar_id, google_refresh_token, organizations(name)')
      .eq('active', true)
      .order('name');
    if (staff.organizationId) providerQuery = providerQuery.eq('organization_id', staff.organizationId);
    const [providers, offered, taughtAt, serviceLocations, bikeTypeLocations, services, locations, bikeTypes] = await Promise.all([
      providerQuery,
      supabase.from('provider_services').select('provider_id, service_id'),
      supabase.from('provider_locations').select('provider_id, location_id'),
      supabase.from('service_locations').select('service_id, location_id'),
      supabase.from('bike_type_locations').select('bike_type_id, location_id'),
      supabase
        .from('services')
        .select('id, name, duration_minutes, max_riders, sort_order, lesson_categories!inner(service_categories!inner(scheduled))')
        .eq('active', true)
        .eq('lesson_categories.service_categories.scheduled', true)
        .order('sort_order')
        .order('name'),
      supabase.from('locations').select('id, name').order('sort_order').order('name'),
      supabase.from('bike_types').select('id, name').order('sort_order').order('name'),
    ]);
    const failed = [providers, offered, taughtAt, serviceLocations, bikeTypeLocations, services, locations, bikeTypes].find((r) => r.error);
    if (failed?.error) return jsonError(failed.error.message, 500);

    const providerIds = new Set((providers.data ?? []).map((p) => p.id));
    const serviceIds = new Set((services.data ?? []).map((s) => s.id));
    const offers = (offered.data ?? []).filter((o) => providerIds.has(o.provider_id) && serviceIds.has(o.service_id));
    const prices = await Promise.all(
      offers.map((o) => supabase.rpc('lesson_price_cents', { p_service_id: o.service_id, p_provider_id: o.provider_id })),
    );

    return jsonSuccess({
      providers: ((providers.data ?? []) as any[]).map((p) => ({
        id: p.id,
        name: p.name,
        timezone: p.timezone,
        organization_name: p.organizations?.name ?? null,
        calendar_connected: !!(p.google_calendar_id && p.google_refresh_token),
        location_ids: (taughtAt.data ?? []).filter((t) => t.provider_id === p.id).map((t) => t.location_id),
      })),
      // Only what the provider can actually be booked for: priced for them.
      offers: offers
        .map((o, i) => ({ provider_id: o.provider_id, service_id: o.service_id, price_cents: prices[i].data as number | null }))
        .filter((o) => typeof o.price_cents === 'number'),
      services: ((services.data ?? []) as any[]).map((s) => ({
        id: s.id,
        name: s.name,
        duration_minutes: s.duration_minutes,
        max_riders: s.max_riders,
        location_ids: (serviceLocations.data ?? []).filter((l) => l.service_id === s.id).map((l) => l.location_id),
      })),
      locations: locations.data ?? [],
      bike_types: ((bikeTypes.data ?? []) as any[]).map((b) => ({
        id: b.id,
        name: b.name,
        location_ids: (bikeTypeLocations.data ?? []).filter((l) => l.bike_type_id === b.id).map((l) => l.location_id),
      })),
      own_provider_id: staff.coachId,
    });
  }

  // The customers this login may pick wherever the dashboard asks who a
  // customer is (New Invoice, access lists, coupons): the same people the
  // Customers page lists, scoped to the provider's organization, with the
  // phone from their most recent order where one was given. A site admin sees
  // everyone, or one organization's customers when a page names it.
  if (body.action === 'customers') {
    const organizationId =
      staff.organizationId ?? (typeof body.organization_id === 'string' && body.organization_id ? body.organization_id : null);
    const { data: people, error } = await supabase.rpc('people_directory', {
      p_search: null,
      p_organization_id: organizationId,
    });
    if (error) return jsonError(error.message, 500);

    const byEmail = new Map<string, { name: string; email: string; phone: string | null }>();
    for (const person of (people ?? []) as { display_name: string | null; email: string | null }[]) {
      const email = person.email?.trim();
      const name = person.display_name?.trim();
      if (!email || !name || byEmail.has(email.toLowerCase())) continue;
      byEmail.set(email.toLowerCase(), { name, email, phone: null });
    }

    if (byEmail.size > 0) {
      const { data: customers } = await supabase
        .from('customers')
        .select('email, phone, orders(billing_phone, created_at)')
        .in('email', [...byEmail.values()].map((c) => c.email));
      for (const customer of (customers ?? []) as any[]) {
        const entry = byEmail.get(String(customer.email ?? '').toLowerCase());
        if (!entry) continue;
        const latest = [...(customer.orders ?? [])]
          .filter((o: any) => o.billing_phone)
          .sort((a: any, b: any) => String(b.created_at).localeCompare(String(a.created_at)))[0];
        entry.phone = latest?.billing_phone ?? customer.phone ?? entry.phone;
      }
    }

    return jsonSuccess({
      customers: [...byEmail.values()].sort((a, b) => a.name.localeCompare(b.name) || a.email.localeCompare(b.email)),
    });
  }

  if (body.action === 'calendar_events') {
    const provider = await providerInScope(staff, body.provider_id);
    if (!provider) return jsonError('Provider not found', 404);
    const day = /^\d{4}-\d{2}-\d{2}$/;
    if (!day.test(String(body.from ?? '')) || !day.test(String(body.to ?? '')) || body.to < body.from) {
      return jsonError('from and to (YYYY-MM-DD) are required', 400);
    }
    const timeMin = startOfDay(body.from, provider.timezone);
    const timeMax = startOfDay(body.to, provider.timezone);
    timeMax.setTime(timeMax.getTime() + DAY_MS);
    if (timeMax.getTime() - timeMin.getTime() > 186 * DAY_MS) return jsonError('Look at six months or less at a time.', 400);

    const access = await calendarAccess(provider);
    if ('error' in access) return jsonError(access.error, access.status);

    const events: any[] = [];
    let pageToken: string | undefined;
    do {
      const url = new URL(eventsUrl(provider.google_calendar_id!));
      url.searchParams.set('timeMin', timeMin.toISOString());
      url.searchParams.set('timeMax', timeMax.toISOString());
      url.searchParams.set('singleEvents', 'true');
      url.searchParams.set('orderBy', 'startTime');
      url.searchParams.set('maxResults', '250');
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      const response = await fetch(url, { headers: { Authorization: `Bearer ${access.token}` } });
      if (!response.ok) return jsonError(`Google Calendar: ${await response.text()}`, 502);
      const page = await response.json();
      events.push(...(page.items ?? []));
      pageToken = page.nextPageToken;
    } while (pageToken && events.length < 1000);

    // Only events with a time: an all-day event isn't a session.
    const timed = events.filter((e) => e.status !== 'cancelled' && e.start?.dateTime && e.end?.dateTime);
    const { data: linked, error } = timed.length
      ? await supabase
          .from('bookings')
          .select(
            'id, google_calendar_event_id, order_items!bookings_order_item_id_fkey(orders(id, order_number, status, customers(name)))',
          )
          .in('google_calendar_event_id', timed.map((e) => e.id))
          .in('status', ['pending_payment', 'confirmed'])
      : { data: [], error: null };
    if (error) return jsonError(error.message, 500);
    const byEvent = new Map(((linked ?? []) as any[]).map((b) => [b.google_calendar_event_id, b]));

    return jsonSuccess({
      timezone: provider.timezone,
      events: timed.map((e) => {
        const booking = byEvent.get(e.id);
        const order = booking?.order_items?.orders;
        return {
          id: e.id,
          summary: e.summary ?? '',
          description: e.description ?? '',
          location: e.location ?? '',
          starts_at: new Date(e.start.dateTime).toISOString(),
          ends_at: new Date(e.end.dateTime).toISOString(),
          recurring: !!e.recurringEventId,
          html_link: e.htmlLink ?? null,
          attendees: (e.attendees ?? [])
            .filter((a: any) => !a.self && !a.organizer && a.email)
            .map((a: any) => ({ email: a.email, name: a.displayName ?? null })),
          linked: booking
            ? {
                booking_id: booking.id,
                order_id: order?.id ?? null,
                order_number: order?.order_number ?? null,
                order_status: order?.status ?? null,
                customer_name: order?.customers?.name ?? null,
              }
            : null,
        };
      }),
    });
  }

  if (body.action === 'create') {
    const customer = body.customer ?? {};
    const name = String(customer.name ?? '').trim();
    const email = addressOf(String(customer.email ?? ''));
    if (!name || !isAddress(email)) return jsonError("Enter the customer's name and a valid email address.", 400);
    const sessions = Array.isArray(body.sessions) ? body.sessions : [];
    if (sessions.length === 0) return jsonError('Add at least one session.', 400);

    // Each session's provider must be one this login may schedule, and an
    // event it takes over must really be on that provider's calendar.
    const providers = new Map<string, CalendarProvider>();
    for (const [index, session] of sessions.entries()) {
      if (!session.service_id || !session.provider_id || !session.location_id || !session.bike_type_id || !session.starts_at || !session.ends_at) {
        return jsonError(`Session ${index + 1} needs a service, provider, location, bike type and time.`, 400);
      }
      const riders = Array.isArray(session.riders) ? session.riders : [];
      for (const rider of riders) {
        rider.email = addressOf(String(rider.email ?? ''));
        if (rider.parent_email) rider.parent_email = addressOf(String(rider.parent_email));
      }
      if (riders.length === 0 || riders.some((r: any) => !String(r.name ?? '').trim() || !isAddress(r.email))) {
        return jsonError(`Session ${index + 1}: every rider needs a name and a valid email address.`, 400);
      }
      if (!providers.has(session.provider_id)) {
        const provider = await providerInScope(staff, session.provider_id);
        if (!provider) return jsonError('Provider not found', 404);
        providers.set(provider.id, provider);
      }
    }
    const eventIds = sessions.map((s: any) => s.calendar_event_id).filter(Boolean);
    if (new Set(eventIds).size !== eventIds.length) return jsonError('Each calendar event can become only one session.', 400);
    for (const [index, session] of sessions.entries()) {
      if (!session.calendar_event_id) continue;
      const provider = providers.get(session.provider_id)!;
      const access = await calendarAccess(provider);
      if ('error' in access) return jsonError(access.error, access.status);
      try {
        if (!(await fetchEvent(access.token, provider.google_calendar_id!, session.calendar_event_id))) {
          return jsonError(`Session ${index + 1}'s calendar event isn't on ${provider.name}'s calendar anymore.`, 409);
        }
      } catch (e) {
        return jsonError((e as Error).message, 502);
      }
    }

    const { data: created, error } = await supabase.rpc('create_invoice_order', {
      p: {
        organization_id: staff.organizationId,
        created_by: staff.userId,
        customer: { name, email, phone: String(customer.phone ?? '').trim() || null },
        notes: body.notes ?? null,
        sessions,
      },
    });
    if (error) return dbError(error);

    // Each session's event: the one it took over, rewritten, or a new one.
    for (const bookingId of created.booking_ids as string[]) {
      await supabase.functions.invoke('sync-calendar-event', { body: { booking_id: bookingId } });
    }

    await audit(staff, created.order_id, `Invoice #${created.order_number} created for ${name}`, {
      action: 'invoice_created',
      order_number: created.order_number,
      customer_name: name,
      customer_email: email,
      total_cents: created.total_cents,
      booking_ids: created.booking_ids,
      calendar_event_ids: eventIds,
    });

    let emailed: boolean | null = null;
    if (body.send) emailed = await sendInvoice(staff, created.order_id, body.message ?? null);
    return jsonSuccess({ ...created, emailed });
  }

  if (!body.order_id) return jsonError('order_id is required', 400);
  const { data: scoped } = await supabase
    .from('orders')
    .select(
      `id, order_number, status, invoice_token, imported_organization_id,
       order_items(bookings!bookings_order_item_id_fkey(id, status, starts_at, provider_id, google_calendar_event_id,
         providers(id, name, timezone, organization_id, google_calendar_id, google_refresh_token))),
       event_registrations(events(organization_id))`,
    )
    .eq('id', body.order_id)
    .maybeSingle();
  if (!scoped || !orderInScope(scoped, staff)) return jsonError('Order not found', 404);

  if (body.action === 'send') {
    if (!scoped.invoice_token) return jsonError('This order has no invoice.', 409);
    if (scoped.status !== 'pending') return jsonError('Only an unpaid invoice can be sent.', 409);
    const emailed = await sendInvoice(staff, scoped.id, body.message ?? null);
    return jsonSuccess({ emailed });
  }

  if (body.action === 'link_events') {
    if (scoped.status === 'cancelled' || scoped.status === 'failed') return jsonError('This order has been cancelled.', 409);
    const links = Array.isArray(body.links) ? body.links : [];
    if (links.length === 0) return jsonError('Choose a calendar event for at least one session.', 400);
    const eventIds = links.map((l: any) => l.calendar_event_id);
    if (eventIds.some((id: unknown) => typeof id !== 'string' || !id) || new Set(eventIds).size !== eventIds.length) {
      return jsonError('Each session needs its own calendar event.', 400);
    }
    const bookings = new Map(
      ((scoped as any).order_items ?? []).flatMap((item: any) => (item.bookings ?? []).map((b: any) => [b.id, b])),
    ) as Map<string, any>;

    const results = [];
    for (const link of links) {
      const booking = bookings.get(link.booking_id);
      if (!booking) return jsonError('Session not found on this order', 404);
      if (booking.status !== 'confirmed') return jsonError('Only a scheduled session can be linked to an event.', 409);
      if (booking.google_calendar_event_id === link.calendar_event_id) continue;
      const provider = booking.providers as CalendarProvider;
      const access = await calendarAccess(provider);
      if ('error' in access) return jsonError(access.error, access.status);
      try {
        if (!(await fetchEvent(access.token, provider.google_calendar_id!, link.calendar_event_id))) {
          return jsonError(`That event isn't on ${provider.name}'s calendar anymore.`, 409);
        }
      } catch (e) {
        return jsonError((e as Error).message, 502);
      }

      const { error } = await supabase
        .from('bookings')
        .update({ google_calendar_event_id: link.calendar_event_id })
        .eq('id', booking.id)
        .eq('status', 'confirmed');
      if (error) return dbError(error);

      // The event the app had added for this session is now a duplicate.
      let replacedRemoved: boolean | null = null;
      if (booking.google_calendar_event_id) {
        const response = await fetch(`${eventsUrl(provider.google_calendar_id!)}/${encodeURIComponent(booking.google_calendar_event_id)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${access.token}` },
        }).catch(() => null);
        replacedRemoved = !!response && (response.ok || response.status === 404 || response.status === 410);
      }

      const { data: synced, error: syncError } = await supabase.functions.invoke('sync-calendar-event', {
        body: { booking_id: booking.id },
      });
      results.push({
        booking_id: booking.id,
        calendar_event_id: link.calendar_event_id,
        synced: !syncError && synced?.synced === true,
        replaced_event_removed: replacedRemoved,
      });
    }

    if (results.length > 0) {
      await audit(staff, scoped.id, `Calendar events linked to order #${scoped.order_number}`, {
        action: 'calendar_events_linked',
        order_number: scoped.order_number,
        links: results,
      });
    }
    return jsonSuccess({ linked: results });
  }

  return jsonError('Unknown action', 400);
});

// Emails the invoice, notes when, and the first time also sends the riders
// their required-forms email. Whether the invoice email went.
async function sendInvoice(staff: StaffAccess, orderId: string, message: unknown): Promise<boolean> {
  const invoice = await loadInvoice(supabase, { orderId });
  if (!invoice) return false;
  const note = typeof message === 'string' && message.trim() ? message.trim().slice(0, 2000) : null;
  const status = await sendInvoiceEmail(supabase, invoice, note);
  if (status !== 'sent') return false;

  await supabase.from('orders').update({ invoice_sent_at: new Date().toISOString() }).eq('id', orderId);
  if (!invoice.sent_at) {
    await supabase.functions.invoke('send-required-forms-email', { body: { order_id: orderId } });
  }
  await audit(staff, orderId, `Invoice #${invoice.order_number} ${invoice.sent_at ? 'sent again' : 'sent'} to ${invoice.customer.name}`, {
    action: 'invoice_sent',
    order_number: invoice.order_number,
    customer_email: invoice.customer.email,
    amount_due: money(invoice.amount_due_cents),
    message: note,
  });
  return true;
}
