// manage-catalog
//
// Admin-only. Backs the Locations, Services, Bike Types, Categories and
// Provider Types pages.
//
// The catalog has three levels (migration 20261205124515): service
// categories (Lessons, Painting), the categories inside each one
// (lesson_categories), and services (each lesson is a service). A service
// category's settings decide how its services behave: scheduled (a
// duration, riders, locations, coaches, Book Now lists) or bought outright,
// and whether each organization sets its own price. The database enforces
// those rules; this function only reports them. Each service category is
// provided by one provider type (Coach, Painter…), and a provider may provide
// the services of the types they hold (migration 20261205134510). A type's
// slug is the address its providers' pages live under (/coaches/<slug>), and
// a new provider's page is made from its page template.
//
// POST actions:
//   list                — locations, lessons (every service, with where
//                         they're offered, each organization's price and
//                         whether it's scheduled), service categories,
//                         categories (with service counts), Book Now pages
//                         with their categories, organizations, provider
//                         types, page templates and providers (each record,
//                         with its organization and types)
//   save_service_category — { service_category_id?, name, item_singular,
//                         item_plural, scheduled, per_organization_pricing,
//                         provider_type_id } scheduled can't change once it
//                         has services; the type only to one every provider
//                         of its services holds
//   save_provider_type  — { provider_type_id?, name, name_plural, slug,
//                         page_template_key }
//   reorder_provider_types — { provider_type_ids } the whole list; the first
//                         type a provider holds gives their canonical address
//   delete_provider_type — { provider_type_id } only one nobody holds and no
//                         service category uses
//   reorder_service_categories — { service_category_ids } the whole list
//   delete_service_category — { service_category_id } only once it has no
//                         categories, and never the last one
//   save_location       — { location_id?, name, address, latitude, longitude, status }
//   delete_location     — { location_id } only a location with no bookings or
//                         events; anything else is hidden or disabled
//   reorder_locations   — { location_ids } every location, in order
//   save_lesson         — { lesson: {id?, name, description, duration_minutes,
//                         buffer_after_minutes, category_id, max_riders,
//                         price_cents, active, restricted}, location_ids, offerings:
//                         [{organization_id, offered, price_cents}], provider_ids?,
//                         new_category?: {name, restricted} } the whole service in
//                         one transaction (save_service): a new category in its
//                         service category in place of category_id, and exactly
//                         who provides it, each given the provider type if they
//                         lack it. provider_ids left out keeps the providers.
//   delete_lesson       — { lesson_id } only a lesson never booked, sold or
//                         put in a package; anything else is deactivated
//   save_category       — { category_id?, name, restricted, service_category_id }
//                         service_category_id is required for a new category
//   reorder_categories  — { category_ids } the whole list, in order
//   delete_category     — { category_id } only once no lessons are in it
//   move_lesson         — { lesson_id, category_id } it goes last in its new
//                         category
//   reorder_lessons     — { category_id, lesson_ids } every lesson in that
//                         category, in order
//   save_booking_pages  — { pages: { [page key]: category ids } }
//   add_booking_page    — { label, description? } a new Book Now list, for a
//                         Book Now button on a page the admin is building
//   delete_booking_page — { key } only while no button or menu item uses it;
//                         the menu's own list stays
//   save_bike_type      — { bike_type_id?, name }
//   reorder_bike_types  — { bike_type_ids } every bike type, in order
//   delete_bike_type    — { bike_type_id } only one never booked
//   save_location_offerings — { location_id, service_ids, bike_type_ids,
//                         restricted_bike_type_ids? } the lessons taught and
//                         bike types ridable at one location, and which of
//                         those bike types are restricted there (bookable,
//                         with the coach's approval). A lesson is offered
//                         there on a bike type only where both are allowed.
//
// A location or lesson can be deleted while nothing depends on it
// (delete_location and delete_lesson, migrations 0036 and 0037). Once it has
// bookings behind it, a location is hidden or disabled and a lesson
// deactivated, so the history stays intact. Lessons are saved with their locations and
// organization prices in one transaction (save_lesson), and Book Now pages
// with their categories likewise (save_booking_page_categories). A category
// marked restricted comes off every Book Now page: customers granted access
// see it on all of them. Every change is recorded in the audit log.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getAuthContext } from '../_shared/auth.ts';
import { ConfigChange, getActorProfile, recordAuditEvent } from '../_shared/audit.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const LOCATION_STATUSES = ['visible', 'hidden', 'disabled'];
const money = (cents: number | null | undefined) => (typeof cents === 'number' ? `$${(cents / 100).toFixed(2)}` : null);
const plural = (count: number, word: string) => (count === 1 ? word : `${word}s`);

function slugify(name: string) {
  return (
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'category'
  );
}

async function lessonSnapshot(lessonId: string) {
  const [{ data: lesson }, { data: locations }, { data: offerings }, { data: providers }] = await Promise.all([
    supabase
      .from('services')
      .select('name, description, duration_minutes, buffer_after_minutes, max_riders, price_cents, active, restricted, lesson_categories(name, service_categories(name, scheduled))')
      .eq('id', lessonId)
      .maybeSingle(),
    supabase.from('service_locations').select('locations(name)').eq('service_id', lessonId),
    supabase.from('organization_services').select('price_cents, active, organizations(name)').eq('service_id', lessonId),
    supabase.from('provider_services').select('providers(name, organizations(name))').eq('service_id', lessonId),
  ]);
  if (!lesson) return null;
  const category = (lesson as any).lesson_categories;
  const scheduled = category?.service_categories?.scheduled !== false;
  return {
    Name: lesson.name,
    Description: lesson.description,
    'Service category': category?.service_categories?.name ?? null,
    Category: category?.name ?? null,
    ...(scheduled
      ? {
          'Duration (minutes)': lesson.duration_minutes,
          'Buffer after (minutes)': lesson.buffer_after_minutes,
          'Max riders': lesson.max_riders,
        }
      : {}),
    'Default price': money(lesson.price_cents),
    Active: lesson.active ? 'Yes' : 'No',
    'Invitation only': lesson.restricted ? 'Yes' : 'No',
    Locations: (locations ?? []).map((l: any) => l.locations?.name).sort(),
    'Offered by': (offerings ?? [])
      .filter((o: any) => o.active)
      .map((o: any) => `${o.organizations?.name} ${money(o.price_cents)}`)
      .sort(),
    'Provided by': (providers ?? [])
      .map((p: any) => `${p.providers?.name} (${p.providers?.organizations?.name ?? 'no organization'})`)
      .sort(),
  } as Record<string, unknown>;
}

