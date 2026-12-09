// Reversing a card charge that no order uses (migration 0030).
//
// Called when an order couldn't be created after its payment was reserved
// (create-booking, register-event), by the scheduled sweep for charges no
// order used within 30 minutes (sweep-payments), and when an admin retries
// from the Payments page (manage-payments).
//
//   Authorize.net: void the transaction; if it has already settled, refund it.
//   Stripe: refund a succeeded PaymentIntent; cancel one that was never
//     confirmed, so it can't be charged later.
//
// The charge is reversed with the credentials of the type and environment it
// was made with, even if the organization has switched since. The outcome is
// recorded on the payment attempt, and in the audit log whenever money was
// involved; a failure keeps its error for the dashboards and is retried.

import { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { AUTHNET_ENDPOINTS, parseAuthnetJson, PaymentEnvironment, STRIPE_API_URL } from './paymentGateways.ts';
import { recordAuditEvent } from './audit.ts';

export type ReversalReason = 'booking_failed' | 'no_order_after_30_minutes' | 'staff_retry';
export type ReversalOutcome = 'voided' | 'refunded' | 'nothing_to_reverse' | 'failed';

export interface ReversalActor {
  userId: string | null;
  role: string | null;
  name: string | null;
  email: string | null;
}

type GatewayResult =
  | { outcome: 'voided' | 'refunded'; transactionId: string | null; moneyMoved: boolean }
  | { error: string };

const REASONS: Record<ReversalReason, string> = {
  booking_failed: "its order couldn't be created",
  no_order_after_30_minutes: 'no order used it within 30 minutes',
  staff_retry: 'retried from the Payments page',
};
const TYPE_LABELS: Record<string, string> = { authnet: 'Authorize.net', stripe: 'Stripe' };
const ENVIRONMENT_LABELS: Record<string, string> = { sandbox: 'Sandbox', production: 'Production' };
const TIMEOUT_MS = 30000;
const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

async function authnetRequest(environment: PaymentEnvironment, credentials: any, transactionRequest: Record<string, unknown>) {
  const response = await fetch(AUTHNET_ENDPOINTS[environment], {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      createTransactionRequest: {
        merchantAuthentication: { name: credentials.api_login_id, transactionKey: credentials.transaction_key },
        transactionRequest,
      },
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const result = parseAuthnetJson(await response.text());
  const tr = result?.transactionResponse;
  return {
    ok: tr?.responseCode === '1',
    transactionId: tr?.transId && tr.transId !== '0' ? String(tr.transId) : null,
    message: tr?.errors?.[0]?.errorText ?? tr?.messages?.[0]?.description ?? result?.messages?.message?.[0]?.text ?? 'No response',
  };
}

async function reverseAuthnet(attempt: any, credentials: any): Promise<GatewayResult> {
  // Approved in Authorize.net's Test Mode (see authnet-charge): no real
  // transaction to void.
  if (String(attempt.transaction_id).startsWith('test-')) return { outcome: 'voided', transactionId: null, moneyMoved: false };
  const environment: PaymentEnvironment = attempt.environment === 'production' ? 'production' : 'sandbox';
  const voided = await authnetRequest(environment, credentials, {
    transactionType: 'voidTransaction',
    refTransId: attempt.transaction_id,
  });
  if (voided.ok) return { outcome: 'voided', transactionId: voided.transactionId, moneyMoved: true };
  // A transaction held for review never settles, so there's nothing to refund.
  if (attempt.status === 'held') return { error: `The void was refused: ${voided.message}` };

  // Settled transactions can't be voided; refund them instead. Element order
  // matters to Authorize.net: amount → payment → refTransId.
  const refunded = await authnetRequest(environment, credentials, {
    transactionType: 'refundTransaction',
    amount: (attempt.amount_cents / 100).toFixed(2),
    payment: { creditCard: { cardNumber: attempt.card_last4 ?? 'XXXX', expirationDate: 'XXXX' } },
    refTransId: attempt.transaction_id,
  });
  if (refunded.ok) return { outcome: 'refunded', transactionId: refunded.transactionId, moneyMoved: true };
  return { error: `The void was refused (${voided.message}) and so was the refund (${refunded.message})` };
}

async function reverseStripe(attempt: any, credentials: any): Promise<GatewayResult> {
  const headers = { Authorization: `Bearer ${credentials.secret_key}` };
  const id = encodeURIComponent(attempt.transaction_id);
  const current = await fetch(`${STRIPE_API_URL}/v1/payment_intents/${id}`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const intent: any = await current.json().catch(() => ({}));
  if (!current.ok) return { error: intent?.error?.message ?? `Stripe returned HTTP ${current.status}` };

  if (intent.status === 'succeeded') {
    const response = await fetch(`${STRIPE_API_URL}/v1/refunds`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ payment_intent: attempt.transaction_id, 'metadata[payment_attempt_id]': attempt.id }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const refund: any = await response.json().catch(() => ({}));
    return response.ok
      ? { outcome: 'refunded', transactionId: refund.id ?? null, moneyMoved: true }
      : { error: `The refund was refused: ${refund?.error?.message ?? `HTTP ${response.status}`}` };
  }
  if (intent.status === 'canceled') return { outcome: 'voided', transactionId: null, moneyMoved: false };
  if (intent.status === 'processing') return { error: 'The payment is still processing at Stripe; it will be tried again.' };

  const response = await fetch(`${STRIPE_API_URL}/v1/payment_intents/${id}/cancel`, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const canceled: any = await response.json().catch(() => ({}));
  return response.ok
    ? { outcome: 'voided', transactionId: null, moneyMoved: false }
    : { error: `The cancellation was refused: ${canceled?.error?.message ?? `HTTP ${response.status}`}` };
}

// Whether an attempt may still hold money (or could still be charged) with no
// order to show for it. An attempt an admin has resolved by hand is settled,
// however it looks here, so nothing tries to reverse it again.
export function isReversible(attempt: any) {
  if (attempt.order_id || !attempt.transaction_id || attempt.resolved_at) return false;
  if (attempt.status === 'approved' || attempt.status === 'held') return true;
  // Stripe: never confirmed, or confirmed for an amount we refused.
  return attempt.payment_type === 'stripe' && (attempt.status === 'pending' || attempt.status === 'error');
}

export async function reversePayment(
  supabase: SupabaseClient,
  attemptId: string,
  reason: ReversalReason,
  actor?: ReversalActor,
): Promise<{ outcome: ReversalOutcome; message: string }> {
  const { data: attempt } = await supabase.from('payment_attempts').select('*').eq('id', attemptId).maybeSingle();
  if (!attempt) return { outcome: 'failed', message: 'Payment attempt not found' };
  if (!isReversible(attempt)) return { outcome: 'nothing_to_reverse', message: 'There is nothing to reverse for this payment.' };

  const typeLabel = `${TYPE_LABELS[attempt.payment_type] ?? attempt.payment_type}${
    attempt.environment ? ` ${ENVIRONMENT_LABELS[attempt.environment]}` : ''
  }`;
  const now = new Date().toISOString();

  let result: GatewayResult;
  try {
    const { data: credentials, error } = await supabase.rpc('payment_credentials_for', {
      p_organization_id: attempt.organization_id,
      p_payment_type: attempt.payment_type,
      p_environment: attempt.environment,
    });
    const usable =
      attempt.payment_type === 'authnet'
        ? credentials?.api_login_id && credentials?.transaction_key
        : credentials?.secret_key;
    if (error || !usable) {
      result = { error: `The ${typeLabel} credentials aren't saved anymore, so it couldn't be reversed automatically.` };
    } else {
      result = attempt.payment_type === 'authnet' ? await reverseAuthnet(attempt, credentials) : await reverseStripe(attempt, credentials);
    }
  } catch (e) {
    result = { error: `Couldn't reach ${TYPE_LABELS[attempt.payment_type] ?? 'the payment processor'}: ${String(e)}` };
  }

  const audit = (summary: string, details: Record<string, unknown>) =>
    recordAuditEvent(supabase, {
      event_type: 'payment',
      summary,
      actor_user_id: actor?.userId ?? null,
      actor_role: (actor?.role as any) ?? null,
      actor_name: actor?.name ?? null,
      actor_email: actor?.email ?? null,
      details: {
        reason,
        payment_attempt_id: attempt.id,
        payment_type: attempt.payment_type,
        environment: attempt.environment,
        amount_cents: attempt.amount_cents,
        transaction_id: attempt.transaction_id,
        customer_email: attempt.customer_email,
        ...details,
      },
    });

  if ('error' in result) {
    await supabase
      .from('payment_attempts')
      .update({ reversal_error: result.error, reversal_attempted_at: now, reversal_reason: reason, updated_at: now })
      .eq('id', attempt.id);
    // Recorded once, not on every hourly retry.
    if (!attempt.reversal_error || reason === 'staff_retry') {
      await audit(`Payment could not be reversed: ${money(attempt.amount_cents)} ${typeLabel}`, {
        action: 'reversal_failed',
        error: result.error,
      });
    }
    return { outcome: 'failed', message: result.error };
  }

  await supabase
    .from('payment_attempts')
    .update({
      status: result.outcome,
      reversed_at: now,
      reversal_attempted_at: now,
      reversal_reason: reason,
      reversal_transaction_id: result.transactionId,
      reversal_error: null,
      updated_at: now,
    })
    .eq('id', attempt.id);
  if (result.moneyMoved) {
    await audit(`Payment ${result.outcome}: ${money(attempt.amount_cents)} ${typeLabel} — ${REASONS[reason]}`, {
      action: result.outcome,
      reversal_transaction_id: result.transactionId,
    });
  }
  return {
    outcome: result.outcome,
    message: result.outcome === 'refunded' ? 'The payment was refunded.' : 'The payment was voided.',
  };
}
