// manage-organization
//
// Backs the Service Pricing, Packages and Check Payments pages. For org admins (migration
// 0033): site admins for any organization, org admin coaches for their own.
//
// POST actions:
//   list            — the organizations the caller manages; every service
//                     (active ones, plus inactive ones still offered), each
//                     saying whether it's scheduled and priced per
//                     organization, with
//                     each organization's offering and price; and each
//                     organization's packages with their lessons, how many
//                     times they've been bought, and whether they can still be
//                     deleted (never checked out, not even a failed checkout)
//   save_offerings  — { organization_id, offerings: [{ service_id, offered,
//                     price_cents }] } which services the organization offers
//                     and at what price (save_organization_offerings)
//   save_package    — { package: { id?, organization_id, name, description,
//                     price_cents, active, restricted }, services: [{ service_id,
//                     quantity, min_at_checkout }], access: [{ name, email, note }]
//                     — who may see an invitation-only package, matched by name,
//                     email or both (migration 0034)
//   delete_package  — { package_id } only one nobody has bought
//   refund_purchase — { purchase_id, amount_cents, note?, cancel_future? }
//     records a refund made outside the system: the purchase is marked
//     refunded so no more credits can be used, and its sessions still to
//     come are cancelled when asked (their credits are moot once refunded).
//     No money moves here.
//
// The lesson catalog itself (names, durations, riders, locations) stays with
// site admins on the Services page. Every change is recorded in the audit log.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { canManageOrganization, getStaffAccess } from '../_shared/staffAccess.ts';
import { ConfigChange, getActorProfile, recordAuditEvent } from '../_shared/audit.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const money = (cents: number | null | undefined) => (typeof cents === 'number' ? `$${(cents / 100).toFixed(2)}` : null);

// Database validation messages (22023, P0002, 55000) are written for people.
function saveError(error: { code?: string; message: string }) {
  const status = error.code === 'P0002' ? 404 : error.code === '22023' || error.code === '55000' ? 400 : 500;
  return jsonError(error.message, status);
}

async function offeringsSnapshot(organizationId: string) {
  const { data } = await supabase
    .from('organization_services')
    .select('price_cents, services(name)')
    .eq('organization_id', organizationId)
    .eq('active', true);
  return Object.fromEntries(
    ((data ?? []) as any[])
      .map((o) => [o.services?.name ?? 'Lesson', money(o.price_cents)])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  ) as Record<string, string | null>;
}

async function packageSnapshot(packageId: string) {
  const { data } = await supabase
    .from('packages')
    .select('name, description, price_cents, active, restricted, organization_id, organizations(name), package_services(quantity, min_at_checkout, sort_order, services(name)), package_access(name, email, note)')
    .eq('id', packageId)
    .maybeSingle();
  if (!data) return null;
  const allowed = [...((data as any).package_access ?? [])]
    .map((a) => [a.name, a.email, a.note].filter(Boolean).join(' · '))
    .sort();
  const lessons = [...((data as any).package_services ?? [])]
    .sort((a, b) => a.sort_order - b.sort_order)
    .map((s) => `${s.services?.name}: ${s.quantity} (schedule ${s.min_at_checkout} at checkout)`);
  return {
    organization_id: data.organization_id as string,
    organization_name: (data as any).organizations?.name as string,
    fields: {
      Name: data.name,
      Description: data.description,
      Price: money(data.price_cents),
      Active: data.active ? 'Yes' : 'No',
      Visibility: data.restricted ? 'Invitation only' : 'Everyone',
      'Customers allowed': allowed,
      Lessons: lessons,
    } as Record<string, unknown>,
  };
}

