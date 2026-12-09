// manage-coupons
//
// Backs the Coupons page: codes customers enter at checkout for money off
// (migration coupons, which describes every setting). For org admins: site
// admins manage every organization's coupons and the ones for every
// organization; org admin coaches manage their own organization's.
//
// POST actions:
//   list   — { } the organizations the caller manages, their coupons with how
//            many times each has been used, and what a coupon can be narrowed
//            to: lessons, lesson categories, packages, events, coaches and
//            locations
//   save   — { coupon: { id?, organization_id (null: every organization),
//            code, description, active, discount_type, percent_bps,
//            amount_cents, amount_per, max_discount_cents, min_subtotal_cents,
//            applies_to_lessons, applies_to_packages, applies_to_events,
//            service_ids, lesson_category_ids, package_ids, event_ids,
//            provider_ids, location_ids, customer_emails, starts_on, ends_on,
//            max_uses, max_uses_per_customer, reduces_commission,
//            waives_fees } } waives_fees: takes the organization's fees off
//            the order too (migration fee_rules).
//            Orders keep what they were sold with, so editing a coupon only
//            changes what it does from now on.
//   delete — { coupon_id } only a coupon no order has used; one that has can
//            be turned off instead, so its orders still say which coupon
//            they had.
//
// A coupon someone may not manage is answered as not found, the same as one
// that doesn't exist.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { canManageOrganization, getStaffAccess, StaffAccess } from '../_shared/staffAccess.ts';
import { ConfigChange, getActorProfile, recordAuditEvent } from '../_shared/audit.ts';
import { isAddress } from '../_shared/emailAddress.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const money = (cents: number | null | undefined) => (typeof cents === 'number' ? `$${(cents / 100).toFixed(2)}` : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const COUPON_COLUMNS =
  'id, organization_id, code, description, active, discount_type, percent_bps, amount_cents, amount_per, ' +
  'max_discount_cents, min_subtotal_cents, applies_to_lessons, applies_to_packages, applies_to_events, ' +
  'service_ids, lesson_category_ids, package_ids, event_ids, provider_ids, location_ids, customer_emails, ' +
  'starts_on, ends_on, max_uses, max_uses_per_customer, reduces_commission, waives_fees, created_at, updated_at';

// Who may manage a coupon: an every-organization one is a site admin's.
function canManageCoupon(staff: StaffAccess, organizationId: string | null) {
  if (organizationId === null) return staff.role === 'admin';
  return canManageOrganization(staff, organizationId);
}

// What a coupon is set to, in words, for the audit log's before and after.
async function snapshot(coupon: any): Promise<Record<string, unknown>> {
  const names = async (table: string, ids: string[]) => {
    if (!ids?.length) return [];
    const { data } = await supabase.from(table).select('id, name').in('id', ids);
    return (data ?? []).map((r: any) => r.name).sort();
  };
  const [organization, lessons, categories, packages, events, coaches, locations] = await Promise.all([
    coupon.organization_id ? names('organizations', [coupon.organization_id]) : Promise.resolve(['Every organization']),
    names('services', coupon.service_ids),
    names('lesson_categories', coupon.lesson_category_ids),
    names('packages', coupon.package_ids),
    names('events', coupon.event_ids),
    names('providers', coupon.provider_ids),
    names('locations', coupon.location_ids),
  ]);
  return {
    Organization: organization[0] ?? null,
    Code: coupon.code,
    Description: coupon.description ?? null,
    Active: coupon.active ? 'Yes' : 'No',
    Discount:
      coupon.discount_type === 'percent'
        ? `${coupon.percent_bps / 100}% off`
        : `${money(coupon.amount_cents)} off ${coupon.amount_per === 'item' ? 'each item' : 'the order'}`,
    'Most off one order': money(coupon.max_discount_cents),
    'Minimum spend': coupon.min_subtotal_cents ? money(coupon.min_subtotal_cents) : null,
    'Applies to': [
      coupon.applies_to_lessons && 'Lessons',
      coupon.applies_to_packages && 'Packages',
      coupon.applies_to_events && 'Events',
    ].filter(Boolean),
    Lessons: lessons,
    'Lesson categories': categories,
    Packages: packages,
    Events: events,
    Coaches: coaches,
    Locations: locations,
    'Customer emails': [...(coupon.customer_emails ?? [])].sort(),
    'Starts on': coupon.starts_on ?? null,
    'Ends on': coupon.ends_on ?? null,
    'Total uses allowed': coupon.max_uses ?? null,
    'Uses per customer': coupon.max_uses_per_customer ?? null,
    Commission: coupon.reduces_commission ? 'On the discounted amount' : 'On the full price',
    Fees: coupon.waives_fees ? 'Waived' : 'Charged',
  };
}