async function bookingPagesSnapshot() {
  const [{ data: pages }, { data: rows }, { data: categories }] = await Promise.all([
    supabase.from('booking_pages').select('key, label').order('sort_order'),
    supabase.from('booking_page_categories').select('page_key, category_id'),
    supabase.from('lesson_categories').select('id, name, sort_order').order('sort_order'),
  ]);
  const names = (categories ?? []).map((c) => c.id);
  const nameOf = new Map((categories ?? []).map((c) => [c.id, c.name]));
  const snapshot: Record<string, unknown> = {};
  for (const page of pages ?? []) {
    snapshot[page.label] = (rows ?? [])
      .filter((r) => r.page_key === page.key)
      .sort((a, b) => names.indexOf(a.category_id) - names.indexOf(b.category_id))
      .map((r) => nameOf.get(r.category_id));
  }
  return snapshot;
}

function diff(before: Record<string, unknown> | null, after: Record<string, unknown>): ConfigChange[] {
  return Object.keys(after)
    .filter((field) => JSON.stringify(before?.[field] ?? null) !== JSON.stringify(after[field] ?? null))
    .map((field) => ({ field, from: before?.[field] ?? null, to: after[field] ?? null }));
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const auth = await getAuthContext(req, supabase);
  if (auth.role !== 'admin') return jsonError('Admin access required', 403);

  const body = await req.json();
  const actor = await getActorProfile(supabase, auth.userId);
  const audit = (area: string, summary: string, details: Record<string, unknown>) =>
    recordAuditEvent(supabase, {
      event_type: 'config_change',
      summary,
      actor_user_id: auth.userId,
      actor_role: auth.role,
      actor_name: actor.name,
      actor_email: actor.email,
      details: { area, ...details },
    });

  if (body.action === 'list') {
    const [
      locations,
      bookedLocations,
      eventLocations,
      lessons,
      serviceLocations,
      bookedLessons,
      soldLessons,
      packagedLessons,
      purchasedLessons,
      coachLocations,
      offerings,
      organizations,
      categories,
      serviceCategories,
      pages,
      pageCategories,
      bikeTypes,
      bookedBikeTypes,
      bikeTypeLocations,
      providerTypes,
      positions,
      pageTemplates,
      providers,
      providerServices,
    ] =
      await Promise.all([
        supabase
          .from('locations')
          .select('id, name, address, latitude, longitude, status, sort_order')
          .order('sort_order')
          .order('name'),
        supabase.from('bookings').select('location_id'),
        supabase.from('events').select('location_id').not('location_id', 'is', null),
        supabase
          .from('services')
          .select('id, name, description, duration_minutes, buffer_after_minutes, category_id, max_riders, price_cents, active, restricted, sort_order')
          .order('sort_order')
          .order('name'),
        supabase.from('service_locations').select('service_id, location_id'),
        supabase.from('bookings').select('service_id'),
        supabase.from('order_items').select('service_id').not('service_id', 'is', null),
        supabase.from('package_services').select('service_id, packages(name)'),
        supabase.from('package_purchase_items').select('service_id'),
        supabase.from('provider_locations').select('location_id'),
        supabase.from('organization_services').select('organization_id, service_id, price_cents, active'),
        supabase.from('organizations').select('id, name').order('name'),
        supabase.from('lesson_categories').select('id, name, slug, restricted, sort_order, service_category_id').order('sort_order').order('created_at'),
        supabase
          .from('service_categories')
          .select('id, name, slug, item_singular, item_plural, scheduled, per_organization_pricing, provider_type_id, sort_order')
          .order('sort_order')
          .order('created_at'),
        supabase.from('booking_pages').select('key, label, description, sort_order').order('sort_order'),
        supabase.from('booking_page_categories').select('page_key, category_id'),
        supabase.from('bike_types').select('id, name, sort_order').order('sort_order').order('name'),
        supabase.from('bookings').select('bike_type_id'),
        supabase.from('bike_type_locations').select('bike_type_id, location_id, access'),
        supabase
          .from('provider_types')
          .select('id, name, name_plural, slug, page_template_key, sort_order')
          .order('sort_order')
          .order('created_at'),
        supabase.from('provider_positions').select('provider_type_id'),
        supabase.from('page_templates').select('key, name').order('position').order('name'),
        supabase
          .from('providers')
          .select('id, name, active, organization_id, provider_positions(provider_type_id)')
          .order('name'),
        supabase.from('provider_services').select('provider_id, service_id'),
      ]);
    const serviceLinks = serviceLocations.data ?? [];
    const coachLinks = coachLocations.data ?? [];
    // Categories in order: by service category, then within it. Services
    // follow their category.
    const serviceCategoryRows = serviceCategories.data ?? [];
    const serviceCategoryPosition = new Map(serviceCategoryRows.map((c, index) => [c.id, index]));
    const scheduledServiceCategory = new Map(serviceCategoryRows.map((c) => [c.id, c.scheduled]));
    const categoryRows = [...(categories.data ?? [])].sort(
      (a, b) =>
        (serviceCategoryPosition.get(a.service_category_id) ?? 0) - (serviceCategoryPosition.get(b.service_category_id) ?? 0),
    );
    const categoryPosition = new Map(categoryRows.map((c, index) => [c.id, index]));
    const serviceCategoryOf = new Map(categoryRows.map((c) => [c.id, c.service_category_id]));
    const lessonRows = [...(lessons.data ?? [])].sort(
      (a, b) => (categoryPosition.get(a.category_id) ?? 0) - (categoryPosition.get(b.category_id) ?? 0),
    );
    // Why a lesson can't be deleted, if it can't (delete_lesson decides
    // again). Anything with history is deactivated instead.
    const booked = new Set([
      ...(bookedLessons.data ?? []).map((b: any) => b.service_id),
      ...(soldLessons.data ?? []).map((i: any) => i.service_id),
      ...(purchasedLessons.data ?? []).map((i: any) => i.service_id),
    ]);
    const inPackage = new Map(
      ((packagedLessons.data ?? []) as any[]).map((row) => [row.service_id, row.packages?.name ?? 'a package']),
    );
    const blockedBy = (serviceId: string) =>
      booked.has(serviceId)
        ? 'It has been booked or sold.'
        : inPackage.has(serviceId)
          ? `It's in the ${inPackage.get(serviceId)} package.`
          : null;
    return jsonSuccess({
      locations: (locations.data ?? []).map((l) => ({
        ...l,
        // Why this location can't be deleted, if it can't (delete_location
        // decides again).
        blocked_from_deleting: (bookedLocations.data ?? []).some((b: any) => b.location_id === l.id)
          ? 'Lessons have been booked there.'
          : (eventLocations.data ?? []).some((e: any) => e.location_id === l.id)
            ? 'Events have been held there.'
            : null,
        latitude: Number(l.latitude),
        longitude: Number(l.longitude),
        lesson_count: serviceLinks.filter((s) => s.location_id === l.id).length,
        provider_count: coachLinks.filter((c) => c.location_id === l.id).length,
      })),
      lessons: lessonRows.map((s) => ({
        ...s,
        service_category_id: serviceCategoryOf.get(s.category_id) ?? null,
        scheduled: scheduledServiceCategory.get(serviceCategoryOf.get(s.category_id) ?? '') !== false,
        blocked_from_deleting: blockedBy(s.id),
        location_ids: serviceLinks.filter((x) => x.service_id === s.id).map((x) => x.location_id),
        offerings: (offerings.data ?? [])
          .filter((o) => o.service_id === s.id)
          .map(({ organization_id, price_cents, active }) => ({ organization_id, price_cents, active })),
        provider_ids: (providerServices.data ?? []).filter((p) => p.service_id === s.id).map((p) => p.provider_id),
      })),
      service_categories: serviceCategoryRows.map((sc) => ({
        ...sc,
        category_count: categoryRows.filter((c) => c.service_category_id === sc.id).length,
        service_count: lessonRows.filter((l) => serviceCategoryOf.get(l.category_id) === sc.id).length,
      })),
      categories: categoryRows.map((c) => ({
        ...c,
        scheduled: scheduledServiceCategory.get(c.service_category_id) !== false,
        lesson_count: lessonRows.filter((l) => l.category_id === c.id).length,
      })),
      booking_pages: (pages.data ?? []).map((p) => ({
        key: p.key,
        label: p.label,
        description: p.description,
        category_ids: (pageCategories.data ?? []).filter((r) => r.page_key === p.key).map((r) => r.category_id),
      })),
      organizations: organizations.data ?? [],
      provider_types: (providerTypes.data ?? []).map((t) => ({
        ...t,
        provider_count: (positions.data ?? []).filter((p) => p.provider_type_id === t.id).length,
        service_category_names: serviceCategoryRows.filter((sc) => sc.provider_type_id === t.id).map((sc) => sc.name),
      })),
      page_templates: pageTemplates.data ?? [],
      // Every provider record (one per organization a person works for).
      providers: (providers.data ?? []).map((p: any) => ({
        id: p.id,
        name: p.name,
        active: p.active,
        organization_id: p.organization_id,
        type_ids: (p.provider_positions ?? []).map((x: { provider_type_id: string }) => x.provider_type_id),
      })),
      bike_types: (bikeTypes.data ?? []).map((b) => ({
        ...b,
        location_ids: (bikeTypeLocations.data ?? []).filter((x) => x.bike_type_id === b.id).map((x) => x.location_id),
        restricted_location_ids: (bikeTypeLocations.data ?? [])
          .filter((x) => x.bike_type_id === b.id && x.access === 'restricted')
          .map((x) => x.location_id),
        blocked_from_deleting: (bookedBikeTypes.data ?? []).some((x: any) => x.bike_type_id === b.id)
          ? 'Lessons have been booked on it.'
          : null,
      })),
    });
  }

  if (body.action === 'save_location') {
    const name = String(body.name ?? '').trim();
    const address = String(body.address ?? '').trim() || null;
    const latitude = Number(body.latitude);
    const longitude = Number(body.longitude);
    const status = String(body.status ?? 'visible');
    if (!name) return jsonError('A location needs a name.', 400);
    if (body.latitude === '' || body.latitude === null || !Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
      return jsonError('Latitude must be a number between -90 and 90.', 400);
    }
    if (body.longitude === '' || body.longitude === null || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      return jsonError('Longitude must be a number between -180 and 180.', 400);
    }
    if (!LOCATION_STATUSES.includes(status)) return jsonError('Choose a valid status.', 400);
    const values = { name, address, latitude, longitude, status };
    const describe = (l: typeof values) => ({
      Name: l.name,
      Address: l.address,
      Latitude: Number(l.latitude),
      Longitude: Number(l.longitude),
      Status: l.status,
    });

    if (body.location_id) {
      const { data: before } = await supabase
        .from('locations')
        .select('name, address, latitude, longitude, status')
        .eq('id', body.location_id)
        .maybeSingle();
      if (!before) return jsonError('Location not found', 404);
      const { error } = await supabase.from('locations').update(values).eq('id', body.location_id);
      if (error) return jsonError(error.message, 500);
      const changes = diff(describe(before as any), describe(values));
      if (changes.length) await audit('locations', `Location updated: ${name}`, { location_id: body.location_id, changes });
      return jsonSuccess({ location_id: body.location_id, updated: changes.length > 0 });
    }

    const { data: created, error } = await supabase.from('locations').insert(values).select('id').single();
    if (error) return jsonError(error.message, 500);
    await audit('locations', `Location added: ${name}`, { location_id: created.id, changes: diff(null, describe(values)) });
    return jsonSuccess({ location_id: created.id, updated: true });
  }

  if (body.action === 'delete_location') {
    const { data: before } = await supabase
      .from('locations')
      .select('name, address, latitude, longitude, status')
      .eq('id', body.location_id ?? '')
      .maybeSingle();
    if (!before) return jsonError('Location not found', 404);
    const { error } = await supabase.rpc('delete_location', { p_location_id: body.location_id });
    if (error) {
      return jsonError(error.message, error.code === '55000' ? 409 : error.code === 'P0002' ? 404 : 500);
    }
    await audit('locations', `Location deleted: ${before.name}`, {
      location_id: body.location_id,
      changes: [
        { field: 'Name', from: before.name, to: null },
        { field: 'Address', from: before.address, to: null },
        { field: 'Coordinates', from: `${before.latitude}, ${before.longitude}`, to: null },
      ],
    });
    return jsonSuccess({ deleted: true });
  }

  if (body.action === 'reorder_locations') {
    const ids: string[] = Array.isArray(body.location_ids) ? body.location_ids : [];
    const { data: locations } = await supabase.from('locations').select('id, name').order('sort_order').order('name');
    const current = locations ?? [];
    if (ids.length !== current.length || new Set(ids).size !== ids.length || !current.every((l) => ids.includes(l.id))) {
      return jsonError('Send every location, in the new order.', 400);
    }
    const nameOf = new Map(current.map((l) => [l.id, l.name]));
    const before = current.map((l) => l.name);
    const after = ids.map((id) => nameOf.get(id));
    if (JSON.stringify(before) === JSON.stringify(after)) return jsonSuccess({ updated: false });
    const results = await Promise.all(
      ids.map((id, index) => supabase.from('locations').update({ sort_order: index + 1 }).eq('id', id)),
    );
    const failed = results.find((r) => r.error);
    if (failed?.error) return jsonError(failed.error.message, 500);
    await audit('locations', 'Locations reordered', { changes: [{ field: 'Order', from: before, to: after }] });
    return jsonSuccess({ updated: true });
  }

  if (body.action === 'save_lesson') {
    const lesson = body.lesson ?? {};
    const before = lesson.id ? await lessonSnapshot(lesson.id) : null;
    if (lesson.id && !before) return jsonError('Service not found', 404);

    let newCategory: { name: string; restricted: boolean; service_category_id: string } | null = null;
    if (body.new_category) {
      // A new category goes in the service category of the one it replaces:
      // the page only offers categories of the service category it's in.
      const name = String(body.new_category.name ?? '').trim();
      if (!name) return jsonError('Name the new category.', 400);
      const serviceCategoryId = String(body.new_category.service_category_id ?? '');
      newCategory = { name, restricted: body.new_category.restricted === true, service_category_id: serviceCategoryId };
    }

    const { data: lessonId, error } = await supabase.rpc('save_service', {
      p_lesson: lesson,
      p_location_ids: Array.isArray(body.location_ids) ? body.location_ids : [],
      p_offerings: Array.isArray(body.offerings) ? body.offerings : [],
      p_provider_ids: Array.isArray(body.provider_ids) ? body.provider_ids : null,
      p_new_category: newCategory,
    });
    if (error) {
      return jsonError(error.message, error.code === '23505' ? 409 : error.code === 'P0002' ? 404 : 400);
    }

    if (newCategory) {
      const { data: serviceCategory } = await supabase
        .from('service_categories')
        .select('name')
        .eq('id', newCategory.service_category_id)
        .maybeSingle();
      await audit('lesson_categories', `Lesson category added: ${newCategory.name}`, {
        changes: [
          {
            field: 'Category',
            from: null,
            to: `${serviceCategory?.name ?? ''} › ${newCategory.name}${newCategory.restricted ? ' (restricted)' : ''}`,
          },
        ],
      });
    }

    const after = await lessonSnapshot(lessonId);
    const changes = after ? diff(before, after) : [];
    if (changes.length) {
      await audit('lessons', `Lesson ${before ? 'updated' : 'added'}: ${after?.Name}`, { service_id: lessonId, changes });
    }
    return jsonSuccess({ lesson_id: lessonId, updated: changes.length > 0 });
  }

  if (body.action === 'delete_lesson') {
    const before = body.lesson_id ? await lessonSnapshot(body.lesson_id) : null;
    if (!before) return jsonError('Service not found', 404);
    const { error } = await supabase.rpc('delete_lesson', { p_service_id: body.lesson_id });
    if (error) {
      return jsonError(error.message, error.code === '55000' ? 409 : error.code === 'P0002' ? 404 : 500);
    }
    await audit('lessons', `Lesson deleted: ${before.Name}`, {
      service_id: body.lesson_id,
      changes: Object.entries(before).map(([field, value]) => ({ field, from: value, to: null })),
    });
    return jsonSuccess({ deleted: true });
  }

  if (body.action === 'save_service_category') {
    const values = {
      name: String(body.name ?? '').trim(),
      item_singular: String(body.item_singular ?? '').trim(),
      item_plural: String(body.item_plural ?? '').trim(),
      scheduled: body.scheduled === true,
      per_organization_pricing: body.per_organization_pricing === true,
      provider_type_id: String(body.provider_type_id ?? ''),
    };
    if (!values.name) return jsonError('A service category needs a name.', 400);
    const { data: typeRows } = await supabase.from('provider_types').select('id, name');
    const typeName = new Map((typeRows ?? []).map((t) => [t.id, t.name]));
    if (!typeName.has(values.provider_type_id)) return jsonError('Choose who provides its services, such as Coach.', 400);
    if (!values.item_singular || !values.item_plural) {
      return jsonError('Say what one of its services is called, and more than one (e.g. Lesson, Lessons).', 400);
    }
    const yes = (b: boolean) => (b ? 'Yes' : 'No');
    const describe = (v: typeof values) => ({
      Name: v.name,
      'One is called': v.item_singular,
      'More than one are called': v.item_plural,
      Scheduled: yes(v.scheduled),
      'Each organization sets its price': yes(v.per_organization_pricing),
      'Provided by': typeName.get(v.provider_type_id) ?? null,
    });
    const duplicate = (error: { code?: string; message: string }) =>
      error.code === '23505'
        ? jsonError('Another service category already has that name.', 409)
        : jsonError(error.message, error.code === '22023' ? 400 : 500);

    if (body.service_category_id) {
      const { data: before } = await supabase
        .from('service_categories')
        .select('name, item_singular, item_plural, scheduled, per_organization_pricing, provider_type_id')
        .eq('id', body.service_category_id)
        .maybeSingle();
      if (!before) return jsonError('Service category not found', 404);
      const { error } = await supabase.from('service_categories').update(values).eq('id', body.service_category_id);
      if (error) return duplicate(error);
      const changes = diff(describe(before as typeof values), describe(values));
      if (changes.length) {
        await audit('service_categories', `Service category updated: ${values.name}`, {
          service_category_id: body.service_category_id,
          changes,
        });
      }
      return jsonSuccess({ service_category_id: body.service_category_id, updated: changes.length > 0 });
    }

    const { data: existing } = await supabase.from('service_categories').select('slug, sort_order');
    const slugs = new Set((existing ?? []).map((c) => c.slug));
    const base = slugify(values.name);
    let slug = base;
    for (let n = 2; slugs.has(slug); n++) slug = `${base}-${n}`;
    const sortOrder = Math.max(0, ...(existing ?? []).map((c) => c.sort_order)) + 1;
    const { data: created, error } = await supabase
      .from('service_categories')
      .insert({ ...values, slug, sort_order: sortOrder })
      .select('id')
      .single();
    if (error) return duplicate(error);
    await audit('service_categories', `Service category added: ${values.name}`, {
      service_category_id: created.id,
      changes: diff(null, describe(values)),
    });
    return jsonSuccess({ service_category_id: created.id, updated: true });
  }

  if (body.action === 'save_provider_type') {
    const values = {
      name: String(body.name ?? '').trim(),
      name_plural: String(body.name_plural ?? '').trim(),
      slug: String(body.slug ?? '').trim().toLowerCase(),
      page_template_key: String(body.page_template_key ?? '').trim() || 'provider',
    };
    if (!values.name || !values.name_plural) {
      return jsonError('Say what one provider of this type is called, and more than one (e.g. Coach, Coaches).', 400);
    }
    if (!values.slug) values.slug = slugify(values.name_plural);
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(values.slug)) {
      return jsonError('A web address may use only lowercase letters, numbers and single hyphens, like coaches.', 400);
    }
    const { data: template } = await supabase.from('page_templates').select('name').eq('key', values.page_template_key).maybeSingle();
    if (!template) return jsonError('Choose the page template their pages start from.', 400);
    const describe = (v: typeof values, templateName: string) => ({
      Name: v.name,
      'More than one are called': v.name_plural,
      'Web address': `/${v.slug}/…`,
      'Page template': templateName,
    });
    const saveError = (error: { code?: string; message: string }) =>
      error.code === '23505'
        ? jsonError(
            error.message.includes('slug') ? `Another provider type already uses /${values.slug}.` : 'Another provider type already has that name.',
            409,
          )
        : error.code === '23514'
          ? jsonError(`/${values.slug} is kept for one of the site's own pages. Choose another address.`, 400)
          : jsonError(error.message, error.code === '22023' ? 400 : 500);

    if (body.provider_type_id) {
      const { data: before } = await supabase
        .from('provider_types')
        .select('name, name_plural, slug, page_template_key, page_templates(name)')
        .eq('id', body.provider_type_id)
        .maybeSingle();
      if (!before) return jsonError('Provider type not found', 404);
      const { error } = await supabase.from('provider_types').update(values).eq('id', body.provider_type_id);
      if (error) return saveError(error);
      const beforeTemplate = (before.page_templates as unknown as { name: string } | null)?.name ?? before.page_template_key;
      const changes = diff(describe(before, beforeTemplate), describe(values, template.name));
      if (changes.length) {
        await audit('provider_types', `Provider type updated: ${values.name}`, { provider_type_id: body.provider_type_id, changes });
      }
      return jsonSuccess({ provider_type_id: body.provider_type_id, updated: changes.length > 0 });
    }

    const { data: existing } = await supabase.from('provider_types').select('sort_order');
    const sortOrder = Math.max(0, ...(existing ?? []).map((t) => t.sort_order)) + 1;
    const { data: created, error } = await supabase
      .from('provider_types')
      .insert({ ...values, sort_order: sortOrder })
      .select('id')
      .single();
    if (error) return saveError(error);
    await audit('provider_types', `Provider type added: ${values.name}`, {
      provider_type_id: created.id,
      changes: diff(null, describe(values, template.name)),
    });
    return jsonSuccess({ provider_type_id: created.id, updated: true });
  }

  if (body.action === 'reorder_provider_types') {
    const ids: string[] = Array.isArray(body.provider_type_ids) ? body.provider_type_ids : [];
    const { data: rows } = await supabase.from('provider_types').select('id, name').order('sort_order').order('created_at');
    const current = rows ?? [];
    if (ids.length !== current.length || new Set(ids).size !== ids.length || !current.every((t) => ids.includes(t.id))) {
      return jsonError('Send every provider type, in the new order.', 400);
    }
    const nameOf = new Map(current.map((t) => [t.id, t.name]));
    const before = current.map((t) => t.name);
    const after = ids.map((id) => nameOf.get(id));
    if (JSON.stringify(before) === JSON.stringify(after)) return jsonSuccess({ updated: false });
    const results = await Promise.all(
      ids.map((id, index) => supabase.from('provider_types').update({ sort_order: index + 1 }).eq('id', id)),
    );
    const failed = results.find((r) => r.error);
    if (failed?.error) return jsonError(failed.error.message, 500);
    await audit('provider_types', 'Provider types reordered', { changes: [{ field: 'Order', from: before, to: after }] });
    return jsonSuccess({ updated: true });
  }

  if (body.action === 'delete_provider_type') {
    const { data: type } = await supabase
      .from('provider_types')
      .select('id, name, name_plural')
      .eq('id', body.provider_type_id ?? '')
      .maybeSingle();
    if (!type) return jsonError('Provider type not found', 404);
    const [{ count: holders }, { data: usedBy }, { count: pageCount }] = await Promise.all([
      supabase.from('provider_positions').select('provider_id', { count: 'exact', head: true }).eq('provider_type_id', type.id),
      supabase.from('service_categories').select('name').eq('provider_type_id', type.id),
      supabase.from('pages').select('id', { count: 'exact', head: true }).eq('provider_type_id', type.id),
    ]);
    if ((usedBy ?? []).length) {
      return jsonError(`${usedBy!.map((c) => c.name).join(' and ')} ${usedBy!.length === 1 ? 'is' : 'are'} provided by ${type.name_plural.toLowerCase()}. Choose another type there first.`, 409);
    }
    if ((holders ?? 0) > 0) {
      return jsonError(`${holders} ${holders === 1 ? 'provider is a' : 'providers are'} ${type.name.toLowerCase()}. Take the type off them first.`, 409);
    }
    // A provider's page for a type stays when the type is taken off them.
    if ((pageCount ?? 0) > 0) {
      return jsonError(`${pageCount} ${type.name.toLowerCase()} ${pageCount === 1 ? 'page is' : 'pages are'} still on the Pages screen. Delete ${pageCount === 1 ? 'it' : 'them'} first.`, 409);
    }
    const { error } = await supabase.from('provider_types').delete().eq('id', type.id);
    if (error) return jsonError(error.message, error.code === '23503' ? 409 : 500);
    await audit('provider_types', `Provider type removed: ${type.name}`, {
      provider_type_id: type.id,
      changes: [{ field: 'Provider type', from: type.name, to: null }],
    });
    return jsonSuccess({ deleted: true });
  }

  if (body.action === 'reorder_service_categories') {
    const ids: string[] = Array.isArray(body.service_category_ids) ? body.service_category_ids : [];
    const { data: rows } = await supabase.from('service_categories').select('id, name').order('sort_order').order('created_at');
    const current = rows ?? [];
    if (ids.length !== current.length || new Set(ids).size !== ids.length || !current.every((c) => ids.includes(c.id))) {
      return jsonError('Send every service category, in the new order.', 400);
    }
    const nameOf = new Map(current.map((c) => [c.id, c.name]));
    const before = current.map((c) => c.name);
    const after = ids.map((id) => nameOf.get(id));
    if (JSON.stringify(before) === JSON.stringify(after)) return jsonSuccess({ updated: false });
    const results = await Promise.all(
      ids.map((id, index) => supabase.from('service_categories').update({ sort_order: index + 1 }).eq('id', id)),
    );
    const failed = results.find((r) => r.error);
    if (failed?.error) return jsonError(failed.error.message, 500);
    await audit('service_categories', 'Service categories reordered', { changes: [{ field: 'Order', from: before, to: after }] });
    return jsonSuccess({ updated: true });
  }

  if (body.action === 'delete_service_category') {
    const { data: serviceCategory } = await supabase
      .from('service_categories')
      .select('id, name')
      .eq('id', body.service_category_id ?? '')
      .maybeSingle();
    if (!serviceCategory) return jsonError('Service category not found', 404);
    const { count: categoryCount } = await supabase
      .from('lesson_categories')
      .select('id', { count: 'exact', head: true })
      .eq('service_category_id', serviceCategory.id);
    if ((categoryCount ?? 0) > 0) {
      return jsonError(`Remove its ${categoryCount} ${categoryCount === 1 ? 'category' : 'categories'} first.`, 409);
    }
    const { count: total } = await supabase.from('service_categories').select('id', { count: 'exact', head: true });
    if ((total ?? 0) <= 1) return jsonError("The last service category can't be removed.", 409);
    const { error } = await supabase.from('service_categories').delete().eq('id', serviceCategory.id);
    if (error) return jsonError(error.message, 500);
    await audit('service_categories', `Service category removed: ${serviceCategory.name}`, {
      service_category_id: serviceCategory.id,
      changes: [{ field: 'Service category', from: serviceCategory.name, to: null }],
    });
    return jsonSuccess({ deleted: true });
  }

  if (body.action === 'save_category') {
    const name = String(body.name ?? '').trim();
    const restricted = body.restricted === true;
    const serviceCategoryId = body.service_category_id ? String(body.service_category_id) : null;
    if (!name) return jsonError('A category needs a name.', 400);
    const { data: serviceCategories } = await supabase.from('service_categories').select('id, name');
    const serviceCategoryName = new Map((serviceCategories ?? []).map((c) => [c.id, c.name]));
    if (serviceCategoryId && !serviceCategoryName.has(serviceCategoryId)) return jsonError('Service category not found', 404);

    if (body.category_id) {
      const { data: before } = await supabase
        .from('lesson_categories')
        .select('name, restricted, service_category_id')
        .eq('id', body.category_id)
        .maybeSingle();
      if (!before) return jsonError('Category not found', 404);
      const { error } = await supabase
        .from('lesson_categories')
        .update({ name, restricted, service_category_id: serviceCategoryId ?? before.service_category_id })
        .eq('id', body.category_id);
      if (error) {
        return error.code === '23505'
          ? jsonError('Another category already has that name.', 409)
          : jsonError(error.message, error.code === '22023' ? 400 : 500);
      }
      // Restricted categories show on every page to customers with access,
      // so they no longer belong to any particular Book Now page.
      if (restricted && !before.restricted) {
        await supabase.from('booking_page_categories').delete().eq('category_id', body.category_id);
      }
      const changes = diff(
        {
          Name: before.name,
          Restricted: before.restricted ? 'Yes' : 'No',
          'Service category': serviceCategoryName.get(before.service_category_id) ?? null,
        },
        {
          Name: name,
          Restricted: restricted ? 'Yes' : 'No',
          'Service category': serviceCategoryName.get(serviceCategoryId ?? before.service_category_id) ?? null,
        },
      );
      if (changes.length) {
        await audit('lesson_categories', `Lesson category updated: ${name}`, { category_id: body.category_id, changes });
      }
      return jsonSuccess({ category_id: body.category_id, updated: changes.length > 0 });
    }

    if (!serviceCategoryId) return jsonError('Choose the service category this category belongs to.', 400);
    const { data: existing } = await supabase.from('lesson_categories').select('slug, sort_order');
    const slugs = new Set((existing ?? []).map((c) => c.slug));
    const base = slugify(name);
    let slug = base;
    for (let n = 2; slugs.has(slug); n++) slug = `${base}-${n}`;
    const sortOrder = Math.max(0, ...(existing ?? []).map((c) => c.sort_order)) + 1;

    const { data: created, error } = await supabase
      .from('lesson_categories')
      .insert({ name, slug, restricted, sort_order: sortOrder, service_category_id: serviceCategoryId })
      .select('id')
      .single();
    if (error) {
      return error.code === '23505' ? jsonError('Another category already has that name.', 409) : jsonError(error.message, 500);
    }
    await audit('lesson_categories', `Lesson category added: ${name}`, {
      category_id: created.id,
      changes: [
        {
          field: 'Category',
          from: null,
          to: `${serviceCategoryName.get(serviceCategoryId)} › ${name}${restricted ? ' (restricted)' : ''}`,
        },
      ],
    });
    return jsonSuccess({ category_id: created.id, updated: true });
  }

  if (body.action === 'reorder_categories') {
    const ids: string[] = Array.isArray(body.category_ids) ? body.category_ids : [];
    const { data: categories } = await supabase.from('lesson_categories').select('id, name, sort_order').order('sort_order').order('created_at');
    const current = categories ?? [];
    if (ids.length !== current.length || !current.every((c) => ids.includes(c.id))) {
      return jsonError('Send every category, in the new order.', 400);
    }
    const nameOf = new Map(current.map((c) => [c.id, c.name]));
    const before = current.map((c) => c.name);
    const after = ids.map((id) => nameOf.get(id));
    if (JSON.stringify(before) === JSON.stringify(after)) return jsonSuccess({ updated: false });
    const results = await Promise.all(
      ids.map((id, index) => supabase.from('lesson_categories').update({ sort_order: index + 1 }).eq('id', id)),
    );
    const failed = results.find((r) => r.error);
    if (failed?.error) return jsonError(failed.error.message, 500);
    await audit('lesson_categories', 'Lesson categories reordered', { changes: [{ field: 'Order', from: before, to: after }] });
    return jsonSuccess({ updated: true });
  }

  if (body.action === 'delete_category') {
    const { data: category } = await supabase.from('lesson_categories').select('id, name').eq('id', body.category_id).maybeSingle();
    if (!category) return jsonError('Category not found', 404);
    const { count: lessonCount } = await supabase
      .from('services')
      .select('id', { count: 'exact', head: true })
      .eq('category_id', category.id);
    if ((lessonCount ?? 0) > 0) {
      return jsonError(`Move its ${lessonCount} ${plural(lessonCount!, 'service')} to another category first.`, 409);
    }
    const { count: categoryCount } = await supabase.from('lesson_categories').select('id', { count: 'exact', head: true });
    if ((categoryCount ?? 0) <= 1) return jsonError("The last category can't be removed.", 409);
    const { error } = await supabase.from('lesson_categories').delete().eq('id', category.id);
    if (error) return jsonError(error.message, 500);
    await audit('lesson_categories', `Lesson category removed: ${category.name}`, {
      category_id: category.id,
      changes: [{ field: 'Category', from: category.name, to: null }],
    });
    return jsonSuccess({ deleted: true });
  }

  if (body.action === 'move_lesson') {
    const [{ data: lesson }, { data: category }] = await Promise.all([
      supabase.from('services').select('id, name, category_id, lesson_categories(name)').eq('id', body.lesson_id).maybeSingle(),
      supabase.from('lesson_categories').select('id, name').eq('id', body.category_id).maybeSingle(),
    ]);
    if (!lesson) return jsonError('Service not found', 404);
    if (!category) return jsonError('Category not found', 404);
    if (lesson.category_id === category.id) return jsonSuccess({ updated: false });
    const { error } = await supabase.from('services').update({ category_id: category.id }).eq('id', lesson.id);
    if (error) return jsonError(error.message, error.code === '22023' ? 400 : 500);
    await audit('lessons', `Lesson moved: ${lesson.name} to ${category.name}`, {
      service_id: lesson.id,
      changes: [{ field: 'Category', from: (lesson as any).lesson_categories?.name ?? null, to: category.name }],
    });
    return jsonSuccess({ updated: true });
  }

  if (body.action === 'reorder_lessons') {
    const ids: string[] = Array.isArray(body.lesson_ids) ? body.lesson_ids : [];
    const [{ data: category }, { data: lessons }] = await Promise.all([
      supabase.from('lesson_categories').select('id, name').eq('id', body.category_id).maybeSingle(),
      supabase.from('services').select('id, name').eq('category_id', body.category_id).order('sort_order').order('name'),
    ]);
    if (!category) return jsonError('Category not found', 404);
    const current = lessons ?? [];
    if (ids.length !== current.length || new Set(ids).size !== ids.length || !current.every((l) => ids.includes(l.id))) {
      return jsonError('Send every service in the category, in the new order.', 400);
    }
    const nameOf = new Map(current.map((l) => [l.id, l.name]));
    const before = current.map((l) => l.name);
    const after = ids.map((id) => nameOf.get(id));
    if (JSON.stringify(before) === JSON.stringify(after)) return jsonSuccess({ updated: false });
    const results = await Promise.all(
      ids.map((id, index) => supabase.from('services').update({ sort_order: index + 1 }).eq('id', id)),
    );
    const failed = results.find((r) => r.error);
    if (failed?.error) return jsonError(failed.error.message, 500);
    await audit('lessons', `Lessons reordered in ${category.name}`, {
      category_id: category.id,
      changes: [{ field: 'Order', from: before, to: after }],
    });
    return jsonSuccess({ updated: true });
  }

  if (body.action === 'save_booking_pages') {
    const pages = body.pages && typeof body.pages === 'object' ? body.pages : {};
    const before = await bookingPagesSnapshot();
    const { error } = await supabase.rpc('save_booking_page_categories', { p_pages: pages });
    if (error) return jsonError(error.message, 400);
    const after = await bookingPagesSnapshot();
    const changes = diff(before, after);
    if (changes.length) await audit('booking_pages', 'Book Now pages updated', { changes });
    return jsonSuccess({ updated: changes.length > 0 });
  }

  if (body.action === 'add_booking_page') {
    const label = String(body.label ?? '').trim();
    if (!label) return jsonError('Name the Book Now list.', 400);
    let key = slugify(label);
    const { data: taken } = await supabase.from('booking_pages').select('key').like('key', `${key}%`);
    const keys = new Set((taken ?? []).map((row) => row.key));
    for (let n = 2; keys.has(key); n++) key = `${slugify(label)}-${n}`;
    const { data: last } = await supabase.from('booking_pages').select('sort_order').order('sort_order', { ascending: false }).limit(1).maybeSingle();
    const { error } = await supabase.from('booking_pages').insert({
      key,
      label,
      description: String(body.description ?? '').trim() || null,
      sort_order: (last?.sort_order ?? 0) + 1,
    });
    if (error) return jsonError(error.message, 400);
    await audit('booking_pages', `Book Now list added: ${label}`, { changes: [{ field: 'Book Now list', from: null, to: label }] });
    return jsonSuccess({ key });
  }

  if (body.action === 'delete_booking_page') {
    // The menu's list is what a plain /booking link offers.
    if (body.key === 'menu') return jsonError("The menu's Book Now list is what every plain booking link offers; it can't be removed.", 400);
    const { data: page } = await supabase.from('booking_pages').select('key, label').eq('key', body.key ?? '').maybeSingle();
    if (!page) return jsonError('Book Now list not found', 404);
    const [{ count: buttons }, { count: sections }] = await Promise.all([
      supabase.from('navigation_items').select('id', { count: 'exact', head: true }).eq('booking_page_key', page.key),
      supabase.from('page_sections').select('id', { count: 'exact', head: true }).eq('settings->>booking_page', page.key),
    ]);
    const users = (buttons ?? 0) + (sections ?? 0);
    if (users) return jsonError(`${users} button${users === 1 ? ' or section uses' : 's or sections use'} this list. Point them elsewhere first.`, 409);
    const { error } = await supabase.from('booking_pages').delete().eq('key', page.key);
    if (error) return jsonError(error.message, 400);
    await audit('booking_pages', `Book Now list removed: ${page.label}`, { changes: [{ field: 'Book Now list', from: page.label, to: null }] });
    return jsonSuccess({ deleted: true });
  }

  if (body.action === 'save_bike_type') {
    const name = String(body.name ?? '').trim();
    if (!name) return jsonError('A bike type needs a name.', 400);
    const before = body.bike_type_id
      ? (await supabase.from('bike_types').select('name').eq('id', body.bike_type_id).maybeSingle()).data
      : null;
    if (body.bike_type_id && !before) return jsonError('Bike type not found', 404);
    const { data: saved, error } = body.bike_type_id
      ? await supabase.from('bike_types').update({ name }).eq('id', body.bike_type_id).select('id').single()
      : await supabase.from('bike_types').insert({ name }).select('id').single();
    if (error) {
      return jsonError(error.code === '23505' ? `There's already a bike type called ${name}.` : error.message, error.code === '23505' ? 409 : 500);
    }
    if (before?.name !== name) {
      await audit('bike_types', `Bike type ${before ? 'renamed' : 'added'}: ${name}`, {
        bike_type_id: saved.id,
        changes: [{ field: 'Name', from: before?.name ?? null, to: name }],
      });
    }
    return jsonSuccess({ bike_type_id: saved.id, updated: before?.name !== name });
  }

  if (body.action === 'save_location_offerings') {
    const serviceIds: string[] = Array.isArray(body.service_ids) ? [...new Set<string>(body.service_ids)] : [];
    const bikeTypeIds: string[] = Array.isArray(body.bike_type_ids) ? [...new Set<string>(body.bike_type_ids)] : [];
    // Only a bike type ridable here can be restricted here.
    const restrictedIds: string[] = Array.isArray(body.restricted_bike_type_ids)
      ? [...new Set<string>(body.restricted_bike_type_ids)].filter((id) => bikeTypeIds.includes(id))
      : [];
    const [location, services, bikeTypes, currentLessons, currentBikes] = await Promise.all([
      supabase.from('locations').select('name').eq('id', body.location_id ?? '').maybeSingle(),
      supabase.from('services').select('id, name'),
      supabase.from('bike_types').select('id, name'),
      supabase.from('service_locations').select('service_id').eq('location_id', body.location_id ?? ''),
      supabase.from('bike_type_locations').select('bike_type_id, access').eq('location_id', body.location_id ?? ''),
    ]);
    if (!location.data) return jsonError('Location not found', 404);
    const lessonName = new Map((services.data ?? []).map((r) => [r.id, r.name]));
    const bikeName = new Map((bikeTypes.data ?? []).map((r) => [r.id, r.name]));
    if (serviceIds.some((id) => !lessonName.has(id)) || bikeTypeIds.some((id) => !bikeName.has(id))) {
      return jsonError('Unknown service or bike type.', 400);
    }
    const names = (ids: string[], nameOf: Map<string, string>) => ids.map((id) => nameOf.get(id)).sort();
    // A restricted bike type reads as "E-MTB (restricted)" in the audit log.
    const bikeNames = (rows: { bike_type_id: string; restricted: boolean }[]) =>
      rows.map((r) => `${bikeName.get(r.bike_type_id)}${r.restricted ? ' (restricted)' : ''}`).sort();
    const changes: ConfigChange[] = [
      {
        field: 'Lessons',
        from: names((currentLessons.data ?? []).map((r) => r.service_id), lessonName),
        to: names(serviceIds, lessonName),
      },
      {
        field: 'Bike types',
        from: bikeNames((currentBikes.data ?? []).map((r) => ({ bike_type_id: r.bike_type_id, restricted: r.access === 'restricted' }))),
        to: bikeNames(bikeTypeIds.map((id) => ({ bike_type_id: id, restricted: restrictedIds.includes(id) }))),
      },
    ].filter((c) => JSON.stringify(c.from) !== JSON.stringify(c.to));
    if (changes.length === 0) return jsonSuccess({ updated: false });

    const { error } = await supabase.rpc('save_location_offerings', {
      p_location_id: body.location_id,
      p_service_ids: serviceIds,
      p_bike_type_ids: bikeTypeIds,
      p_restricted_bike_type_ids: restrictedIds,
    });
    if (error) return jsonError(error.message, 400);
    await audit('locations', `Location offerings changed: ${location.data.name}`, { location_id: body.location_id, changes });
    return jsonSuccess({ updated: true });
  }

  if (body.action === 'reorder_bike_types') {
    const ids: string[] = Array.isArray(body.bike_type_ids) ? body.bike_type_ids : [];
    const { data: bikeTypes } = await supabase.from('bike_types').select('id, name').order('sort_order').order('name');
    const current = bikeTypes ?? [];
    if (ids.length !== current.length || new Set(ids).size !== ids.length || !current.every((b) => ids.includes(b.id))) {
      return jsonError('Send every bike type, in the new order.', 400);
    }
    const nameOf = new Map(current.map((b) => [b.id, b.name]));
    const before = current.map((b) => b.name);
    const after = ids.map((id) => nameOf.get(id));
    if (JSON.stringify(before) === JSON.stringify(after)) return jsonSuccess({ updated: false });
    const results = await Promise.all(
      ids.map((id, index) => supabase.from('bike_types').update({ sort_order: index + 1 }).eq('id', id)),
    );
    const failed = results.find((r) => r.error);
    if (failed?.error) return jsonError(failed.error.message, 500);
    await audit('bike_types', 'Bike types reordered', { changes: [{ field: 'Order', from: before, to: after }] });
    return jsonSuccess({ updated: true });
  }

  if (body.action === 'delete_bike_type') {
    const { data: before } = await supabase.from('bike_types').select('name').eq('id', body.bike_type_id ?? '').maybeSingle();
    if (!before) return jsonError('Bike type not found', 404);
    // bookings.bike_type_id has no cascade, so a booked bike type stays.
    const { error } = await supabase.from('bike_types').delete().eq('id', body.bike_type_id);
    if (error) {
      return error.code === '23503'
        ? jsonError(`Lessons have been booked on ${before.name}, so it can't be deleted.`, 409)
        : jsonError(error.message, 500);
    }
    await audit('bike_types', `Bike type deleted: ${before.name}`, {
      bike_type_id: body.bike_type_id,
      changes: [{ field: 'Name', from: before.name, to: null }],
    });
    return jsonSuccess({ deleted: true });
  }

  return jsonError('Unknown action', 400);
});
