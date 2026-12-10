// get-dashboard
//
// Backs the Admin and Coach dashboard home pages:
//   attention — what needs doing, most urgent first: riders missing forms
//     for lessons in the next 14 days, unpaid check orders, calendars not
//     connected, card payments off, incomplete provider setup, and emails or
//     calendar syncs that failed in the last 7 days. Calendars, locations and
//     weekly hours only matter to a provider of scheduled services (a coach);
//     one whose services are only bought (a painter) isn't asked for them.
//   upcoming  — confirmed lessons in the next 7 days, with forms and payment
//   numbers   — lessons this week (Monday–Sunday) and this month by lesson
//     date, revenue from paid orders placed this month, and outstanding
//     check payments
//
// Coaches see their own organization (and their own calendar and setup);
// admins see every organization, or one chosen with organization_id. Weeks
// and months follow the coach's timezone, or Pacific time for admins.
//
//   offerings — { lessons, events }: whether any active provider in scope
//     provides a scheduled service, and whether there are events. The page
//     shows its lesson-focused parts only when there are lessons.
//
// POST { organization_id?, action? } — action 'scope' returns only offerings,
// for the dashboard menu.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getStaffAccess, organizationsOfOrder } from '../_shared/staffAccess.ts';
import { declinedForms, formsYearReader, loadSignedForms, riderForms } from '../_shared/formsStatus.ts';
import { getDayOfWeekInTimezone, localDayBounds, todayInTimezone } from '../_shared/availabilityCore.ts';
import { organizationTimezone } from '../_shared/siteSettings.ts';
import { lessonLabel } from '../_shared/lessonLabel.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const DAY_MS = 86_400_000;

const EMAIL_LABELS: Record<string, string> = {
  required_forms: 'Required Forms',
  purchase_confirmation: 'Order Confirmation',
  order_updated: 'Order Updated',
  order_cancelled: 'Order Cancelled',
  invoice: 'Invoice',
  provider_invite: 'Provider Invite',
  coach_invite: 'Coach Invite', // sent before coaches became providers
};

const SYNC_ACTION_LABELS: Record<string, string> = {
  sign_in: 'Google sign-in',
  create: 'Adding lesson',
  update: 'Updating lesson',
  remove: 'Removing lesson',
};

type Severity = 'critical' | 'warning';

interface AttentionItem {
  kind: string;
  severity: Severity;
  title: string;
  detail?: string;
  action?: { label: string; to: string };
  items: { text: string; to?: string }[];
}

