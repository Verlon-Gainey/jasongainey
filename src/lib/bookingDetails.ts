import { useEffect, useState } from 'react';
import { supabase } from './supabaseClient';
import { BookingCart } from './bookingCart';
import { lessonLabel } from './lessonLabel';

export interface SessionDetails {
  // Set when this lesson has its own riders rather than the order's shared list.
  riders?: { name: string; email: string }[];
  service?: { id: string; name: string; duration_minutes: number };
  coach?: { name: string; timezone: string | null; organization_id: string | null };
  location?: { name: string; address: string | null };
  starts_at?: string;
  // The coach's organization's price for this session's lesson.
  price_cents?: number;
  // The bike type is restricted at this location: the coach approves the
  // booking before it is accepted.
  restricted?: { bikeType: string; location: string };
}

export interface CartDetails {
  // What's being bought: a lesson (priced per session) or a package (one price).
  title: string;
  packageDescription?: string | null;
  sessions: SessionDetails[];
  organizationId?: string | null;
  totalCents?: number;
  // Sessions of a package that are scheduled later, from My Lessons.
  laterSessions: { name: string; count: number }[];
  // A service that isn't scheduled: how many, from whom, at what price each.
  purchase?: {
    quantity: number;
    unitCents?: number;
    providerName: string;
    providerLabel: string;
    organizationName: string;
  };
}

