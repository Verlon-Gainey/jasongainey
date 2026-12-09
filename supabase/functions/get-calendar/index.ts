// get-calendar
//
// Backs the dashboards' Calendar page: a month of confirmed lessons, each
// on its day in the coach's timezone.
//   admin    — every organization's lessons
//   coach    — their organization's lessons (the page starts filtered to
//              the coach's own)
//   customer — only lessons for them or their minor children. Several people
//              can share an email address, so a person is matched on name
//              AND email (ignoring case and extra spaces), using the
//              account's email and display name:
//                - they bought it: the order's buyer matches (or the order
//                  is linked to their account)
//                - they ride in it: a rider matches
//                - their child rides in it: a rider matches a minor whose
//                  signed waiver or consent form names them as the parent
//              A buyer sees every rider on the lesson; otherwise only
//              themselves and their children, and no payment details.
//              Customers also get the packages they've bought, with the
//              credits left on each and when they expire, for scheduling the
//              rest from My Lessons, and whether each package session can
//              still be cancelled there (cancel-session decides again).
// Staff also get the coaches and locations they can filter by: their
// coaches, and the locations those coaches teach at or this month's lessons
// are at. Filtering by coach, location or customer happens on the page.
//
// POST { month: 'YYYY-MM' }

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getAuthContext } from '../_shared/auth.ts';
import { getStaffAccess } from '../_shared/staffAccess.ts';
import { declinedForms, formsYearReader, loadSignedForms, riderForms } from '../_shared/formsStatus.ts';
import { lessonLabel } from '../_shared/lessonLabel.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const DAY_MS = 86_400_000;