function diff(before: Record<string, unknown> | null, after: Record<string, unknown>): ConfigChange[] {
  return Object.keys({ ...(before ?? {}), ...after })
    .filter((field) => JSON.stringify(before?.[field] ?? null) !== JSON.stringify(after[field] ?? null))
    .map((field) => ({ field, from: before?.[field] ?? null, to: after[field] ?? null }));
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const staff = await getStaffAccess(req, supabase);
  if (!staff || staff.role === 'service' || !staff.isOrgAdmin) return jsonError('Org admin access required', 403);

  const body = await req.json().catch(() => ({}));
  const audit = async (area: string, summary: string, organizationId: string, organizationName: string, details: Record<string, unknown>) => {
    const actor = await getActorProfile(supabase, staff.userId);
    await recordAuditEvent(supabase, {
      event_type: 'config_change',
      summary,
      actor_user_id: staff.userId,
      // Not staff.role directly: it can be 'service', which audit_log's own
      // check constraint rejects — the row would be refused and the event
      // lost. A service-role caller is not a person, which is what null says.
      actor_role: staff.role === 'service' ? null : staff.role,
      actor_name: actor.name,
      actor_email: actor.email,
      details: { area, organization_id: organizationId, organization_name: organizationName, ...details },
    });
  };
  const organizationName = async (organizationId: string) =>
    (await supabase.from('organizations').select('name').eq('id', organizationId).maybeSingle()).data?.name ?? null;

  if (body.action === 'list') {
    let orgQuery = supabase.from('organizations').select('id, name').order('name');
    if (staff.organizationId) orgQuery = orgQuery.eq('id', staff.organizationId);
    const { data: organizations, error: orgError } = await orgQuery;
    if (orgError) return jsonError(orgError.message, 500);
    const orgIds = (organizations ?? []).map((o) => o.id);

    const [lessons, offerings, packages, purchases] = await Promise.all([
      supabase
        .from('services')
        // Service Pricing lists the services each organization prices for
        // itself; a service category without per-organization pricing has one
        // price, set on Services (migration 20261205124515). Packages take only
        // scheduled ones (the database refuses the rest); Check Payments takes
        // any the organization offers.
        .select('id, name, duration_minutes, max_riders, price_cents, active, lesson_categories!inner(name, service_categories!inner(scheduled, per_organization_pricing))')
        .order('name'),
      supabase.from('organization_services').select('organization_id, service_id, price_cents, active').in('organization_id', orgIds),
      supabase
        .from('packages')
        .select('id, organization_id, name, description, price_cents, active, restricted, created_at, package_services(service_id, quantity, min_at_checkout, sort_order), package_access(name, email, note)')
        .in('organization_id', orgIds)
        .order('name'),
      supabase
        .from('package_purchases')
        .select(
          `id, package_id, status, purchased_at, expires_at, price_cents, refunded_amount_cents, refunded_at, refund_note,
           order_id, orders(order_number, customers(name, email)),
           package_purchase_items(id, quantity, services(name))`,
        )
        .in('organization_id', orgIds)
        .order('purchased_at', { ascending: false }),
    ]);
    const failed = [lessons, offerings, packages, purchases].find((r) => r.error);
    if (failed?.error) return jsonError(failed.error.message, 500);

    const offeringRows = offerings.data ?? [];
    const purchaseCounts = new Map<string, number>();
    const checkedOut = new Set<string>();
    for (const p of (purchases.data ?? []) as any[]) {
      checkedOut.add(p.package_id);
      if (p.status !== 'failed') purchaseCounts.set(p.package_id, (purchaseCounts.get(p.package_id) ?? 0) + 1);
    }

    // What each purchase has left, for the Packages page's purchase list.
    const purchaseRows = [];
    for (const p of (purchases.data ?? []) as any[]) {
      if (p.status === 'failed') continue;
      const credits = [];
      for (const item of p.package_purchase_items ?? []) {
        const { data: used } = await supabase.rpc('package_credits_used', { p_item_id: item.id });
        credits.push({
          service_name: item.services?.name ?? 'Lesson',
          quantity: item.quantity,
          used: used ?? 0,
          remaining: Math.max(0, item.quantity - (used ?? 0)),
        });
      }
      purchaseRows.push({
        purchase_id: p.id,
        package_id: p.package_id,
        status: p.status,
        buyer_name: p.orders?.customers?.name ?? null,
        buyer_email: p.orders?.customers?.email ?? null,
        order_number: p.orders?.order_number ?? null,
        purchased_at: p.purchased_at,
        expires_at: p.expires_at,
        expired: !!p.expires_at && new Date(p.expires_at) < new Date(),
        price_cents: p.price_cents,
        refunded_amount_cents: p.refunded_amount_cents,
        refunded_at: p.refunded_at,
        refund_note: p.refund_note,
        credits,
      });
    }

    return jsonSuccess({
      organizations: organizations ?? [],
      lessons: (lessons.data ?? [])
        .filter((l) => l.active || offeringRows.some((o) => o.service_id === l.id && o.active))
        .map((l) => ({
          id: l.id,
          name: l.name,
          category: (l as any).lesson_categories?.name ?? null,
          scheduled: (l as any).lesson_categories?.service_categories?.scheduled !== false,
          per_organization_pricing: (l as any).lesson_categories?.service_categories?.per_organization_pricing !== false,
          duration_minutes: l.duration_minutes,
          max_riders: l.max_riders,
          default_price_cents: l.price_cents,
          active: l.active,
          offerings: offeringRows
            .filter((o) => o.service_id === l.id)
            .map(({ organization_id, price_cents, active }) => ({ organization_id, price_cents, offered: active })),
        })),
      purchases: purchaseRows,
      packages: (packages.data ?? []).map((p) => ({
        id: p.id,
        organization_id: p.organization_id,
        name: p.name,
        description: p.description,
        price_cents: p.price_cents,
        active: p.active,
        restricted: p.restricted,
        access: ((p as any).package_access ?? []).map((a: any) => ({
          name: a.name ?? '',
          email: a.email ?? '',
          note: a.note ?? '',
        })),
        purchase_count: purchaseCounts.get(p.id) ?? 0,
        deletable: !checkedOut.has(p.id),
        services: [...((p as any).package_services ?? [])]
          .sort((a, b) => a.sort_order - b.sort_order)
          .map(({ service_id, quantity, min_at_checkout }) => ({ service_id, quantity, min_at_checkout })),
      })),
    });
  }

  if (body.action === 'save_offerings') {
    const organizationId = body.organization_id;
    if (!canManageOrganization(staff, organizationId)) {
      return jsonError("You can only change your own organization's prices.", 403);
    }
    const name = await organizationName(organizationId);
    if (!name) return jsonError('Organization not found', 404);

    const before = await offeringsSnapshot(organizationId);
    const { error } = await supabase.rpc('save_organization_offerings', {
      p_organization_id: organizationId,
      p_offerings: Array.isArray(body.offerings) ? body.offerings : [],
    });
    if (error) return saveError(error);
    const after = await offeringsSnapshot(organizationId);
    const changes = diff(before, after).map((c) => ({ ...c, field: `${c.field} price` }));
    if (changes.length) {
      await audit('lesson_pricing', `Lesson pricing updated for ${name}`, organizationId, name, { changes });
    }
    return jsonSuccess({ saved: true, updated: changes.length > 0 });
  }

  if (body.action === 'save_package') {
    const pkg = body.package ?? {};
    const existing = pkg.id ? await packageSnapshot(pkg.id) : null;
    if (pkg.id && !existing) return jsonError('Package not found', 404);
    const organizationId = existing?.organization_id ?? pkg.organization_id;
    if (!canManageOrganization(staff, organizationId)) {
      return jsonError("You can only change your own organization's packages.", 403);
    }

    const { data: packageId, error } = await supabase.rpc('save_package', {
      p_package: { ...pkg, organization_id: organizationId },
      p_services: Array.isArray(body.services) ? body.services : [],
    });
    if (error) return saveError(error);

    if (Array.isArray(body.access)) {
      const { error: accessError } = await supabase.rpc('set_package_access', {
        p_package_id: packageId,
        p_rules: body.access,
        p_granted_by: staff.userId,
      });
      if (accessError) return saveError(accessError);
    }

    const after = await packageSnapshot(packageId);
    const changes = after ? diff(existing?.fields ?? null, after.fields) : [];
    if (after && changes.length) {
      await audit(
        'packages',
        `Package ${existing ? 'updated' : 'added'} for ${after.organization_name}: ${after.fields.Name}`,
        organizationId,
        after.organization_name,
        { package_id: packageId, changes },
      );
    }
    return jsonSuccess({ package_id: packageId, updated: changes.length > 0 });
  }

  if (body.action === 'refund_purchase') {
    const { data: purchase } = await supabase
      .from('package_purchases')
      .select('id, organization_id, package_name, price_cents, status, order_id, orders(order_number), customers:orders(customers(name))')
      .eq('id', body.purchase_id ?? '')
      .maybeSingle();
    if (!purchase) return jsonError('Package purchase not found', 404);
    if (!canManageOrganization(staff, purchase.organization_id)) {
      return jsonError("You can only refund your own organization's packages.", 403);
    }

    const { error } = await supabase.rpc('refund_package_purchase', {
      p_purchase_id: purchase.id,
      p_amount_cents: body.amount_cents,
      p_note: body.note ?? null,
      p_refunded_by: staff.userId,
    });
    if (error) return saveError(error);

    // Sessions still to come are cancelled when asked; past ones are left
    // alone as a record of what happened.
    let cancelled: string[] = [];
    if (body.cancel_future) {
      const { data: upcoming } = await supabase
        .from('bookings')
        .select('id, package_purchase_items!inner(purchase_id)')
        .eq('package_purchase_items.purchase_id', purchase.id)
        .eq('status', 'confirmed')
        .gt('starts_at', new Date().toISOString());
      cancelled = (upcoming ?? []).map((b: any) => b.id);
      if (cancelled.length > 0) {
        await supabase.from('bookings').update({ status: 'cancelled' }).in('id', cancelled);
        for (const id of cancelled) {
          await supabase.functions.invoke('sync-calendar-event', { body: { booking_id: id, remove: true } });
        }
      }
    }

    const name = (await organizationName(purchase.organization_id)) ?? 'the organization';
    await audit('packages', `${purchase.package_name} refunded for ${name}`, purchase.organization_id, name, {
      package_purchase_id: purchase.id,
      order_number: (purchase as any).orders?.order_number ?? null,
      cancelled_bookings: cancelled.length,
      changes: [
        { field: 'Package purchase', from: 'Active', to: 'Refunded' },
        { field: 'Amount refunded', from: null, to: money(body.amount_cents) },
        ...(body.note ? [{ field: 'Note', from: null, to: String(body.note) }] : []),
        ...(cancelled.length
          ? [{ field: 'Sessions cancelled', from: null, to: `${cancelled.length}` }]
          : []),
      ],
    });
    return jsonSuccess({ refunded: true, cancelled_bookings: cancelled.length });
  }

  if (body.action === 'delete_package') {
    const existing = body.package_id ? await packageSnapshot(body.package_id) : null;
    if (!existing) return jsonError('Package not found', 404);
    if (!canManageOrganization(staff, existing.organization_id)) {
      return jsonError("You can only change your own organization's packages.", 403);
    }
    const { error } = await supabase.rpc('delete_package', { p_package_id: body.package_id });
    if (error) return saveError(error);
    await audit(
      'packages',
      `Package deleted for ${existing.organization_name}: ${existing.fields.Name}`,
      existing.organization_id,
      existing.organization_name,
      { package_id: body.package_id, changes: diff(existing.fields, {}).map((c) => ({ ...c, to: null })) },
    );
    return jsonSuccess({ deleted: true });
  }

  return jsonError('Unknown action', 400);
});