const plural = (count: number, word: string, many = `${word}s`) => (count === 1 ? word : many);
const money = (cents: number) =>
  `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const listJoin = (words: string[]) =>
  words.length <= 1 ? words.join('') : `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`;

function addDays(date: string, days: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function formatWhen(iso: string, timeZone: string) {
  return new Date(iso).toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone,
  });
}

function formatDay(iso: string, timeZone: string) {
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();
  if (req.method !== 'POST') return jsonError('Method not allowed', 405);

  const staff = await getStaffAccess(req, supabase);
  if (!staff || staff.role === 'service') return jsonError('Coach or admin access required', 403);
  const isAdmin = staff.role === 'admin';
  const body = await req.json().catch(() => ({}));

  // ---------- Scope ----------
  const { data: organizationRows } = await supabase.from('organizations').select('id, name').order('name');
  const organizations = organizationRows ?? [];
  const orgNames = new Map(organizations.map((o) => [o.id, o.name]));
  const requestedOrg = isAdmin && typeof body.organization_id === 'string' && body.organization_id ? body.organization_id : null;
  const scopeOrgId: string | null = staff.organizationId ?? requestedOrg;
  if (scopeOrgId && !orgNames.has(scopeOrgId)) return jsonError('Organization not found', 404);

  const orgInScope = (orgId: string | null | undefined) => !scopeOrgId || orgId === scopeOrgId;
  const orderInScope = (order: any) => {
    if (!scopeOrgId) return true;
    const orgs = organizationsOfOrder(order);
    return orgs.length > 0 && orgs.every((id) => id === scopeOrgId);
  };

  const { data: coachRows } = await supabase
    .from('providers')
    .select('id, name, active, timezone, organization_id, google_refresh_token, google_calendar_id')
    .order('name');
  const activeCoaches = (coachRows ?? []).filter((c) => c.active && orgInScope(c.organization_id));
  const ownCoach = staff.coachId ? (coachRows ?? []).find((c) => c.id === staff.coachId) ?? null : null;
  // Providers holding a type whose services are scheduled (a coach): only
  // they need a calendar, locations and weekly hours. A provider who only
  // does services that are bought (a painter) needs none of those.
  const { data: positionRows } = await supabase
    .from('provider_positions')
    .select('provider_id, provider_types(service_categories(scheduled))');
  const schedulingProviders = new Set(
    ((positionRows ?? []) as any[])
      .filter((p) => (p.provider_types?.service_categories ?? []).some((c: any) => c.scheduled))
      .map((p) => p.provider_id as string),
  );
  const schedules = (c: { id: string }) => schedulingProviders.has(c.id);

  // What the dashboard is about: lesson-focused parts (upcoming lessons,
  // lesson counts, the calendar, scheduling, packages…) are shown only when an
  // active provider in scope provides a service that is scheduled, and the
  // riders' forms parts only when there are lessons or events to sign for.
  const { data: providedRows } = activeCoaches.length
    ? await supabase
        .from('provider_services')
        .select('services!inner(active, lesson_categories!inner(service_categories!inner(scheduled)))')
        .in('provider_id', activeCoaches.map((c) => c.id))
        .eq('services.active', true)
        .eq('services.lesson_categories.service_categories.scheduled', true)
        .limit(1)
    : { data: [] };
  const offersLessons = (providedRows ?? []).length > 0;
  let eventsQuery = supabase.from('events').select('id', { count: 'exact', head: true });
  if (scopeOrgId) eventsQuery = eventsQuery.eq('organization_id', scopeOrgId);
  const { count: eventCount } = await eventsQuery;
  const offerings = { lessons: offersLessons, events: (eventCount ?? 0) > 0 };
  // The menu only needs to know what's offered, not the dashboard itself.
  if (body.action === 'scope') return jsonSuccess({ offerings });
  // A coach's own clock; an admin's (even one who also coaches) is the
  // organization they're looking at, or the site's across every organization.
  const timezone = (!isAdmin && ownCoach?.timezone) || (await organizationTimezone(supabase, scopeOrgId));

  // ---------- Periods (in the dashboard's timezone) ----------
  const now = new Date();
  const today = todayInTimezone(timezone, now);
  const weekStartDate = addDays(today, -((getDayOfWeekInTimezone(today, timezone) + 6) % 7));
  const weekEndDate = addDays(weekStartDate, 6);
  const weekStart = localDayBounds(weekStartDate, timezone).start;
  const weekEnd = localDayBounds(weekEndDate, timezone).end;
  const monthStartDate = `${today.slice(0, 7)}-01`;
  const monthEndDate = addDays(`${addDays(monthStartDate, 32).slice(0, 7)}-01`, -1);
  const monthStart = localDayBounds(monthStartDate, timezone).start;
  const monthEnd = localDayBounds(monthEndDate, timezone).end;
  const upcomingEnd = new Date(now.getTime() + 7 * DAY_MS);
  const formsEnd = new Date(now.getTime() + 14 * DAY_MS);
  const rangeStart = new Date(Math.min(weekStart.getTime(), monthStart.getTime(), now.getTime()));
  const rangeEnd = new Date(Math.max(weekEnd.getTime(), monthEnd.getTime(), formsEnd.getTime()));

  // ---------- Lessons ----------
  const { data: bookingRows, error: bookingsError } = await supabase
    .from('bookings')
    .select(
      `id, starts_at,
       providers(id, name, timezone, organization_id),
       locations(name), services(name), bike_types(name),
       riders(name, email),
       order_items!bookings_order_item_id_fkey(orders(id, order_number, status, payment_provider))`,
    )
    .eq('status', 'confirmed')
    .gte('starts_at', rangeStart.toISOString())
    .lt('starts_at', rangeEnd.toISOString())
    .order('starts_at');
  if (bookingsError) return jsonError(bookingsError.message, 500);

  const bookings = ((bookingRows ?? []) as any[]).filter(
    (b) => orgInScope(b.providers?.organization_id) && b.order_items?.orders?.status !== 'cancelled',
  );
  const formsYear = await formsYearReader(supabase);
  const years = [...new Set(bookings.map((b) => formsYear(b.starts_at, b.providers?.organization_id)))] as number[];
  const { signed } = await loadSignedForms(supabase, years);

  const lessons = bookings.map((b) => {
    const year = formsYear(b.starts_at, b.providers?.organization_id);
    let ridersComplete = 0;
    let declined = 0;
    const declinedNames = new Set<string>();
    const order = b.order_items?.orders;
    for (const rider of b.riders ?? []) {
      const forms = riderForms(signed, rider.name, rider.email, year, b.providers?.organization_id, order?.id);
      if (forms.every((f) => f.completed)) ridersComplete++;
      const names = declinedForms(forms);
      if (names.length) declined++;
      names.forEach((name) => declinedNames.add(name));
    }
    return {
      booking_id: b.id as string,
      starts_at: b.starts_at as string,
      timezone: b.providers.timezone as string,
      service_name: lessonLabel((b.services?.name as string) ?? 'Lesson', b.bike_types?.name),
      location_name: (b.locations?.name as string) ?? null,
      provider_name: (b.providers?.name as string) ?? null,
      organization_name: orgNames.get(b.providers?.organization_id) ?? null,
      order_number: (order?.order_number as number) ?? null,
      order_status: (order?.status as string) ?? null,
      payment_provider: (order?.payment_provider as string) ?? null,
      riders_total: (b.riders ?? []).length as number,
      riders_complete: ridersComplete,
      declined,
      declined_forms: [...declinedNames],
    };
  });
  const startsBetween = (lesson: { starts_at: string }, from: Date, to: Date) => {
    const t = new Date(lesson.starts_at).getTime();
    return t >= from.getTime() && t < to.getTime();
  };

  // ---------- Orders: revenue and unpaid checks ----------
  const { data: orderRows, error: ordersError } = await supabase
    .from('orders')
    .select(
      `id, order_number, status, total_cents, payment_provider, created_at, imported_organization_id, customers(name),
       order_items(bookings!bookings_order_item_id_fkey(providers(organization_id)),
         providers!order_items_provider_id_fkey(organization_id)),
       event_registrations(events(organization_id))`,
    )
    .or(
      `and(status.eq.paid,created_at.gte.${monthStart.toISOString()},created_at.lt.${monthEnd.toISOString()}),and(payment_provider.eq.check,status.eq.pending)`,
    );
  if (ordersError) return jsonError(ordersError.message, 500);
  const orders = ((orderRows ?? []) as any[]).filter(orderInScope);
  const paidThisMonth = orders.filter(
    (o) => o.status === 'paid' && new Date(o.created_at) >= monthStart && new Date(o.created_at) < monthEnd,
  );
  const unpaidChecks = orders
    .filter((o) => o.payment_provider === 'check' && o.status === 'pending')
    .sort((a, b) => a.order_number - b.order_number);
  const sumCents = (rows: any[]) => rows.reduce((total, o) => total + (o.total_cents ?? 0), 0);

  // ---------- Needs attention ----------
  const attention: AttentionItem[] = [];

  const formsDue = lessons.filter(
    (l) => startsBetween(l, now, formsEnd) && (l.riders_total === 0 || l.riders_complete < l.riders_total),
  );
  if (formsDue.length > 0) {
    const ridersMissing = formsDue.reduce((total, l) => total + (l.riders_total - l.riders_complete), 0);
    attention.push({
      kind: 'forms_missing',
      severity: 'warning',
      title: 'Riders missing required forms',
      detail: `${formsDue.length} ${plural(formsDue.length, 'lesson')} in the next 14 days${
        ridersMissing > 0 ? `, ${ridersMissing} ${plural(ridersMissing, 'rider')} still to sign` : ''
      }.`,
      items: formsDue.map((l) => ({
        text: `${formatWhen(l.starts_at, l.timezone)} · ${l.service_name}${l.order_number ? ` · Order #${l.order_number}` : ''} · ${
          l.riders_total === 0 ? 'no riders yet' : `${l.riders_complete} of ${l.riders_total} riders done`
        }`,
        to: l.order_number ? `/forms-status?order=${l.order_number}` : undefined,
      })),
    });
  }

  // Of the riders missing a form, the ones who look like they DID sign, just
  // under another email address. Eight of the 26 riders on one legacy order
  // are this, and each is a false negative on the gate.
  //
  // Only same-name candidates are offered here. A signature at the same
  // address under a DIFFERENT name is usually a household member — often the
  // parent who signed for a child — and linking those is exactly the mistake
  // the name-and-email rule prevents. Those are left to the Forms Status
  // page, where there is room to look before deciding.
  const mismatches: { text: string; link: Record<string, string> }[] = [];
  for (const lesson of formsDue) {
    const booking = bookings.find((b) => b.id === lesson.booking_id);
    for (const rider of booking?.riders ?? []) {
      const organizationId = booking?.providers?.organization_id ?? null;
      const forms = riderForms(signed, rider.name, rider.email, formsYear(lesson.starts_at, organizationId), organizationId, booking?.order_items?.orders?.id);
      if (forms.every((f) => f.completed)) continue;
      const { data } = await supabase.rpc('form_signature_candidates', {
        p_name: rider.name,
        p_email: rider.email,
        p_year: formsYear(lesson.starts_at, organizationId),
        // This organization's signatures. Another organization's waiver is
        // not a candidate for this lesson — it releases somebody else.
        p_organization_id: organizationId,
      });
      const sameName = ((data ?? []) as any[]).filter((c) => c.kind === 'same_name' && !c.already_linked);
      if (sameName.length === 0) continue;
      const signature = sameName[0];
      mismatches.push({
        text:
          `${rider.name} signed as ${signature.rider_email} but is listed as ${rider.email}` +
          `${lesson.order_number ? ` · Order #${lesson.order_number}` : ''}`,
        link: {
          signed_name: signature.rider_name,
          signed_email: signature.rider_email,
          listed_name: rider.name,
          listed_email: rider.email,
        },
      });
    }
  }
  if (mismatches.length > 0) {
    attention.push({
      kind: 'forms_identity_mismatch',
      severity: 'warning',
      title:
        mismatches.length === 1
          ? 'A rider signed under a different email'
          : `${mismatches.length} riders signed under a different email`,
      detail:
        'Their forms exist but are not counted, because a rider is matched by name AND email — households share ' +
        'one address, so email alone would let one person\'s waiver cover everybody at it. Confirm it is the same ' +
        'person and the form counts immediately.',
      items: mismatches,
    });
  }

  if (unpaidChecks.length > 0) {
    attention.push({
      kind: 'unpaid_checks',
      severity: 'warning',
      title: 'Unpaid check orders',
      detail: `${unpaidChecks.length} ${plural(unpaidChecks.length, 'order')} · ${money(sumCents(unpaidChecks))} outstanding.`,
      items: unpaidChecks.map((o) => ({
        text: `Order #${o.order_number} · ${o.customers?.name ?? 'Customer'} · ${money(o.total_cents)}`,
        to: `/orders?q=${o.order_number}`,
      })),
    });
  }

  // Riders waiting on this coach to say yes or no. Only the coach teaching
  // the lesson can answer, so this is the only place the request is visible —
  // there is no admin queue behind it to catch what a coach misses, which is
  // why it is 'critical' rather than a note: a customer is waiting, and the
  // request stops being answerable the moment the lesson starts.
  if (ownCoach) {
    const { data: seatRequests } = await supabase.rpc('provider_pending_seat_requests', {
      p_provider_id: ownCoach.id,
    });
    if ((seatRequests ?? []).length > 0) {
      // The RPC names the lesson but not its bike; look that up per booking.
      const { data: seatBookings } = await supabase
        .from('bookings')
        .select('id, bike_types(name)')
        .in('id', [...new Set((seatRequests ?? []).map((r: any) => r.booking_id))]);
      const bikeOf = new Map(((seatBookings ?? []) as any[]).map((b) => [b.id, b.bike_types?.name ?? null]));
      attention.push({
        kind: 'seat_requests',
        severity: 'critical',
        title:
          (seatRequests ?? []).length === 1
            ? 'A rider is waiting to join a lesson'
            : `${(seatRequests ?? []).length} riders are waiting to join lessons`,
        detail:
          'Each of these would be one more rider than the lesson takes. Nothing is charged until you approve it, ' +
          'and the request expires when the lesson starts.',
        items: (seatRequests ?? []).map((r: any) => ({
          text:
            `${r.rider_name} · ${lessonLabel(r.service_name, bikeOf.get(r.booking_id))} · ` +
            `${new Date(r.starts_at).toLocaleString('en-US', {
              weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
              timeZone: timezone,
            })} · ${r.seated_riders} riders now · $${(r.price_cents / 100).toFixed(2)}`,
          // Answerable where it is read: the coach does not have to go
          // looking for the lesson to say yes or no to one rider.
          decide: { request_id: r.id, rider_name: r.rider_name },
        })),
      });
    }
  }

  // Lessons booked on a bike type restricted at their location, waiting on
  // this coach to approve them (migration 20261113174256). Only the coach
  // teaching the lesson can, so like seat requests this is 'critical': the
  // customer has paid and is waiting to hear.
  if (ownCoach) {
    const { data: approvals } = await supabase.rpc('provider_pending_booking_approvals', {
      p_provider_id: ownCoach.id,
    });
    if ((approvals ?? []).length > 0) {
      attention.push({
        kind: 'booking_approvals',
        severity: 'critical',
        title:
          (approvals ?? []).length === 1
            ? 'A lesson is waiting for your approval'
            : `${(approvals ?? []).length} lessons are waiting for your approval`,
        detail:
          'Each is on a bike type restricted at its location. The customer has paid and was told you would reach ' +
          'out with their options. Approve it once it can go ahead; to change or cancel it, open the order.',
        items: (approvals ?? []).map((r: any) => ({
          text:
            `${r.customer_name ?? 'Customer'} · ${lessonLabel(r.service_name, r.bike_type_name)} · ` +
            `${r.location_name ?? 'No location'} · ${new Date(r.starts_at).toLocaleString('en-US', {
              weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
              timeZone: timezone,
            })}${r.order_number ? ` · order #${r.order_number}` : ''}`,
          to: r.order_number ? `/orders?q=${r.order_number}` : undefined,
          approve: { booking_id: r.booking_id },
        })),
      });
    }
  }

  // Card charges with no order that weren't reversed: the sweep should void
  // or refund them after 30 minutes, so 45 minutes on, or a failed reversal,
  // needs a person. One an admin resolved by hand on the Payments page is
  // settled and stops being asked about.
  const staleCutoff = new Date(Date.now() - 45 * 60 * 1000).toISOString();
  const { data: strandedRows } = await supabase
    .from('payment_attempts')
    .select('organization_id, payment_type, environment, amount_cents, created_at, reversal_error, customer_email')
    .is('order_id', null)
    .is('resolved_at', null)
    .not('status', 'in', '(voided,refunded)')
    .or(`and(status.in.(approved,held),created_at.lt.${staleCutoff}),reversal_error.not.is.null`);
  const stranded = (strandedRows ?? []).filter((a: any) => orgInScope(a.organization_id));
  if (stranded.length > 0) {
    const processor: Record<string, string> = { authnet: 'Authorize.net', stripe: 'Stripe' };
    attention.push({
      kind: 'payments_not_reversed',
      severity: 'critical',
      title: "Card charges that couldn't be reversed",
      detail: `${stranded.length} ${plural(stranded.length, 'charge')} with no order · ${money(sumCents(stranded))}. Reverse ${
        stranded.length === 1 ? 'it' : 'them'
      } from Payments or in the payment processor.`,
      action: { label: 'Payments', to: '/payments?status=attention' },
      items: stranded.map((a: any) => ({
        text: `${money(a.amount_cents)} · ${processor[a.payment_type] ?? a.payment_type} · ${new Date(a.created_at).toLocaleString('en-US', {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          timeZone: timezone,
        })}${a.customer_email ? ` · ${a.customer_email}` : ''}${a.reversal_error ? ` · ${a.reversal_error}` : ''}`,
        to: '/payments?status=attention',
      })),
    });
  }

  if (isAdmin) {
    const notConnected = activeCoaches.filter((c) => schedules(c) && !(c.google_refresh_token && c.google_calendar_id));
    if (notConnected.length > 0) {
      attention.push({
        kind: 'calendar_not_connected',
        severity: 'warning',
        title: 'Calendars not connected',
        detail: `New bookings for ${notConnected.length === 1 ? 'this coach' : 'these coaches'} aren't added to Google Calendar, and their busy time isn't checked.`,
        action: { label: 'Connect calendars', to: '/google-connect' },
        items: notConnected.map((c) => ({
          text: scopeOrgId ? c.name : `${c.name} · ${orgNames.get(c.organization_id) ?? 'No organization'}`,
        })),
      });
    }
  } else if (ownCoach && schedules(ownCoach) && !(ownCoach.google_refresh_token && ownCoach.google_calendar_id)) {
    attention.push({
      kind: 'calendar_not_connected',
      severity: 'warning',
      title: "Your Google Calendar isn't connected",
      detail: "New bookings aren't added to your calendar, and your busy time isn't checked when customers book.",
      action: { label: 'Connect my calendar', to: '/google-connect' },
      items: [],
    });
  }

  const { data: cardMethods } = await supabase
    .from('organization_payment_methods')
    .select('organization_id, environment')
    .eq('enabled', true)
    .eq('kind', 'online');
  const withCards = new Set((cardMethods ?? []).map((m) => m.organization_id));
  const cardsOff = organizations.filter((o) => orgInScope(o.id) && !withCards.has(o.id));
  if (cardsOff.length > 0) {
    attention.push(
      isAdmin
        ? {
            kind: 'card_payments_off',
            severity: 'critical',
            title: 'Card payments are off',
            detail: `Customers of ${cardsOff.length === 1 ? 'this organization' : 'these organizations'} can't pay by card.`,
            action: { label: 'Payment Methods', to: '/admin/payment-methods' },
            items: cardsOff.map((o) => ({ text: o.name })),
          }
        : {
            kind: 'card_payments_off',
            severity: 'critical',
            title: `Card payments are off for ${cardsOff[0].name}`,
            detail: "Customers can't pay by card. An admin sets up payment methods.",
            items: [],
          },
    );
  }

  // Sandbox credentials in use: bookings go through, but nobody is charged.
  const sandboxOrgs = new Set((cardMethods ?? []).filter((m) => m.environment === 'sandbox').map((m) => m.organization_id));
  const testMode = organizations.filter((o) => orgInScope(o.id) && sandboxOrgs.has(o.id));
  if (testMode.length > 0) {
    attention.push(
      isAdmin
        ? {
            kind: 'card_payments_test_mode',
            severity: 'critical',
            title: 'Card payments are in test mode',
            detail: `Customers of ${testMode.length === 1 ? 'this organization' : 'these organizations'} aren't charged: card payments use Sandbox credentials.`,
            action: { label: 'Payment Methods', to: '/admin/payment-methods' },
            items: testMode.map((o) => ({ text: o.name })),
          }
        : {
            kind: 'card_payments_test_mode',
            severity: 'critical',
            title: `Card payments are in test mode for ${testMode[0].name}`,
            detail: "Customers aren't charged. An admin sets up payment methods.",
            items: [],
          },
    );
  }

  const setupCoaches = isAdmin ? activeCoaches : ownCoach ? [ownCoach] : [];
  if (setupCoaches.length > 0) {
    const ids = setupCoaches.map((c) => c.id);
    const [taught, places, hours] = await Promise.all([
      supabase.from('provider_services').select('provider_id').in('provider_id', ids),
      supabase.from('provider_locations').select('provider_id').in('provider_id', ids),
      supabase.from('provider_weekly_hours').select('provider_id').in('provider_id', ids),
    ]);
    const has = (result: { data: { provider_id: string }[] | null }) => new Set((result.data ?? []).map((r) => r.provider_id));
    const [hasLessons, hasLocations, hasHours] = [has(taught), has(places), has(hours)];
    // A coach needs lessons, locations and weekly hours to be booked; a
    // provider of services that are only bought needs just the services.
    const incomplete = setupCoaches
      .map((c) => ({
        coach: c,
        scheduled: schedules(c),
        missing: [
          !hasLessons.has(c.id) && (schedules(c) ? 'lessons' : 'services'),
          schedules(c) && !hasLocations.has(c.id) && 'locations',
          schedules(c) && !hasHours.has(c.id) && 'weekly hours',
        ].filter(Boolean) as string[],
      }))
      .filter((x) => x.missing.length > 0);
    if (incomplete.length > 0) {
      const allCoaches = incomplete.every((x) => x.scheduled);
      const noCoaches = incomplete.every((x) => !x.scheduled);
      attention.push(
        isAdmin
          ? {
              kind: 'setup_incomplete',
              severity: 'warning',
              title: allCoaches ? 'Coach setup incomplete' : 'Provider setup incomplete',
              detail: allCoaches
                ? "Customers can't book a coach without lessons, locations and weekly hours."
                : noCoaches
                  ? "Customers can't order from a provider who offers no services."
                  : "Customers can't book a coach without lessons, locations and weekly hours, or order from a provider who offers no services.",
              items: incomplete.map((x) => ({
                text: `${x.coach.name}: no ${listJoin(x.missing)}`,
                to: `/admin/providers/${x.coach.id}`,
              })),
            }
          : {
              kind: 'setup_incomplete',
              severity: 'warning',
              title: incomplete[0].scheduled ? 'Your teaching setup is incomplete' : 'Your setup is incomplete',
              detail: `You have no ${listJoin(incomplete[0].missing)}, so customers can't ${
                incomplete[0].scheduled ? 'book you' : 'order from you'
              }. An admin can set these up.`,
              items: [],
            },
      );
    }
  }

  const weekAgo = new Date(now.getTime() - 7 * DAY_MS).toISOString();
  const [{ data: failedEmails }, { data: failedSyncs }] = await Promise.all([
    supabase
      .from('audit_log')
      .select('id, occurred_at, order_id, details')
      .eq('event_type', 'email')
      .filter('details->>status', 'eq', 'failed')
      .gte('occurred_at', weekAgo)
      .order('id', { ascending: false }),
    supabase
      .from('audit_log')
      .select('id, occurred_at, order_id, details')
      .eq('event_type', 'calendar_sync')
      .filter('details->>status', 'eq', 'failed')
      .gte('occurred_at', weekAgo)
      .order('id', { ascending: false }),
  ]);

  // Emails belong to an organization through their order. Emails with no
  // order (e.g. coach invites) only show when viewing every organization.
  const emailOrderIds = [...new Set((failedEmails ?? []).map((e) => e.order_id).filter(Boolean))] as string[];
  const emailOrders = new Map<string, { number: number; inScope: boolean }>();
  if (emailOrderIds.length > 0) {
    const { data } = await supabase
      .from('orders')
      .select(
        'id, order_number, imported_organization_id, ' +
          'order_items(bookings!bookings_order_item_id_fkey(providers(organization_id)), providers!order_items_provider_id_fkey(organization_id)), ' +
          'event_registrations(events(organization_id))',
      )
      .in('id', emailOrderIds);
    for (const o of (data ?? []) as any[]) emailOrders.set(o.id, { number: o.order_number, inScope: orderInScope(o) });
  }
  const emailsInScope = (failedEmails ?? []).filter((e) =>
    e.order_id ? emailOrders.get(e.order_id)?.inScope : !scopeOrgId,
  );
  if (emailsInScope.length > 0) {
    attention.push({
      kind: 'emails_failed',
      severity: 'critical',
      title: 'Emails failed to send',
      detail: `${emailsInScope.length} in the last 7 days.`,
      action: isAdmin ? { label: 'Audit Log', to: '/admin/audit-log' } : undefined,
      items: emailsInScope.map((e) => {
        const d = (e.details ?? {}) as Record<string, any>;
        const orderNumber = e.order_id ? emailOrders.get(e.order_id)?.number : undefined;
        return {
          text: `${EMAIL_LABELS[d.email_type] ?? 'Email'} to ${d.recipient_email ?? 'unknown'} · ${formatDay(e.occurred_at, timezone)}${
            orderNumber ? ` · Order #${orderNumber}` : ''
          }`,
          to: orderNumber ? `/orders?q=${orderNumber}` : undefined,
        };
      }),
    });
  }

  const syncsInScope = (failedSyncs ?? []).filter((s) => orgInScope((s.details as any)?.organization_id));
  if (syncsInScope.length > 0) {
    attention.push({
      kind: 'calendar_sync_failed',
      severity: 'critical',
      title: 'Calendar sync failed',
      detail: `${syncsInScope.length} in the last 7 days. Those lessons may be missing or out of date on Google Calendar.`,
      action: isAdmin ? { label: 'Audit Log', to: '/admin/audit-log' } : undefined,
      items: syncsInScope.map((s) => {
        const d = (s.details ?? {}) as Record<string, any>;
        return {
          text: `${SYNC_ACTION_LABELS[d.action] ?? 'Sync'} failed${d.provider_name ? ` · ${d.provider_name}` : ''}${
            d.order_number ? ` · Order #${d.order_number}` : ''
          } · ${formatDay(s.occurred_at, timezone)}`,
          to: d.order_number ? `/orders?q=${d.order_number}` : undefined,
        };
      }),
    });
  }

  attention.sort((a, b) => Number(b.severity === 'critical') - Number(a.severity === 'critical'));

  return jsonSuccess({
    role: staff.role,
    organizations: isAdmin ? organizations : [],
    organization_id: scopeOrgId,
    organization_name: scopeOrgId ? orgNames.get(scopeOrgId) ?? null : null,
    timezone,
    offerings,
    attention,
    upcoming: lessons.filter((l) => startsBetween(l, now, upcomingEnd)),
    numbers: {
      week_start: weekStartDate,
      week_end: weekEndDate,
      month_start: monthStartDate,
      lessons_this_week: lessons.filter((l) => startsBetween(l, weekStart, weekEnd)).length,
      lessons_this_month: lessons.filter((l) => startsBetween(l, monthStart, monthEnd)).length,
      revenue_this_month_cents: sumCents(paidThisMonth),
      paid_orders_this_month: paidThisMonth.length,
      outstanding_checks_count: unpaidChecks.length,
      outstanding_checks_cents: sumCents(unpaidChecks),
    },
  });
});