// The cart only stores ids — looks up the names, prices and each coach's
// timezone and organization for them. Shared by Cart and Checkout.
export function useCartDetails(cart: BookingCart | null): CartDetails | undefined {
  const [details, setDetails] = useState<CartDetails>();
  const key = JSON.stringify({ item: cart?.item, sessions: cart?.sessions });

  useEffect(() => {
    setDetails(undefined);
    const item = cart?.item;
    const sessions = cart?.sessions ?? [];
    if (!item || (item.kind !== 'service' && sessions.length === 0)) return;
    let cancelled = false;

    // A service that isn't scheduled: its offer from that provider
    // (site_service_offers), priced by the provider's organization.
    async function loadPurchase(service: { service_id: string; provider_id: string; quantity: number }) {
      const [{ data: offers }, { data: types }, { data: service_row }] = await Promise.all([
        supabase.rpc('site_service_offers', { p_service_id: service.service_id, p_provider_id: service.provider_id }),
        supabase.from('provider_types').select('id, name'),
        supabase
          .from('services')
          .select('lesson_categories(service_categories(provider_type_id))')
          .eq('id', service.service_id)
          .maybeSingle(),
      ]);
      const offer = ((offers ?? []) as { provider_id: string; service_name: string; provider_name: string; organization_id: string; organization_name: string; price_cents: number }[]).find(
        (o) => o.provider_id === service.provider_id,
      );
      const typeId = (service_row as unknown as { lesson_categories: { service_categories: { provider_type_id: string } | null } | null } | null)
        ?.lesson_categories?.service_categories?.provider_type_id;
      if (cancelled) return;
      setDetails({
        title: offer?.service_name ?? 'This service is no longer available',
        sessions: [],
        organizationId: offer?.organization_id ?? null,
        totalCents: offer ? offer.price_cents * service.quantity : undefined,
        laterSessions: [],
        purchase: {
          quantity: service.quantity,
          unitCents: offer?.price_cents,
          providerName: offer?.provider_name ?? '—',
          providerLabel: (types ?? []).find((t) => t.id === typeId)?.name ?? 'Provider',
          organizationName: offer?.organization_name ?? '',
        },
      });
    }

    async function load() {
      if (item!.kind === 'service') return loadPurchase(item!);
      const serviceIds = [
        ...new Set(sessions.map((s) => s.service_id ?? (item!.kind === 'lesson' ? item!.service_id : '')).filter(Boolean)),
      ] as string[];
      const coachIds = [...new Set(sessions.map((s) => s.provider_id).filter(Boolean))] as string[];
      const locationIds = [...new Set(sessions.map((s) => s.location_id).filter(Boolean))] as string[];
      const bikeTypeIds = [...new Set(sessions.map((s) => s.bike_type_id).filter(Boolean))] as string[];

      const [services, coaches, locations, bikeTypes, pkg, packageLessons, restrictedRows] = await Promise.all([
        supabase.from('services').select('id, name, duration_minutes').in('id', serviceIds),
        supabase.from('providers_public').select('id, name, timezone, organization_id').in('id', coachIds),
        supabase.from('locations').select('id, name, address').in('id', locationIds),
        supabase.from('bike_types').select('id, name').in('id', bikeTypeIds),
        item!.kind === 'package'
          ? supabase.from('packages').select('name, description, price_cents').eq('id', item!.package_id).maybeSingle()
          : Promise.resolve({ data: null }),
        item!.kind === 'package'
          ? supabase.from('package_services').select('service_id, quantity, services(name)').eq('package_id', item!.package_id)
          : Promise.resolve({ data: [] }),
        supabase
          .from('bike_type_locations')
          .select('bike_type_id, location_id')
          .eq('access', 'restricted')
          .in('bike_type_id', bikeTypeIds)
          .in('location_id', locationIds),
      ]);

      const serviceById = new Map((services.data ?? []).map((s) => [s.id, s]));
      const coachById = new Map((coaches.data ?? []).map((c) => [c.id, c]));
      const locationById = new Map((locations.data ?? []).map((l) => [l.id, l]));
      const bikeTypeName = new Map((bikeTypes.data ?? []).map((b) => [b.id, b.name]));

      const packageRow = pkg.data as { name: string; description: string | null; price_cents: number } | null;

      // A lesson is priced per session, by the coach's organization.
      const prices = await Promise.all(
        sessions.map((session) =>
          item!.kind === 'lesson' && session.provider_id
            ? supabase.rpc('lesson_price_cents', { p_service_id: item!.service_id, p_provider_id: session.provider_id })
            : Promise.resolve({ data: null }),
        ),
      );

      // Each session's lesson is named with its bike type: "Private Lesson (E-MTB)".
      const serviceFor = (session: (typeof sessions)[number]) => {
        const service = serviceById.get(session.service_id ?? (item!.kind === 'lesson' ? item!.service_id : ''));
        return service && { ...service, name: lessonLabel(service.name, bikeTypeName.get(session.bike_type_id ?? '')) };
      };
      const isRestricted = (session: (typeof sessions)[number]) =>
        (restrictedRows.data ?? []).some(
          (r) => r.bike_type_id === session.bike_type_id && r.location_id === session.location_id,
        );
      const sessionDetails: SessionDetails[] = sessions.map((session, index) => ({
        riders: session.riders,
        service: serviceFor(session),
        coach: coachById.get(session.provider_id ?? ''),
        location: locationById.get(session.location_id ?? ''),
        starts_at: session.starts_at,
        price_cents: prices[index].data ?? undefined,
        restricted: isRestricted(session)
          ? {
              bikeType: bikeTypeName.get(session.bike_type_id ?? '') ?? 'This bike type',
              location: locationById.get(session.location_id ?? '')?.name ?? 'this location',
            }
          : undefined,
      }));

      // A package's lessons that aren't scheduled yet: bought now, booked later.
      // services is many-to-one, so it arrives as one row, not the array
      // supabase-js assumes when it has no schema to go by.
      const laterSessions =
        item!.kind === 'package'
          ? ((packageLessons.data ?? []) as unknown as {
              service_id: string;
              quantity: number;
              services: { name: string } | null;
            }[])
              .map((row) => ({
                name: row.services?.name ?? 'Lesson',
                count: row.quantity - sessions.filter((s) => s.service_id === row.service_id).length,
              }))
              .filter((row) => row.count > 0)
          : [];

      if (cancelled) return;
      setDetails({
        title:
          item!.kind === 'package'
            ? packageRow?.name ?? 'Package'
            : sessionDetails[0]?.service?.name ?? 'Lesson',
        packageDescription: item!.kind === 'package' ? (packageRow?.description ?? null) : null,
        sessions: sessionDetails,
        organizationId: sessionDetails.find((s) => s.coach?.organization_id)?.coach?.organization_id ?? null,
        totalCents:
          item!.kind === 'package'
            ? packageRow?.price_cents
            : sessionDetails.every((s) => typeof s.price_cents === 'number')
              ? sessionDetails.reduce((total, s) => total + (s.price_cents ?? 0), 0)
              : undefined,
        laterSessions,
      });
    }

    load();
    return () => {
      cancelled = true;
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  return details;
}

export function formatDuration(minutes: number) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (!h) return `${m}m`;
  return m ? `${h}h ${m}m` : `${h}h`;
}

export function formatMoney(cents: number) {
  return `$${(cents / 100).toFixed(2)}`;
}

export function lessonTitle(service?: { name: string; duration_minutes: number }) {
  return service ? `${service.name} – ${formatDuration(service.duration_minutes)}` : 'Private Lesson';
}

// Times are shown in the coach's timezone — the lesson happens where the
// coach is, so a buyer browsing from elsewhere still sees the real local
// start time. Falls back to the browser's timezone if the coach has none.
//
// The end time is derived from the lesson's duration rather than the
// cart's ends_at, because a slot's ends_at includes the service's
// buffer_after_minutes (coach turnaround time).
export function describeAppointment(startsAt: string, durationMinutes?: number, timeZone?: string | null) {
  const tz = timeZone ?? undefined;
  const start = new Date(startsAt);
  const date = start.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: tz,
  });
  const timeOpts: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit', timeZone: tz };
  if (durationMinutes === undefined) {
    return { date, time: start.toLocaleTimeString('en-US', timeOpts) };
  }
  const end = new Date(start.getTime() + durationMinutes * 60_000);
  return {
    date,
    time: `${start.toLocaleTimeString('en-US', timeOpts)} – ${end.toLocaleTimeString('en-US', {
      ...timeOpts,
      timeZoneName: 'short',
    })}`,
  };
}

