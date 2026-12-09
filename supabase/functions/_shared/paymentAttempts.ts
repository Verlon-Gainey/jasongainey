// Payment attempts (migration 0029): the server's record of every card
// payment attempt, and the check that a card-paid order is backed by a real,
// unused, approved payment.
//
// Charge functions call startAttempt before contacting the gateway (so a
// charge never happens without a record) and finishAttempt with the outcome.
// create-booking and register-event call reservePayment before creating an
// order and attachOrder once it exists; if the order couldn't be created, the
// payment is reversed (paymentReversal.ts).

import { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { PaymentEnvironment, STRIPE_API_URL } from './paymentGateways.ts';

export type PaymentType = 'authnet' | 'stripe';

export interface AttemptStart {
  organization_id: string | null;
  payment_type: PaymentType;
  environment: PaymentEnvironment | null;
  purpose: 'lesson' | 'event' | 'package';
  provider_id?: string | null;
  service_id?: string | null;
  event_id?: string | null;
  package_id?: string | null;
  amount_cents: number;
  customer_email?: string | null;
  // What a checkout's card fees were priced for (cardFees.ts).
  card_funding?: 'credit' | 'debit' | 'prepaid' | 'unknown' | null;
  status?: 'processing' | 'error';
  message?: string | null;
}

const UNVERIFIED = {
  error: "This payment couldn't be verified, so the booking wasn't made. If your card was charged, contact us.",
  status: 402,
};
const ALREADY_USED = { error: 'This payment has already been used for another order.', status: 409 };

const now = () => new Date().toISOString();

// The organization a checkout's order, a lesson (through its coach) or an
// event belongs to.
export async function organizationFor(
  supabase: SupabaseClient,
  request: { order_id?: string | null; provider_id?: string | null; organization_id?: string | null; event_id?: string | null },
): Promise<string | null> {
  if (request.organization_id) return request.organization_id;
  if (request.order_id) {
    // The database's own answer: a package's, a booking's, an unscheduled
    // service line's provider's, an event's (order_organization).
    const { data } = await supabase.rpc('order_organization', { p_order_id: request.order_id });
    return (data as string | null) ?? null;
  }
  if (request.provider_id) {
    const { data } = await supabase.from('providers').select('organization_id').eq('id', request.provider_id).maybeSingle();
    return data?.organization_id ?? null;
  }
  if (request.event_id) {
    const { data } = await supabase.from('events').select('organization_id').eq('id', request.event_id).maybeSingle();
    return data?.organization_id ?? null;
  }
  return null;
}

// Inserts an attempt; returns its id, or null if it couldn't be recorded.
export async function startAttempt(supabase: SupabaseClient, row: AttemptStart): Promise<string | null> {
  const { data, error } = await supabase
    .from('payment_attempts')
    .insert({
      ...row,
      amount_cents: Math.max(0, Math.round(Number(row.amount_cents) || 0)),
      status: row.status ?? 'processing',
    })
    .select('id')
    .single();
  if (error) {
    console.error('payment_attempts insert failed:', error.message);
    return null;
  }
  return data.id;
}

export async function finishAttempt(supabase: SupabaseClient, id: string | null, fields: Record<string, unknown>) {
  if (!id) return;
  const { error } = await supabase.from('payment_attempts').update({ ...fields, updated_at: now() }).eq('id', id);
  if (error) console.error('payment_attempts update failed:', error.message);
}

// Asks Stripe whether a PaymentIntent (confirmed in the buyer's browser)
// succeeded for the expected amount, and records what Stripe says.
async function confirmStripeIntent(supabase: SupabaseClient, attempt: any): Promise<{ ok: true } | { error: string; status: number }> {
  const { data: creds } = await supabase.rpc('get_stripe_credentials', {
    p_provider_id: null,
    p_organization_id: attempt.organization_id,
  });
  const secretKey = creds?.[0]?.secret_key;
  if (!secretKey) return UNVERIFIED;

  let response: Response;
  let intent: any;
  try {
    response = await fetch(
      `${STRIPE_API_URL}/v1/payment_intents/${encodeURIComponent(attempt.transaction_id)}?expand[]=latest_charge`,
      { headers: { Authorization: `Bearer ${secretKey}` }, signal: AbortSignal.timeout(15000) },
    );
    intent = await response.json().catch(() => ({}));
  } catch {
    return { error: "We couldn't confirm the payment with Stripe. Please try again in a moment.", status: 502 };
  }
  if (!response.ok) {
    await finishAttempt(supabase, attempt.id, { message: intent?.error?.message ?? `Stripe returned HTTP ${response.status}` });
    return UNVERIFIED;
  }

  const charge = intent.latest_charge && typeof intent.latest_charge === 'object' ? intent.latest_charge : null;
  const card = charge?.payment_method_details?.card;
  const lastError = intent.last_payment_error;
  const recorded = {
    response_code: intent.status ?? null,
    reason_code: lastError?.decline_code ?? lastError?.code ?? null,
    card_brand: card?.brand ?? null,
    card_last4: card?.last4 ?? null,
    avs_result: card?.checks ? `address ${card.checks.address_line1_check ?? '—'}, postal ${card.checks.address_postal_code_check ?? '—'}` : null,
    cvv_result: card?.checks?.cvc_check ?? null,
    gateway_response: {
      id: intent.id,
      status: intent.status,
      amount: intent.amount,
      currency: intent.currency,
      latest_charge: charge
        ? { id: charge.id, status: charge.status, outcome: charge.outcome ?? null }
        : (intent.latest_charge ?? null),
      last_payment_error: lastError ? { code: lastError.code, decline_code: lastError.decline_code, message: lastError.message } : null,
    },
  };

  if (intent.status === 'succeeded') {
    if (intent.amount !== attempt.amount_cents || intent.currency !== 'usd') {
      await finishAttempt(supabase, attempt.id, {
        ...recorded,
        status: 'error',
        message: `Stripe charged ${intent.amount} ${intent.currency}, expected ${attempt.amount_cents} usd`,
      });
      return UNVERIFIED;
    }
    await finishAttempt(supabase, attempt.id, { ...recorded, status: 'approved', message: 'Payment succeeded' });
    return { ok: true };
  }

  await finishAttempt(supabase, attempt.id, {
    ...recorded,
    status: lastError ? 'declined' : intent.status === 'canceled' ? 'error' : 'pending',
    message: lastError?.message ?? `The payment is ${String(intent.status).replaceAll('_', ' ')}`,
  });
  return { error: "The card payment hasn't gone through, so the booking wasn't made.", status: 402 };
}

// Checks a card payment the browser says it made and reserves it for one
// order: it must be recorded, approved (Stripe: confirmed with Stripe now),
// for this organization and amount, and not used by any other order.
export async function reservePayment(
  supabase: SupabaseClient,
  request: { paymentType: string; transactionId?: string | null; organizationId: string | null; amountCents: number },
): Promise<{ attemptId: string } | { error: string; status: number }> {
  if (request.paymentType !== 'authnet' && request.paymentType !== 'stripe') {
    return { error: 'Unknown payment method', status: 400 };
  }
  if (!request.transactionId) return { error: 'payment_transaction_id is required', status: 400 };

  const { data: attempt } = await supabase
    .from('payment_attempts')
    .select('*')
    .eq('payment_type', request.paymentType)
    .eq('transaction_id', request.transactionId)
    .maybeSingle();
  if (!attempt || !request.organizationId || attempt.organization_id !== request.organizationId || attempt.amount_cents !== request.amountCents) {
    return UNVERIFIED;
  }
  if (!attempt.order_id && (attempt.status === 'voided' || attempt.status === 'refunded')) {
    return { error: `This payment was ${attempt.status}, so it can't be used for a booking. Please pay again.`, status: 402 };
  }
  if (attempt.order_id || attempt.claimed_at) return ALREADY_USED;

  if (attempt.status !== 'approved') {
    if (request.paymentType !== 'stripe') return UNVERIFIED;
    const confirmed = await confirmStripeIntent(supabase, attempt);
    if ('error' in confirmed) return confirmed;
  }

  const { data: reserved } = await supabase
    .from('payment_attempts')
    .update({ claimed_at: now(), updated_at: now() })
    .eq('id', attempt.id)
    .eq('status', 'approved')
    .is('claimed_at', null)
    .is('order_id', null)
    .select('id');
  if (!reserved?.length) return ALREADY_USED;
  return { attemptId: attempt.id };
}

export async function attachOrder(supabase: SupabaseClient, attemptId: string | null, orderId: string) {
  if (!attemptId) return;
  const { error } = await supabase.from('payment_attempts').update({ order_id: orderId, updated_at: now() }).eq('id', attemptId);
  if (error) console.error('payment_attempts order link failed:', error.message);
}
