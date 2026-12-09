// manage-fees
//
// Backs the Fees page: amounts an organization adds to its orders on top of
// the price, such as a 3% credit card fee (migration fee_rules, which
// describes every setting and when fees are worked out). For org admins:
// site admins manage every organization's, org admin providers their own.
//
// POST actions:
//   list   — { } the organizations the caller manages, with whether each
//            one's card processor says if a card is credit or debit; their
//            fee rules, each with whether an order has used it; and what a
//            rule can be narrowed to: services, categories and service
//            categories
//   save   — { rule: { id?, organization_id, name, percent_bps, flat_cents,
//            applies_to: 'all' | 'chosen', service_ids, lesson_category_ids,
//            service_category_ids, condition: 'always' | 'card',
//            skip_debit_and_prepaid, min_purchase_cents, max_purchase_cents,
//            active } } Orders keep the fees they were priced with, so an
//            edit only changes orders from now on.
//   delete — { rule_id } only a rule no order has used; one that has can be
//            turned off instead, so its orders still say what the fee was.
//
// A rule someone may not manage is answered as not found, the same as one
// that doesn't exist.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { canManageOrganization, getStaffAccess } from '../_shared/staffAccess.ts';
import { ConfigChange, getActorProfile, recordAuditEvent } from '../_shared/audit.ts';
import { binLookupConfigured } from '../_shared/binLookup.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const money = (cents: number | null | undefined) => (typeof cents === 'number' ? `$${(cents / 100).toFixed(2)}` : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RULE_COLUMNS =
  'id, organization_id, name, percent_bps, flat_cents, applies_to, service_ids, lesson_category_ids, ' +
  'service_category_ids, condition, skip_debit_and_prepaid, min_purchase_cents, max_purchase_cents, active, ' +
  'sort_order, created_at, updated_at';

