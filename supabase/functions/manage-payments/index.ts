// manage-payments
//
// Backs the Payments page. Coaches see their own organization's card payment
// attempts; admins see every organization's.
//
// POST actions:
//   list    — { status?, days?, organization_id? } attempts newest first
//             (at most 500), each with its organization and order, and
//             needs_attention: money that may be held with no order — a
//             charge not reversed 45 minutes on, or a reversal that failed.
//             status: all | attention | approved | declined | held | error |
//             pending | reversed. days: 0 for all time.
//   reverse — { attempt_id } admins only: void or refund a charge no order
//             uses (e.g. after an automatic reversal failed).
//   resolve — { attempt_id, note, resolved? } admins only: dismiss a charge
//             that cannot be reversed (a $0 authorization holds nothing; one
//             already refunded in the processor is gone before we ask), with
//             a note saying why. It leaves Needs attention, the dashboard
//             reminder and the sweep, and its status is untouched — this
//             records a judgement, not a reversal. resolved: false reopens it.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getStaffAccess } from '../_shared/staffAccess.ts';
import { getActorProfile, recordAuditEvent } from '../_shared/audit.ts';
import { isReversible, reversePayment } from '../_shared/paymentReversal.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const ATTEMPT_SELECT = `id, created_at, organization_id, payment_type, environment, purpose, amount_cents, status,
  transaction_id, auth_code, response_code, reason_code, message, avs_result, cvv_result, card_brand, card_last4,
  customer_email, order_id, reversal_reason, reversal_transaction_id, reversed_at, reversal_error,
  resolved_at, resolved_by_name, resolution_note,
  organizations(name), orders(order_number, status, customers(name))`;

const STALE_MS = 45 * 60 * 1000;
const TYPE_LABELS: Record<string, string> = { authnet: 'Authorize.net', stripe: 'Stripe' };
const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

// Money that may be held with no order to show for it. An attempt an admin
// resolved by hand has been judged settled and is no longer anyone's to act
// on, so it drops out whatever its status and error say.
//
// A $0 authorization is deliberately not exempt, though it can hold no money
// and so can never be reversed. It is still meant to be followed by a
// booking, and when that doesn't happen someone should hear about it. The
// flag means "a person should look", not "money is stranded", so an admin
// decides each one and resolves it with a note.
export function needsAttention(attempt: any) {
  if (attempt.order_id || attempt.resolved_at || ['voided', 'refunded'].includes(attempt.status)) return false;
  if (attempt.reversal_error) return true;
  return ['approved', 'held'].includes(attempt.status) && Date.now() - Date.parse(attempt.created_at) > STALE_MS;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();
  if (req.method !== 'POST') return jsonError('Method not allowed', 405);

  const staff = await getStaffAccess(req, supabase);
  if (!staff || staff.role === 'service') return jsonError('Coach or admin access required', 403);

  const body = await req.json();

  if (body.action === 'list') {
    const status = String(body.status ?? 'all');
    const days = Number(body.days ?? 30);

    let query = supabase.from('payment_attempts').select(ATTEMPT_SELECT).order('created_at', { ascending: false }).limit(500);
    if (staff.organizationId) query = query.eq('organization_id', staff.organizationId);
    else if (body.organization_id) query = query.eq('organization_id', body.organization_id);
    if (days > 0 && status !== 'attention' && status !== 'resolved') {
      query = query.gte('created_at', new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString());
    }
    if (['approved', 'declined', 'held', 'error'].includes(status)) query = query.eq('status', status);
    if (status === 'pending') query = query.in('status', ['pending', 'processing']);
    if (status === 'reversed') query = query.in('status', ['voided', 'refunded']);
    if (status === 'attention') query = query.is('order_id', null);
    if (status === 'resolved') query = query.not('resolved_at', 'is', null);

    const { data, error } = await query;
    if (error) return jsonError(error.message, 500);
    let attempts = (data ?? []).map((a: any) => ({ ...a, needs_attention: needsAttention(a) }));
    if (status === 'attention') attempts = attempts.filter((a) => a.needs_attention);

    const { data: organizations } = staff.organizationId
      ? { data: [] }
      : await supabase.from('organizations').select('id, name').order('name');
    return jsonSuccess({ attempts, role: staff.role, organizations: organizations ?? [] });
  }

  if (body.action === 'reverse') {
    if (staff.role !== 'admin') return jsonError('Admin access required', 403);
    const { data: attempt } = await supabase
      .from('payment_attempts')
      .select('id, order_id, status, transaction_id, payment_type, orders(order_number)')
      .eq('id', body.attempt_id)
      .maybeSingle();
    if (!attempt) return jsonError('Payment not found', 404);
    if (attempt.order_id) {
      return jsonError(`This payment belongs to order #${(attempt as any).orders?.order_number}, so it isn't reversed here.`, 409);
    }
    if (!isReversible(attempt)) return jsonError('There is nothing to reverse for this payment.', 409);

    const actor = await getActorProfile(supabase, staff.userId);
    const result = await reversePayment(supabase, attempt.id, 'staff_retry', {
      userId: staff.userId,
      role: staff.role,
      name: actor.name,
      email: actor.email,
    });
    return jsonSuccess(result);
  }

  if (body.action === 'resolve') {
    if (staff.role !== 'admin') return jsonError('Admin access required', 403);
    const resolved = body.resolved !== false;
    const note = String(body.note ?? '').trim();
    if (resolved && !note) return jsonError('Say why this payment needs no reversal.', 400);

    const { data: attempt } = await supabase
      .from('payment_attempts')
      .select('id, order_id, status, payment_type, environment, amount_cents, transaction_id, customer_email, resolved_at')
      .eq('id', body.attempt_id)
      .maybeSingle();
    if (!attempt) return jsonError('Payment not found', 404);
    if (attempt.order_id) {
      return jsonError('This payment belongs to an order, so there is nothing to resolve.', 409);
    }
    if (resolved === !!attempt.resolved_at) {
      return jsonError(resolved ? 'This payment is already resolved.' : 'This payment is not resolved.', 409);
    }

    const actor = await getActorProfile(supabase, staff.userId);
    const now = new Date().toISOString();
    const { error } = await supabase
      .from('payment_attempts')
      .update(
        resolved
          ? { resolved_at: now, resolved_by: staff.userId, resolved_by_name: actor.name, resolution_note: note, updated_at: now }
          : { resolved_at: null, resolved_by: null, resolved_by_name: null, resolution_note: null, updated_at: now },
      )
      .eq('id', attempt.id);
    if (error) return jsonError(error.message, 500);

    await recordAuditEvent(supabase, {
      event_type: 'payment',
      summary: `Payment ${resolved ? 'resolved without reversing' : 'reopened'}: ${money(attempt.amount_cents)} ${
        TYPE_LABELS[attempt.payment_type] ?? attempt.payment_type
      }`,
      actor_user_id: staff.userId,
      actor_role: staff.role as any,
      actor_name: actor.name,
      actor_email: actor.email,
      details: {
        action: resolved ? 'resolved' : 'reopened',
        payment_attempt_id: attempt.id,
        payment_type: attempt.payment_type,
        environment: attempt.environment,
        amount_cents: attempt.amount_cents,
        transaction_id: attempt.transaction_id,
        customer_email: attempt.customer_email,
        ...(resolved ? { note } : {}),
      },
    });

    return jsonSuccess({
      resolved,
      message: resolved
        ? 'Marked resolved. It will not be reversed or shown as needing attention again.'
        : 'Reopened. It will be swept and shown as needing attention again.',
    });
  }

  return jsonError('Unknown action', 400);
});
