// get-forms-status
//
// Backs the Forms Status page, linked from each lesson's Google Calendar
// event: for one order, every rider on each lesson and whether they've
// completed each form the lesson's organization requires, by that form's own
// validity (the same rules has_valid_form uses; a declined answer to an
// approve/decline form still counts as completed).
//
// Coaches see their own organization's orders; admins see any order.
//
// POST { order_number }

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getStaffAccess, orderInScope } from '../_shared/staffAccess.ts';
import { recordAuditEvent } from '../_shared/audit.ts';
import { formsYearReader, loadSignedForms, riderForms, type RequiredForm } from '../_shared/formsStatus.ts';
import { lessonLabel } from '../_shared/lessonLabel.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);


Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();
  if (req.method !== 'POST') return jsonError('Method not allowed', 405);

  const staff = await getStaffAccess(req, supabase);
  if (!staff || staff.role === 'service') return jsonError('Coach or admin access required', 403);

  const body = await req.json().catch(() => ({}));

  // Recording that a rider and a signature are the same person. Coaches and
  // admins only, which the check above already enforces — this is a
  // judgement about who somebody is, and it makes a waiver count.
  //
  // The caller says which of the two records is the correct one to keep. It
  // is usually the signature — a rider fills in their own waiver, while the
  // rider line was typed by whoever did the booking — but the coach looking
  // at the two is the one who can tell, so it is their choice, not a rule.
  if (body.action === 'merge' || body.action === 'unlink') {
    const actor = staff.role === 'provider' ? `coach ${staff.coachId}` : 'admin';
    if (body.action === 'unlink') {
      const { data, error } = await supabase.rpc('unlink_rider_identity', {
        p_name: body.listed_name,
        p_email: body.listed_email,
      });
      if (error) return jsonError(error.message, 409);
      await recordAuditEvent(supabase, {
        event_type: 'order_change',
        summary: `Identity link removed for ${body.listed_name}`,
        details: { action: 'identity_unlinked', listed_email: body.listed_email },
      });
      return jsonSuccess({ removed: data === true });
    }

    const { data, error } = await supabase.rpc('merge_person_identities', {
      p_keep_name: body.keep_name,
      p_keep_email: body.keep_email,
      p_merge_name: body.merge_name,
      p_merge_email: body.merge_email,
      p_reason: body.reason,
      p_actor: actor,
    });
    if (error) return jsonError(error.message, 409);
    await recordAuditEvent(supabase, {
      event_type: 'order_change',
      summary:
        `${body.merge_name} <${body.merge_email}> merged into ` +
        `${body.keep_name} <${body.keep_email}>`,
      details: {
        action: 'identities_merged',
        person_id: data,
        kept_name: body.keep_name,
        kept_email: body.keep_email,
        merged_name: body.merge_name,
        merged_email: body.merge_email,
        reason: body.reason,
      },
    });
    return jsonSuccess({ person_id: data });
  }

  const orderNumber = Number(String(body.order_number ?? '').trim().replace(/^#/, ''));
  if (!Number.isInteger(orderNumber) || orderNumber <= 0) return jsonError('Enter an order number.', 400);

  const { data: order } = await supabase
    .from('orders')
    .select(
      `id, order_number, status, customers(name, email),
       order_items(services(name, duration_minutes),
         bookings!bookings_order_item_id_fkey(id, starts_at, status, providers(name, timezone, organization_id), locations(name), bike_types(name),
           riders(name, email, is_primary, created_at))),
       event_registrations(events(organization_id))`,
    )
    .eq('order_number', orderNumber)
    .maybeSingle();
  if (!order || !orderInScope(order, staff)) return jsonError(`Order #${orderNumber} not found.`, 404);

  const o = order as any;
  const lessons = (o.order_items ?? []).flatMap((item: any) =>
    (item.bookings ?? []).map((booking: any) => ({ service: item.services, booking })),
  );
  if (lessons.length === 0) return jsonError(`Order #${orderNumber} has no lessons.`, 404);

  const formsYear = await formsYearReader(supabase);
  const years = [...new Set(lessons.map((l: any) => formsYear(l.booking.starts_at, l.booking.providers?.organization_id)))] as number[];
  const { signed, error } = await loadSignedForms(supabase, years);
  if (error) return jsonError(error, 500);

  // For anybody still missing a form, the signatures that are probably
  // theirs: same name at another address, or somebody else at theirs. Offered
  // for a human to judge — nothing is linked without one.
  const candidates: Record<string, unknown[]> = {};
  for (const { booking } of lessons as any[]) {
    const year = formsYear(booking.starts_at, booking.providers?.organization_id);
    const organizationId = booking.providers?.organization_id ?? null;
    for (const r of booking.riders ?? []) {
      const forms = riderForms(signed, r.name, r.email, year, organizationId, o.id);
      if (forms.every((f) => f.completed)) continue;
      const { data } = await supabase.rpc('form_signature_candidates', {
        p_name: r.name,
        p_email: r.email,
        p_year: year,
        p_organization_id: organizationId,
      });
      if ((data ?? []).length > 0) candidates[`${booking.id}|${r.name}|${r.email}`] = data;
    }
  }

  return jsonSuccess({
    candidates,
    order: {
      id: o.id,
      order_number: o.order_number,
      status: o.status,
      customer_name: o.customers?.name ?? null,
    },
    // Every form any of the order's lessons needs, in order; each rider's own
    // list says which apply to their lesson.
    forms: [
      ...new Map<string, RequiredForm>(
        (lessons as any[])
          .flatMap(({ booking }) => signed.formsOf.get(booking.providers?.organization_id) ?? [])
          .map((f: RequiredForm) => [f.slug, f]),
      ).values(),
    ].map((f) => ({ slug: f.slug, label: f.label })),
    lessons: lessons.map(({ service, booking }: any) => {
      const year = formsYear(booking.starts_at, booking.providers?.organization_id);
      const riders = [...(booking.riders ?? [])]
        .sort(
          (a: any, b: any) =>
            Number(b.is_primary) - Number(a.is_primary) || String(a.created_at).localeCompare(String(b.created_at)),
        )
        .map((r: any) => {
          const forms = riderForms(signed, r.name, r.email, year, booking.providers?.organization_id, o.id);
          return { name: r.name, email: r.email, forms, complete: forms.every((f) => f.completed) };
        });
      return {
        booking_id: booking.id,
        service_name: lessonLabel(service?.name ?? 'Lesson', booking.bike_types?.name),
        starts_at: booking.starts_at,
        status: booking.status,
        timezone: booking.providers.timezone,
        provider_name: booking.providers?.name ?? null,
        organization_id: booking.providers?.organization_id ?? null,
        location_name: booking.locations?.name ?? null,
        year,
        riders,
        riders_complete: riders.filter((r: any) => r.complete).length,
      };
    }),
  });
});