// The YYYY-MM-DD calendar day an instant falls on in a given timezone.
// A stored start time is a UTC instant, so slicing the date off its ISO
// string answers "which UTC day" — an evening lesson in the Americas is
// already tomorrow in UTC, and would light up the wrong day on the
// calendar. Falls back to the browser's timezone when the coach has none.
export function dateInTimeZone(iso: string, timeZone?: string | null) {
  // en-CA with explicit numeric parts formats as YYYY-MM-DD, which is what
  // the calendar and the availability functions both speak.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timeZone ?? undefined,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(iso));
}

// The YYYY-MM month an instant falls in, in a given timezone.
export function monthInTimeZone(iso: string, timeZone?: string | null) {
  return dateInTimeZone(iso, timeZone).slice(0, 7);
}

// Today's YYYY-MM-DD where the coach is — which is what "this month" means
// on the booking calendar, since availability is computed in their days.
export function todayInTimeZone(timeZone?: string | null) {
  return dateInTimeZone(new Date().toISOString(), timeZone);
}

// Formats a plain YYYY-MM-DD exactly as written. It already names a
// calendar day rather than an instant, so it must not be shifted through
// any timezone on the way to the screen.
export function formatPlainDate(date: string, options: Intl.DateTimeFormatOptions) {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { ...options, timeZone: 'UTC' });
}

// "MDT", or "Mountain Daylight Time" — shown next to booking times so the
// customer can see whose clock they're reading. Resolved against a
// specific day, because whether it's standard or daylight time depends on
// when the lesson is, not on when the page was opened.
export function timeZoneLabel(
  timeZone?: string | null,
  style: 'short' | 'long' = 'short',
  on: string | Date = new Date(),
) {
  const at = typeof on === 'string' ? new Date(`${on}T12:00:00Z`) : on;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timeZone ?? undefined,
    timeZoneName: style,
  }).formatToParts(at);
  return parts.find((p) => p.type === 'timeZoneName')?.value ?? '';
}