function diff(before: Record<string, unknown> | null, after: Record<string, unknown>): ConfigChange[] {
  return Object.keys(after)
    .filter((field) => JSON.stringify(before?.[field] ?? null) !== JSON.stringify(after[field] ?? null))
    .map((field) => ({ field, from: before?.[field] ?? null, to: after[field] ?? null }));
}

// A whole number of cents, or null when blank; undefined when it isn't one.
function cents(value: unknown): number | null | undefined {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

function ids(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.map(String).filter((id) => UUID.test(id)))] : [];
}

// The coupon as it will be stored, or what's wrong with it.
function validate(input: any): { row: Record<string, unknown> } | { error: string } {
  const code = String(input.code ?? '').trim();
  if (!/^[A-Za-z0-9_-]{3,40}$/.test(code)) {
    return { error: 'A code is 3 to 40 letters, numbers, dashes or underscores, with no spaces.' };
  }

  const discountType = input.discount_type === 'amount' ? 'amount' : input.discount_type === 'percent' ? 'percent' : null;
  if (!discountType) return { error: 'Choose a percentage or an amount off.' };
  let percentBps: number | null = null;
  let amountCents: number | null = null;
  if (discountType === 'percent') {
    percentBps = Number(input.percent_bps);
    if (!Number.isInteger(percentBps) || percentBps < 1 || percentBps > 10000) {
      return { error: 'The percentage off has to be more than 0% and at most 100%.' };
    }
  } else {
    const amount = cents(input.amount_cents);
    if (!amount) return { error: 'Enter the amount off.' };
    amountCents = amount;
  }
  const amountPer = input.amount_per === 'item' ? 'item' : 'order';

  const maxDiscount = cents(input.max_discount_cents);
  if (maxDiscount === undefined || maxDiscount === 0) return { error: 'The most off one order has to be more than $0, or blank.' };
  const minSubtotal = cents(input.min_subtotal_cents);
  if (minSubtotal === undefined) return { error: 'The minimum spend has to be an amount, or blank.' };

  const lessons = input.applies_to_lessons !== false;
  const packages = input.applies_to_packages !== false;
  const events = input.applies_to_events !== false;
  if (!lessons && !packages && !events) return { error: 'Choose at least one of lessons, packages and events.' };

  const emails = [
    ...new Set(
      (Array.isArray(input.customer_emails) ? input.customer_emails : [])
        .map((e: unknown) => String(e ?? '').trim().toLowerCase())
        .filter(Boolean),
    ),
  ] as string[];
  const badEmail = emails.find((e) => !isAddress(e));
  if (badEmail) return { error: `${badEmail} isn't an email address.` };

  const startsOn = input.starts_on ? String(input.starts_on) : null;
  const endsOn = input.ends_on ? String(input.ends_on) : null;
  if ((startsOn && !DAY.test(startsOn)) || (endsOn && !DAY.test(endsOn))) return { error: 'Enter the dates as dates.' };
  if (startsOn && endsOn && endsOn < startsOn) return { error: 'The last day can\'t be before the first.' };

  const count = (value: unknown, label: string): number | null | { error: string } => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : { error: `${label} has to be a whole number above 0, or blank.` };
  };
  const maxUses = count(input.max_uses, 'Total uses');
  if (maxUses && typeof maxUses === 'object') return maxUses;
  const perCustomer = count(input.max_uses_per_customer, 'Uses per customer');
  if (perCustomer && typeof perCustomer === 'object') return perCustomer;

  return {
    row: {
      code,
      description: String(input.description ?? '').trim() || null,
      active: input.active !== false,
      discount_type: discountType,
      percent_bps: percentBps,
      amount_cents: amountCents,
      amount_per: amountPer,
      max_discount_cents: maxDiscount,
      min_subtotal_cents: minSubtotal ?? 0,
      applies_to_lessons: lessons,
      applies_to_packages: packages,
      applies_to_events: events,
      // A narrowing list only means something for what the coupon applies to.
      service_ids: lessons ? ids(input.service_ids) : [],
      lesson_category_ids: lessons ? ids(input.lesson_category_ids) : [],
      package_ids: packages ? ids(input.package_ids) : [],
      event_ids: events ? ids(input.event_ids) : [],
      provider_ids: lessons || events ? ids(input.provider_ids) : [],
      location_ids: lessons || events ? ids(input.location_ids) : [],
      customer_emails: emails,
      starts_on: startsOn,
      ends_on: endsOn,
      max_uses: maxUses,
      max_uses_per_customer: perCustomer,
      reduces_commission: input.reduces_commission !== false,
      waives_fees: input.waives_fees === true,
    },
  };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const staff = await getStaffAccess(req, supabase);
  if (!staff || staff.role === 'service' || !staff.isOrgAdmin) return jsonError('Org admin access required', 403);

  const body = await req.json().catch(() => ({}));

  const audit = async (summary: string, organizationId: string | null, details: Record<string, unknown>) => {
    const actor = await getActorProfile(supabase, staff.userId);
    const organizationName = organizationId
      ? (await supabase.from('organizations').select('name').eq('id', organizationId).maybeSingle()).data?.name ?? null
      : 'Every organization';
    await recordAuditEvent(supabase, {
      event_type: 'config_change',
      summary,
      actor_user_id: staff.userId,
      actor_role: staff.role === 'service' ? null : staff.role,
      actor_name: actor.name,
      actor_email: actor.email,
      details: { area: 'coupons', organization_id: organizationId, organization_name: organizationName, ...details },
    });
  };

  const loadCoupon = async (couponId: unknown) => {
    if (typeof couponId !== 'string' || !UUID.test(couponId)) return null;
    const { data } = await supabase.from('coupons').select(COUPON_COLUMNS).eq('id', couponId).maybeSingle();
    return data && canManageCoupon(staff, (data as any).organization_id) ? (data as any) : null;
  };

  if (body.action === 'list') {
    let orgQuery = supabase.from('organizations').select('id, name').order('name');
    if (staff.organizationId) orgQuery = orgQuery.eq('id', staff.organizationId);
    const { data: organizations, error: orgError } = await orgQuery;
    if (orgError) return jsonError(orgError.message, 500);
    const orgIds = (organizations ?? []).map((o) => o.id);

    let couponQuery = supabase.from('coupons').select(COUPON_COLUMNS).order('code');
    couponQuery = staff.organizationId
      ? couponQuery.eq('organization_id', staff.organizationId)
      : couponQuery;
    const [coupons, lessons, categories, packages, events, coaches, locations] = await Promise.all([
      couponQuery,
      supabase.from('services').select('id, name, category_id, active').order('name'),
      supabase.from('lesson_categories').select('id, name').order('sort_order'),
      supabase.from('packages').select('id, organization_id, name, active').in('organization_id', orgIds).order('name'),
      supabase
        .from('events')
        .select('id, organization_id, name, starts_at, status')
        .eq('kind', 'internal')
        .in('organization_id', orgIds)
        .order('starts_at', { ascending: false }),
      supabase.from('providers').select('id, organization_id, name, active').in('organization_id', orgIds).order('name'),
      supabase.from('locations').select('id, name, status').order('sort_order'),
    ]);
    const failed = [coupons, lessons, categories, packages, events, coaches, locations].find((r) => r.error);
    if (failed?.error) return jsonError(failed.error.message, 500);

    // Uses: orders carrying the coupon that didn't fail or get cancelled.
    const couponIds = (coupons.data ?? []).map((c: any) => c.id);
    const uses = new Map<string, number>();
    const ordered = new Set<string>();
    if (couponIds.length) {
      const { data: orders, error } = await supabase.from('orders').select('coupon_id, status').in('coupon_id', couponIds);
      if (error) return jsonError(error.message, 500);
      for (const o of orders ?? []) {
        ordered.add(o.coupon_id);
        if (o.status !== 'failed' && o.status !== 'cancelled') uses.set(o.coupon_id, (uses.get(o.coupon_id) ?? 0) + 1);
      }
    }

    return jsonSuccess({
      organizations: organizations ?? [],
      can_manage_every_organization: staff.role === 'admin',
      coupons: (coupons.data ?? []).map((c: any) => ({ ...c, uses: uses.get(c.id) ?? 0, deletable: !ordered.has(c.id) })),
      lessons: lessons.data ?? [],
      lesson_categories: categories.data ?? [],
      packages: packages.data ?? [],
      events: events.data ?? [],
      coaches: coaches.data ?? [],
      locations: locations.data ?? [],
    });
  }

  if (body.action === 'save') {
    const input = body.coupon ?? {};
    const existing = input.id ? await loadCoupon(input.id) : null;
    if (input.id && !existing) return jsonError('Coupon not found', 404);
    // The organization whose checkout takes the code. A coupon can move to
    // another one until an order has used it; after that its orders have to
    // keep saying whose coupon they had.
    const organizationId: string | null = input.organization_id || null;
    if (!canManageCoupon(staff, organizationId)) {
      return jsonError(
        organizationId === null
          ? 'Only a site admin can make a coupon for every organization.'
          : "You can only manage your own organization's coupons.",
        403,
      );
    }
    if (existing && existing.organization_id !== organizationId) {
      const { count } = await supabase.from('orders').select('id', { count: 'exact', head: true }).eq('coupon_id', existing.id);
      if (count) {
        return jsonError('Orders have used this coupon, so it has to stay with its organization. Make a new coupon instead.', 409);
      }
    }

    const checked = validate(input);
    if ('error' in checked) return jsonError(checked.error, 400);

    const row = { ...checked.row, updated_at: new Date().toISOString() };
    const { data: saved, error } = existing
      ? await supabase.from('coupons').update({ ...row, organization_id: organizationId }).eq('id', existing.id).select(COUPON_COLUMNS).single()
      : await supabase
          .from('coupons')
          .insert({ ...row, organization_id: organizationId, created_by: staff.userId })
          .select(COUPON_COLUMNS)
          .single();
    if (error) {
      if (error.code === '23505') return jsonError(`There's already a coupon with the code ${checked.row.code}.`, 409);
      if (error.code === '23514') return jsonError('Those coupon settings don\'t fit together. Check them and try again.', 400);
      return jsonError(error.message, 500);
    }

    const before = existing ? await snapshot(existing) : null;
    const changes = diff(before, await snapshot(saved));
    if (changes.length) {
      await audit(`Coupon ${existing ? 'updated' : 'added'}: ${(saved as any).code}`, organizationId, {
        coupon_id: (saved as any).id,
        changes,
      });
    }
    return jsonSuccess({ coupon_id: (saved as any).id, updated: changes.length > 0 });
  }

  if (body.action === 'delete') {
    const existing = await loadCoupon(body.coupon_id);
    if (!existing) return jsonError('Coupon not found', 404);
    const { count } = await supabase.from('orders').select('id', { count: 'exact', head: true }).eq('coupon_id', existing.id);
    if (count) {
      return jsonError('Orders have used this coupon, so it can\'t be deleted. Turn it off instead.', 409);
    }
    const { error } = await supabase.from('coupons').delete().eq('id', existing.id);
    if (error) {
      // An order took it between the check and the delete (orders_coupon_id_fkey).
      if (error.code === '23503') return jsonError('Orders have used this coupon, so it can\'t be deleted. Turn it off instead.', 409);
      return jsonError(error.message, 500);
    }
    await audit(`Coupon deleted: ${existing.code}`, existing.organization_id, {
      coupon_id: existing.id,
      changes: [{ field: 'Coupon', from: existing.code, to: null }],
    });
    return jsonSuccess({ deleted: true });
  }

  return jsonError('Unknown action', 400);
});
