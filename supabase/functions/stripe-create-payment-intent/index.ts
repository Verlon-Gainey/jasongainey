// stripe-create-payment-intent
//
// Stripe's integration shape is fundamentally different from
// Authorize.net's — there's no single "tokenize then charge" call.
// Instead: this function creates a PaymentIntent server-side (using the
// organization's secret key for the environment in use) and returns a
// client_secret. The frontend then uses Stripe.js directly against Stripe's
// own servers to collect the card and confirm payment — this function is
// never involved in that second step, and never sees card data either way.
//
// A checkout (order_id) sends the card as a PaymentMethod the browser has
// already made (payment_method_id), so its funding — credit, debit or
// prepaid — is known before the amount is: fees that only apply to cards go
// on the order then (migration fee_rules), and the PaymentIntent is for the
// new total, with that PaymentMethod. The reply says what's being charged.
//
// Every attempt is recorded in payment_attempts (migration 0029): pending
// once the PaymentIntent exists. create-booking and register-event confirm
// with Stripe that it succeeded before creating an order.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { expectedAmountCents } from '../_shared/pricing.ts';
import { STRIPE_API_URL } from '../_shared/paymentGateways.ts';
import { finishAttempt, organizationFor, startAttempt } from '../_shared/paymentAttempts.ts';
import { CardFunding, cardFunding, priceCardCheckout } from '../_shared/cardFees.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

interface CreateIntentRequest {
  order_id?: string; // a checkout held for payment: priced and scoped by its order
  provider_id?: string; // bookings: resolves org through this coach
  organization_id?: string; // events: resolves org directly
  service_id?: string; // bookings: the lesson, priced for the coach's organization
  event_id?: string; // events: priced from the event
  seat_request_id?: string; // an approved extra-rider seat: priced from the request
  amount_cents: number; // must match the server's price (a checkout's: before card fees)
  customer_email?: string;
  payment_method_id?: string; // a checkout's card, made by Stripe.js

}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const body: CreateIntentRequest = await req.json();

  if (!body.provider_id && !body.organization_id && !body.order_id) {
    return jsonError('order_id, provider_id or organization_id is required', 400);
  }

  const organizationId = await organizationFor(supabase, body);
  // A checkout's order says what it is: a package purchase or lessons.
  const orderPurpose = body.order_id
    ? ((await supabase.from('package_purchases').select('package_id').eq('order_id', body.order_id).maybeSingle()).data
        ?.package_id ?? null)
    : null;
  const attempt = {
    organization_id: organizationId,
    payment_type: 'stripe' as const,
    // A seat is a place on a lesson, so it is recorded as one.
    purpose: body.event_id ? ('event' as const) : orderPurpose ? ('package' as const) : ('lesson' as const),
    provider_id: body.provider_id ?? null,
    service_id: body.service_id ?? null,
    event_id: body.event_id ?? null,
    package_id: orderPurpose,
    amount_cents: body.amount_cents,
    customer_email: body.customer_email ?? null,
  };
  const refuse = async (message: string, status: number) => {
    await startAttempt(supabase, { ...attempt, environment: null, status: 'error', message });
    return jsonError(message, status);
  };

  // Charge the server's price, not the browser's. A mismatch means the page
  // showed a price that has since changed.
  let expected = await expectedAmountCents(supabase, body);
  if ('error' in expected) return refuse(expected.error, expected.status);
  // (A checkout's is compared below, once its card fees are known.)
  if (!body.order_id && body.amount_cents !== expected.cents) {
    return refuse('The price has changed. Refresh the page and try again.', 409);
  }

  const [{ data: credRows, error: credError }, { data: method }] = await Promise.all([
    supabase.rpc('get_stripe_credentials', {
      p_provider_id: body.provider_id ?? null,
      p_organization_id: body.organization_id ?? organizationId,
    }),
    supabase
      .from('organization_payment_methods')
      .select('environment')
      .eq('organization_id', organizationId)
      .eq('payment_type', 'stripe')
      .eq('enabled', true)
      .maybeSingle(),
  ]);
  const secretKey = credRows?.[0]?.secret_key;
  if (credError || !secretKey) {
    return refuse('Stripe is not configured for this organization', 500);
  }

  // A checkout's card fees, now that Stripe says what kind of card it is.
  let funding: CardFunding | null = null;
  if (body.order_id) {
    funding = cardFunding(null);
    if (body.payment_method_id) {
      try {
        const res = await fetch(`${STRIPE_API_URL}/v1/payment_methods/${encodeURIComponent(body.payment_method_id)}`, {
          headers: { Authorization: `Bearer ${secretKey}` },
          signal: AbortSignal.timeout(30000),
        });
        const paymentMethod = await res.json().catch(() => ({}));
        if (!res.ok) return refuse(paymentMethod.error?.message ?? "Stripe couldn't find that card.", 400);
        funding = cardFunding(paymentMethod.card?.funding);
      } catch (e) {
        return refuse(`Couldn't reach Stripe: ${String(e)}`, 502);
      }
    }
    const priced = await priceCardCheckout(supabase, body.order_id, funding, body.amount_cents);
    if ('error' in priced) return refuse(priced.error, priced.status);
    expected = { cents: priced.cents };
  }

  const attemptId = await startAttempt(supabase, {
    ...attempt,
    amount_cents: expected.cents,
    environment: method?.environment === 'production' ? 'production' : 'sandbox',
    card_funding: funding,
  });
  if (!attemptId) return jsonError("Card payments are unavailable right now. You haven't been charged.", 503);

  let response: Response;
  let result: any;
  try {
    response = await fetch(`${STRIPE_API_URL}/v1/payment_intents`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        amount: String(expected.cents),
        currency: 'usd',
        // Stripe no longer accepts payment_method_types: methods come from the
        // Dashboard's payment method settings. The card fields confirm with
        // confirmCardPayment and have no return page, so methods that redirect
        // the buyer away are ruled out.
        'automatic_payment_methods[enabled]': 'true',
        'automatic_payment_methods[allow_redirects]': 'never',
        ...(body.payment_method_id ? { payment_method: body.payment_method_id } : {}),
        'metadata[payment_attempt_id]': attemptId,
      }),
      signal: AbortSignal.timeout(30000),
    });
    result = await response.json().catch(() => ({}));
  } catch (e) {
    await finishAttempt(supabase, attemptId, { status: 'error', message: `Couldn't reach Stripe: ${String(e)}` });
    return jsonError("We couldn't reach the card processor. Please try again in a moment.", 502);
  }

  if (!response.ok) {
    const message = result.error?.message ?? 'Stripe error creating payment intent';
    await finishAttempt(supabase, attemptId, {
      status: 'error',
      message,
      reason_code: result.error?.code ?? null,
      response_code: String(response.status),
      gateway_response: { error: result.error ? { type: result.error.type, code: result.error.code, message } : null },
    });
    return jsonError(message, 502);
  }

  await finishAttempt(supabase, attemptId, {
    status: 'pending',
    transaction_id: result.id,
    response_code: result.status ?? null,
    message: 'Payment intent created; waiting for the card to be confirmed',
    gateway_response: { id: result.id, status: result.status, amount: result.amount, currency: result.currency },
  });

  return jsonSuccess({
    client_secret: result.client_secret,
    payment_intent_id: result.id,
    amount_cents: expected.cents,
  });
});