const localDate = (iso: string, timeZone: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
const normalEmail = (value: string | null | undefined) => String(value ?? '').toLowerCase().trim();
const normalName = (value: string | null | undefined) => String(value ?? '').toLowerCase().trim().replace(/\s+/g, ' ');
// An exact, case-insensitive match for ilike.
const ilikeExact = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

interface Person {
  name: string; // normalized
  email: string; // normalized
}
const samePerson = (name: string | null | undefined, email: string | null | undefined, person: Person) =>
  normalName(name) === person.name && normalEmail(email) === person.email;

// The minors whose signed waiver or consent forms name this person as parent.
async function minorsOf(parent: Person): Promise<{ minors: Person[]; error: string | null }> {
  const { data, error } = await supabase
    .from('form_submissions')
    .select('rider_name, rider_email, parent_name')
    .ilike('parent_email', ilikeExact(parent.email));
  if (error) return { minors: [], error: error.message };
  const minors = new Map<string, Person>();
  for (const s of data ?? []) {
    if (normalName(s.parent_name) !== parent.name) continue;
    const minor = { name: normalName(s.rider_name), email: normalEmail(s.rider_email) };
    minors.set(`${minor.name}|${minor.email}`, minor);
  }
  return { minors: [...minors.values()], error: null };
}

// The packages this account has bought and can still use: what's left of
// each lesson's credits, and when the package expires. Sessions already
// booked (including any held mid-checkout, and cancelled ones whose credit
// was forfeited) count as used — package_credits_used decides.
async function packagesOf(profileId: string) {
  const { data } = await supabase
    .from('package_purchases')
    .select(
      `id, package_name, status, purchased_at, expires_at, organization_id,
       package_purchase_items(id, service_id, quantity, services(name, duration_minutes, max_riders))`,
    )
    .eq('profile_id', profileId)
    .eq('status', 'active')
    .order('purchased_at', { ascending: false });

  const packages = [];
  for (const purchase of (data ?? []) as any[]) {
    const credits = [];
    for (const item of purchase.package_purchase_items ?? []) {
      const { data: used } = await supabase.rpc('package_credits_used', { p_item_id: item.id });
      credits.push({
        item_id: item.id,
        service_id: item.service_id,
        service_name: item.services?.name ?? 'Lesson',
        duration_minutes: item.services?.duration_minutes ?? null,
        max_riders: item.services?.max_riders ?? 1,
        quantity: item.quantity,
        used: used ?? 0,
        remaining: Math.max(0, item.quantity - (used ?? 0)),
      });
    }
    packages.push({
      purchase_id: purchase.id,
      name: purchase.package_name,
      organization_id: purchase.organization_id,
      purchased_at: purchase.purchased_at,
      expires_at: purchase.expires_at,
      expired: !!purchase.expires_at && new Date(purchase.expires_at) < new Date(),
      credits,
    });
  }
  return packages;
}

// Booking ids of every lesson the customer bought, rides in, or has a
// child riding in.
async function customerBookingIds(userId: string, self: Person, minors: Person[]): Promise<{ ids: string[]; error: string | null }> {
  const riders = [self, ...minors];
  const emails = [...new Set(riders.map((p) => p.email))];
  const [riderResults, buyers, linkedOrders] = await Promise.all([
    Promise.all(emails.map((email) => supabase.from('riders').select('booking_id, name, email').ilike('email', ilikeExact(email)))),
    supabase.from('customers').select('id, name, email').ilike('email', ilikeExact(self.email)),
    supabase.from('orders').select('id').eq('profile_id', userId),
  ]);
  const failed = [...riderResults, buyers, linkedOrders].find((r) => r.error);
  if (failed?.error) return { ids: [], error: failed.error.message };

  const ids = new Set<string>();
  for (const result of riderResults) {
    for (const r of result.data ?? []) if (riders.some((p) => samePerson(r.name, r.email, p))) ids.add(r.booking_id);
  }
  const orderIds = new Set((linkedOrders.data ?? []).map((o) => o.id));
  const customerIds = (buyers.data ?? []).filter((c) => samePerson(c.name, c.email, self)).map((c) => c.id);
  if (customerIds.length > 0) {
    const { data, error } = await supabase.from('orders').select('id').in('customer_id', customerIds);
    if (error) return { ids: [], error: error.message };
    for (const o of data ?? []) orderIds.add(o.id);
  }
  if (orderIds.size > 0) {
    const { data: items, error: itemsError } = await supabase.from('order_items').select('id').in('order_id', [...orderIds]);
    if (itemsError) return { ids: [], error: itemsError.message };
    const itemIds = (items ?? []).map((i) => i.id);
    if (itemIds.length > 0) {
      const { data, error } = await supabase.from('bookings').select('id').in('order_item_id', itemIds);
      if (error) return { ids: [], error: error.message };
      for (const b of data ?? []) ids.add(b.id);
    }
  }
  return { ids: [...ids], error: null };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();
  if (req.method !== 'POST') return jsonError('Method not allowed', 405);

  const auth = await getAuthContext(req, supabase);
  if (!auth.userId) return jsonError('Sign in to see your lessons', 401);
  const staff = auth.role === 'admin' || auth.role === 'provider' ? await getStaffAccess(req, supabase) : null;
  if ((auth.role === 'admin' || auth.role === 'provider') && !staff) return jsonError('Coach or admin access required', 403);

  const body = await req.json().catch(() => ({}));
  const month = typeof body.month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(body.month) ? body.month : null;
  if (!month) return jsonError('month (YYYY-MM) is required', 400);

  // Lessons are placed on days in their coach's timezone, so fetch a day
  // either side of the month in UTC and keep those that land in it.
  const [year, monthNum] = month.split('-').map(Number);
  const rangeStart = new Date(Date.UTC(year, monthNum - 1, 1) - DAY_MS);
  const rangeEnd = new Date(Date.UTC(year, monthNum, 1) + DAY_MS);

  let customerPackages: unknown[] = [];
  let self: Person | null = null;
  let minors: Person[] = [];
  let bookingIds: string[] | null = null;
  if (!staff) {
    const jwt = req.headers.get('Authorization')!.replace('Bearer ', '');
    const { data } = await supabase.auth.getUser(jwt);
    const email = data.user?.email_confirmed_at ? normalEmail(data.user.email) : '';
    let name = normalName(data.user?.user_metadata?.full_name);
    if (!name) {
      const { data: profile } = await supabase.from('profiles').select('name').eq('id', auth.userId).maybeSingle();
      name = normalName(profile?.name);
    }
    // Without both, lessons can't be told apart from others sharing the email.
    if (!email || !name) {
      return jsonSuccess({ role: 'customer', coaches: [], lessons: [], needs_name: !name, needs_email: !email });
    }
    self = { name, email };
    const found = await minorsOf(self);
    if (found.error) return jsonError(found.error, 500);
    minors = found.minors;
    customerPackages = await packagesOf(auth.userId);
    const booked = await customerBookingIds(auth.userId, self, minors);
    if (booked.error) return jsonError(booked.error, 500);
    if (booked.ids.length === 0) {
      return jsonSuccess({ role: 'customer', coaches: [], lessons: [], packages: customerPackages });
    }
    bookingIds = booked.ids;
  }

  let query = supabase
    .from('bookings')
    .select(
      `id, starts_at, ends_at,
       providers(id, name, timezone, organization_id, organizations(name, cancellation_cutoff_hours)),
       package_purchase_item_id,
       locations(id, name), services(name), bike_types(name),
       riders(name, email, is_primary, created_at),
       order_items!bookings_order_item_id_fkey(orders(id, order_number, status, payment_provider, profile_id, customers(name, email)))`,
    )
    .eq('status', 'confirmed')
    .gte('starts_at', rangeStart.toISOString())
    .lt('starts_at', rangeEnd.toISOString())
    .order('starts_at');
  if (bookingIds) query = query.in('id', bookingIds);
  const { data: bookingRows, error: bookingsError } = await query;
  if (bookingsError) return jsonError(bookingsError.message, 500);

  const bookings = ((bookingRows ?? []) as any[])
    .map((b) => ({ ...b, timezone: b.providers.timezone as string }))
    .filter(
      (b) =>
        localDate(b.starts_at, b.timezone).startsWith(month) &&
        b.order_items?.orders?.status !== 'cancelled' &&
        (!staff?.organizationId || b.providers?.organization_id === staff.organizationId),
    );

  if (!staff) {
    const people = [self!, ...minors];
    return jsonSuccess({
      role: 'customer',
      coaches: [],
      packages: customerPackages,
      lessons: bookings.map((b) => {
        const order = b.order_items?.orders;
        const isBuyer =
          (!!order?.profile_id && order.profile_id === auth.userId) ||
          samePerson(order?.customers?.name, order?.customers?.email, self!);
        const riders = [...(b.riders ?? [])]
          .sort((x: any, y: any) => Number(y.is_primary) - Number(x.is_primary) || String(x.created_at).localeCompare(String(y.created_at)))
          .filter((r: any) => isBuyer || people.some((p) => samePerson(r.name, r.email, p)));
        return {
          booking_id: b.id,
          starts_at: b.starts_at,
          ends_at: b.ends_at,
          timezone: b.timezone,
          date: localDate(b.starts_at, b.timezone),
          // A package session the customer can still cancel themselves:
          // further away than the organization's cancellation cutoff. Their
          // credit then comes back (cancel-session).
          can_cancel:
            !!b.package_purchase_item_id &&
            new Date(b.starts_at).getTime() - Date.now() >
              (b.providers?.organizations?.cancellation_cutoff_hours ?? 24) * 3_600_000,
          service_name: lessonLabel(b.services?.name ?? 'Lesson', b.bike_types?.name),
          location_id: b.locations?.id ?? null,
          location_name: b.locations?.name ?? null,
          provider_id: b.providers?.id ?? null,
          provider_name: b.providers?.name ?? null,
          organization_name: b.providers?.organizations?.name ?? null,
          order_number: isBuyer ? order?.order_number ?? null : null,
          order_status: isBuyer ? order?.status ?? null : null,
          payment_provider: isBuyer ? order?.payment_provider ?? null : null,
          buyer: null,
          is_buyer: isBuyer,
          riders: riders.map((r: any) => ({ name: r.name, email: r.email })),
          forms: null,
        };
      }),
    });
  }

  const formsYear = await formsYearReader(supabase);
  const years = [...new Set(bookings.map((b) => formsYear(b.starts_at, b.providers?.organization_id)))] as number[];
  const { signed } = await loadSignedForms(supabase, years);

  const { data: coachRows } = await supabase
    .from('providers')
    .select('id, name, active, organization_id, organizations(name)')
    .order('name');
  const coaches = ((coachRows ?? []) as any[])
    .filter((c) => !staff.organizationId || c.organization_id === staff.organizationId)
    .map((c) => ({ id: c.id, name: c.name, active: c.active, organization_name: c.organizations?.name ?? null }));

  const locationNames = new Map<string, string>();
  for (const b of bookings) if (b.locations?.id) locationNames.set(b.locations.id, b.locations.name);
  if (coaches.length > 0) {
    const { data: taughtAt } = await supabase
      .from('provider_locations')
      .select('locations(id, name)')
      .in('provider_id', coaches.map((c) => c.id));
    for (const row of (taughtAt ?? []) as any[]) if (row.locations?.id) locationNames.set(row.locations.id, row.locations.name);
  }
  const locations = [...locationNames]
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name));

  return jsonSuccess({
    role: staff.role,
    own_provider_id: staff.coachId,
    coaches,
    locations,
    lessons: bookings.map((b) => {
      const order = b.order_items?.orders;
      const year = formsYear(b.starts_at, b.providers?.organization_id);
      const riders = [...(b.riders ?? [])].sort(
        (x: any, y: any) => Number(y.is_primary) - Number(x.is_primary) || String(x.created_at).localeCompare(String(y.created_at)),
      );
      let ridersComplete = 0;
      let declined = 0;
      const declinedNames = new Set<string>();
      for (const rider of riders) {
        const forms = riderForms(signed, rider.name, rider.email, year, b.providers?.organization_id, order?.id);
        if (forms.every((f) => f.completed)) ridersComplete++;
        const names = declinedForms(forms);
        if (names.length) declined++;
        names.forEach((name) => declinedNames.add(name));
      }
      return {
        booking_id: b.id,
        starts_at: b.starts_at,
        ends_at: b.ends_at,
        timezone: b.timezone,
        date: localDate(b.starts_at, b.timezone),
        service_name: lessonLabel(b.services?.name ?? 'Lesson', b.bike_types?.name),
        location_id: b.locations?.id ?? null,
        location_name: b.locations?.name ?? null,
        provider_id: b.providers?.id ?? null,
        provider_name: b.providers?.name ?? null,
        organization_name: b.providers?.organizations?.name ?? null,
        order_number: order?.order_number ?? null,
        order_status: order?.status ?? null,
        payment_provider: order?.payment_provider ?? null,
        buyer: order?.customers ? { name: order.customers.name, email: order.customers.email } : null,
        is_buyer: false,
        riders: riders.map((r: any) => ({ name: r.name, email: r.email })),
        forms: {
          complete: riders.length > 0 && ridersComplete === riders.length,
          riders_total: riders.length,
          riders_complete: ridersComplete,
          declined,
          declined_forms: [...declinedNames],
        },
      };
    }),
  });
});