// What a rule is set to, in words, for the audit log's before and after.
async function snapshot(rule: any): Promise<Record<string, unknown>> {
  const names = async (table: string, ids: string[]) => {
    if (!ids?.length) return [];
    const { data } = await supabase.from(table).select('id, name').in('id', ids);
    return (data ?? []).map((r: any) => r.name).sort();
  };
  const [services, categories, serviceCategories] = await Promise.all([
    names('services', rule.service_ids),
    names('lesson_categories', rule.lesson_category_ids),
    names('service_categories', rule.service_category_ids),
  ]);
  return {
    Name: rule.name,
    Active: rule.active ? 'Yes' : 'No',
    Amount: [rule.percent_bps ? `${rule.percent_bps / 100}%` : null, money(rule.flat_cents)].filter(Boolean).join(' + '),
    'Applies to': rule.applies_to === 'all' ? 'Everything' : 'Chosen services',
    Services: services,
    Categories: categories,
    'Service categories': serviceCategories,
    When:
      rule.condition === 'always'
        ? 'Always'
        : rule.skip_debit_and_prepaid
          ? 'Paying by credit card (not debit or prepaid)'
          : 'Paying by card',
    'Minimum purchase': money(rule.min_purchase_cents),
    'Maximum purchase': money(rule.max_purchase_cents),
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

// The rule as it will be stored, or what's wrong with it.
function validate(input: any): { row: Record<string, unknown> } | { error: string } {
  const name = String(input.name ?? '').trim();
  if (!name || name.length > 80) return { error: 'Give the fee a name of up to 80 characters: customers see it on their order.' };

  let percentBps: number | null = null;
  if (input.percent_bps !== null && input.percent_bps !== undefined && input.percent_bps !== '') {
    percentBps = Number(input.percent_bps);
    if (!Number.isInteger(percentBps) || percentBps < 0 || percentBps > 10000) {
      return { error: 'The percentage has to be between 0% and 100%, to two decimal places.' };
    }
    if (percentBps === 0) percentBps = null;
  }
  const flat = cents(input.flat_cents);
  if (flat === undefined) return { error: 'The flat amount has to be an amount, or blank.' };
  const flatCents = flat || null;
  if (!percentBps && !flatCents) return { error: 'Enter a percentage, a flat amount, or both.' };

  const appliesTo = input.applies_to === 'chosen' ? 'chosen' : 'all';
  const serviceIds = appliesTo === 'chosen' ? ids(input.service_ids) : [];
  const categoryIds = appliesTo === 'chosen' ? ids(input.lesson_category_ids) : [];
  const serviceCategoryIds = appliesTo === 'chosen' ? ids(input.service_category_ids) : [];
  if (appliesTo === 'chosen' && serviceIds.length + categoryIds.length + serviceCategoryIds.length === 0) {
    return { error: 'Choose the services, categories or service categories the fee applies to.' };
  }

  const condition = input.condition === 'card' ? 'card' : 'always';
  const min = cents(input.min_purchase_cents);
  const max = cents(input.max_purchase_cents);
  if (min === undefined || max === undefined) return { error: 'The purchase amounts have to be amounts, or blank.' };
  if (max === 0) return { error: 'The maximum purchase has to be more than $0, or blank.' };
  if (min !== null && max !== null && max < min) return { error: "The maximum purchase can't be less than the minimum." };

  return {
    row: {
      name,
      percent_bps: percentBps,
      flat_cents: flatCents,
      applies_to: appliesTo,
      service_ids: serviceIds,
      lesson_category_ids: categoryIds,
      service_category_ids: serviceCategoryIds,
      condition,
      skip_debit_and_prepaid: condition === 'card' && input.skip_debit_and_prepaid === true,
      min_purchase_cents: min,
      max_purchase_cents: max,
      active: input.active !== false,
    },
  };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const staff = await getStaffAccess(req, supabase);
  if (!staff || staff.role === 'service' || !staff.isOrgAdmin) return jsonError('Org admin access required', 403);

  const body = await req.json().catch(() => ({}));

  const audit = async (summary: string, organizationId: string, details: Record<string, unknown>) => {
    const actor = await getActorProfile(supabase, staff.userId);
    const organizationName =
      (await supabase.from('organizations').select('name').eq('id', organizationId).maybeSingle()).data?.name ?? null;
    await recordAuditEvent(supabase, {
      event_type: 'config_change',
      summary,
      actor_user_id: staff.userId,
      actor_role: staff.role === 'service' ? null : staff.role,
      actor_name: actor.name,
      actor_email: actor.email,
      details: { area: 'fees', organization_id: organizationId, organization_name: organizationName, ...details },
    });
  };

  const loadRule = async (ruleId: unknown) => {
    if (typeof ruleId !== 'string' || !UUID.test(ruleId)) return null;
    const { data } = await supabase.from('fee_rules').select(RULE_COLUMNS).eq('id', ruleId).maybeSingle();
    return data && canManageOrganization(staff, (data as any).organization_id) ? (data as any) : null;
  };

  const usedBy = async (ruleId: string) =>
    (await supabase.from('order_fees').select('id', { count: 'exact', head: true }).eq('fee_rule_id', ruleId)).count ?? 0;

  if (body.action === 'list') {
    let orgQuery = supabase.from('organizations').select('id, name').order('name');
    if (staff.organizationId) orgQuery = orgQuery.eq('id', staff.organizationId);
    const { data: organizations, error: orgError } = await orgQuery;
    if (orgError) return jsonError(orgError.message, 500);
    const orgIds = (organizations ?? []).map((o) => o.id);

    const [rules, services, categories, serviceCategories, methods] = await Promise.all([
      supabase.from('fee_rules').select(RULE_COLUMNS).in('organization_id', orgIds).order('sort_order').order('created_at'),
      supabase.from('services').select('id, name, category_id, active').order('name'),
      supabase.from('lesson_categories').select('id, name, service_category_id').order('sort_order'),
      supabase.from('service_categories').select('id, name').order('sort_order'),
      supabase
        .from('organization_payment_methods')
        .select('organization_id, payment_type')
        .in('organization_id', orgIds)
        .in('payment_type', ['authnet', 'stripe'])
        .eq('enabled', true),
    ]);
    const failed = [rules, services, categories, serviceCategories, methods].find((r) => r.error);
    if (failed?.error) return jsonError(failed.error.message, 500);

    const ruleIds = (rules.data ?? []).map((r: any) => r.id);
    const used = new Set<string>();
    if (ruleIds.length) {
      const { data: fees, error } = await supabase.from('order_fees').select('fee_rule_id').in('fee_rule_id', ruleIds);
      if (error) return jsonError(error.message, 500);
      for (const f of fees ?? []) used.add(f.fee_rule_id);
    }
    const processor = new Map((methods.data ?? []).map((m: any) => [m.organization_id, m.payment_type]));

    return jsonSuccess({
      organizations: (organizations ?? []).map((o) => ({
        ...o,
        card_processor: processor.get(o.id) ?? null,
        // Stripe says whether a card is credit, debit or prepaid; for
        // Authorize.net a BIN lookup does, once the site has its keys.
        card_funding_reported:
          processor.get(o.id) === 'stripe' || (processor.get(o.id) === 'authnet' && binLookupConfigured()),
      })),
      rules: (rules.data ?? []).map((r: any) => ({ ...r, deletable: !used.has(r.id) })),
      services: services.data ?? [],
      lesson_categories: categories.data ?? [],
      service_categories: serviceCategories.data ?? [],
    });
  }

  if (body.action === 'save') {
    const input = body.rule ?? {};
    const existing = input.id ? await loadRule(input.id) : null;
    if (input.id && !existing) return jsonError('Fee not found', 404);
    const organizationId: string | null = input.organization_id || null;
    if (!organizationId || !canManageOrganization(staff, organizationId)) {
      return jsonError("You can only manage your own organization's fees.", 403);
    }
    if (existing && existing.organization_id !== organizationId && (await usedBy(existing.id))) {
      return jsonError('Orders have this fee, so it has to stay with its organization. Make a new fee instead.', 409);
    }

    const checked = validate(input);
    if ('error' in checked) return jsonError(checked.error, 400);

    const row = { ...checked.row, organization_id: organizationId, updated_at: new Date().toISOString() };
    let sortOrder = existing?.sort_order;
    if (!existing) {
      const { data: last } = await supabase
        .from('fee_rules')
        .select('sort_order')
        .eq('organization_id', organizationId)
        .order('sort_order', { ascending: false })
        .limit(1)
        .maybeSingle();
      sortOrder = (last?.sort_order ?? -1) + 1;
    }
    const { data: saved, error } = existing
      ? await supabase.from('fee_rules').update(row).eq('id', existing.id).select(RULE_COLUMNS).single()
      : await supabase.from('fee_rules').insert({ ...row, sort_order: sortOrder }).select(RULE_COLUMNS).single();
    if (error) {
      if (error.code === '23514') return jsonError("Those fee settings don't fit together. Check them and try again.", 400);
      return jsonError(error.message, 500);
    }

    const before = existing ? await snapshot(existing) : null;
    const changes = diff(before, await snapshot(saved));
    if (changes.length) {
      await audit(`Fee ${existing ? 'updated' : 'added'}: ${(saved as any).name}`, organizationId, {
        fee_rule_id: (saved as any).id,
        changes,
      });
    }
    return jsonSuccess({ rule_id: (saved as any).id, updated: changes.length > 0 });
  }

  if (body.action === 'delete') {
    const existing = await loadRule(body.rule_id);
    if (!existing) return jsonError('Fee not found', 404);
    const inUse = "Orders have this fee, so it can't be deleted. Turn it off instead.";
    if (await usedBy(existing.id)) return jsonError(inUse, 409);
    const { error } = await supabase.from('fee_rules').delete().eq('id', existing.id);
    if (error) {
      // An order took it between the check and the delete (order_fees_fee_rule_id_fkey).
      if (error.code === '23503') return jsonError(inUse, 409);
      return jsonError(error.message, 500);
    }
    await audit(`Fee deleted: ${existing.name}`, existing.organization_id, {
      fee_rule_id: existing.id,
      changes: [{ field: 'Fee', from: existing.name, to: null }],
    });
    return jsonSuccess({ deleted: true });
  }

  return jsonError('Unknown action', 400);
});
