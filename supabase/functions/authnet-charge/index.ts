// authnet-charge
//
// Replaces: WooCommerce's Authorize.net gateway plugin.
//
// Credentials are resolved PER ORGANIZATION (Payment Methods page): the
// caller says which coach (lesson) or organization (event) the charge is
// for, and this function reads that organization's Authorize.net
// credentials for the environment in use — the transaction key decrypted
// from Vault by a function only the service role can call.
//
// Integration mode: Accept.js. The browser tokenizes the card into opaque
// data, and this function only ever sees that token — never card numbers.
//
// A checkout's (order_id) card fees go on its order first (migration
// fee_rules), and the charge is for the new total. Authorize.net doesn't say
// whether a card is credit, debit or prepaid, so the page sends the card's BIN
// (its first 6–8 digits; never more) alongside the token, and a BIN lookup
// service says (_shared/binLookup.ts, migration card_bin_lookup). A fee that
// skips debit and prepaid cards is added only when it says credit.
//
// The BIN comes from the browser, which could send another card's. That can
// only cost the organization its fee (a debit BIN for a credit card): nobody
// would send a credit BIN to be charged more.
//
// Every attempt is recorded in payment_attempts (migration 0029) before the
// gateway is contacted and updated with the outcome and the gateway's codes,
// so create-booking and register-event can check the transaction ID they're
// given is a real, approved charge.
//
// Docs: https://developer.authorize.net/api/reference/index.html#payment-transactions

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { expectedAmountCents } from '../_shared/pricing.ts';
import { AUTHNET_ENDPOINTS, parseAuthnetJson } from '../_shared/paymentGateways.ts';
import { finishAttempt, organizationFor, startAttempt } from '../_shared/paymentAttempts.ts';
import { CardFunding, priceCardCheckout } from '../_shared/cardFees.ts';
import { lookupCardFunding } from '../_shared/binLookup.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

interface ChargeRequest {
  order_id?: string; // a checkout held for payment: priced and scoped by its order
  provider_id?: string; // bookings: resolves org through this coach
  organization_id?: string; // events: resolves org directly
  service_id?: string; // bookings: the lesson, priced for the coach's organization
  event_id?: string; // events: priced from the event
  seat_request_id?: string; // an approved extra-rider seat: priced from the request
  amount_cents: number; // must match the server's price
  opaque_data: { dataDescriptor: string; dataValue: string };
  card_bin?: string; // a checkout's: the card's first 6–8 digits, for its card fees
  order_description: string;
  // Optional — lesson checkout sends these so address verification (AVS)
  // can run; event registration doesn't collect them.
  customer_email?: string;
  bill_to?: {
    first_name: string;
    last_name: string;
    company?: string;
    address: string;
    city: string;
    state: string;
    zip: string;
    country: string;
  };
}

// Authorize.net rejects values longer than its schema's max lengths.
function clip(value: string | undefined, max: number) {
  return value ? value.slice(0, max) : undefined;
}

const STATUS_BY_RESPONSE_CODE: Record<string, string> = { '1': 'approved', '2': 'declined', '4': 'held' };

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const body: ChargeRequest = await req.json();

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
    payment_type: 'authnet' as const,
    // A seat is a place on a lesson, so it is recorded as one.
    purpose: body.event_id ? ('event' as const) : orderPurpose ? ('package' as const) : ('lesson' as const),
    provider_id: body.provider_id ?? null,
    service_id: body.service_id ?? null,
    event_id: body.event_id ?? null,
    package_id: orderPurpose,
    amount_cents: body.amount_cents,
    customer_email: body.customer_email ?? null,
  };
  const refuse = async (message: string, status: number, environment: 'sandbox' | 'production' | null = null) => {
    await startAttempt(supabase, { ...attempt, environment, status: 'error', message });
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

  const { data: credRows, error: credError } = await supabase.rpc('get_authnet_credentials', {
    p_provider_id: body.provider_id ?? null,
    p_organization_id: body.organization_id ?? organizationId,
  });
  const creds = credRows?.[0];
  if (credError || !creds || !creds.api_login_id || !creds.transaction_key) {
    // The organization hasn't turned on Authorize.net with its credentials
    // on the Payment Methods page.
    return refuse('Payment configuration is not set up for this organization', 500);
  }
  const environment = creds.environment === 'production' ? 'production' : 'sandbox';

  let funding: CardFunding | null = null;
  if (body.order_id) {
    funding = await lookupCardFunding(supabase, body.card_bin);
    const priced = await priceCardCheckout(supabase, body.order_id, funding, body.amount_cents);
    if ('error' in priced) return refuse(priced.error, priced.status, environment);
    expected = { cents: priced.cents };
  }

  const attemptId = await startAttempt(supabase, {
    ...attempt,
    amount_cents: expected.cents,
    environment,
    card_funding: funding,
  });
  if (!attemptId) return jsonError("Card payments are unavailable right now. You haven't been charged.", 503);

  const payload = {
    createTransactionRequest: {
      merchantAuthentication: {
        name: creds.api_login_id,
        transactionKey: creds.transaction_key,
      },
      // Authorize.net's JSON API validates element ORDER against its XML
      // schema — keep order → customer → billTo in this sequence.
      transactionRequest: {
        transactionType: 'authCaptureTransaction',
        amount: (expected.cents / 100).toFixed(2),
        payment: { opaqueData: body.opaque_data },
        order: { description: clip(body.order_description, 255) },
        ...(body.customer_email ? { customer: { email: clip(body.customer_email, 255) } } : {}),
        ...(body.bill_to
          ? {
              billTo: {
                firstName: clip(body.bill_to.first_name, 50),
                lastName: clip(body.bill_to.last_name, 50),
                company: clip(body.bill_to.company, 50),
                address: clip(body.bill_to.address, 60),
                city: clip(body.bill_to.city, 40),
                state: clip(body.bill_to.state, 40),
                zip: clip(body.bill_to.zip, 20),
                country: clip(body.bill_to.country, 60),
              },
            }
          : {}),
      },
    },
  };

  let result: any;
  try {
    const response = await fetch(AUTHNET_ENDPOINTS[environment], {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30000),
    });
    const text = await response.text();
    try {
      result = parseAuthnetJson(text);
    } catch {
      await finishAttempt(supabase, attemptId, {
        status: 'error',
        message: `Unexpected response from Authorize.net (HTTP ${response.status})`,
        gateway_response: { http_status: response.status, body: text.slice(0, 1000) },
      });
      return jsonError('The card processor sent an unexpected response. Please try again.', 502);
    }
  } catch (e) {
    await finishAttempt(supabase, attemptId, { status: 'error', message: `Couldn't reach Authorize.net: ${String(e)}` });
    return jsonError("We couldn't reach the card processor. Please try again in a moment.", 502);
  }

  const tr = result?.transactionResponse;
  const responseCode: string | undefined = tr?.responseCode;
  const message: string =
    tr?.errors?.[0]?.errorText ?? tr?.messages?.[0]?.description ?? result?.messages?.message?.[0]?.text ?? 'Payment declined';
  // An account in Authorize.net's Test Mode approves charges without a real
  // transaction (transId "0", auth code 000000). Those get a unique reference
  // of our own, so the booking can still be matched to this attempt.
  const gatewayTransactionId = tr?.transId && tr.transId !== '0' ? String(tr.transId) : null;
  const testMode = responseCode === '1' && !gatewayTransactionId;
  const transactionId = gatewayTransactionId ?? (testMode ? `test-${attemptId}` : null);
  await finishAttempt(supabase, attemptId, {
    status: STATUS_BY_RESPONSE_CODE[responseCode ?? ''] ?? 'error',
    transaction_id: transactionId,
    auth_code: tr?.authCode || null,
    response_code: responseCode ?? result?.messages?.resultCode ?? null,
    reason_code: tr?.errors?.[0]?.errorCode ?? tr?.messages?.[0]?.code ?? result?.messages?.message?.[0]?.code ?? null,
    message: testMode ? `${message} (Authorize.net Test Mode: no real transaction)` : message,
    avs_result: tr?.avsResultCode || null,
    cvv_result: tr?.cvvResultCode || null,
    card_brand: tr?.accountType || null,
    card_last4: typeof tr?.accountNumber === 'string' ? tr.accountNumber.slice(-4) : null,
    // The reply holds no credentials (those are only in the request) and
    // only a masked card number.
    gateway_response: { transactionResponse: tr ?? null, messages: result?.messages ?? null },
  });

  if (responseCode !== '1') return jsonError(message, 402);

  return jsonSuccess({
    transaction_id: transactionId,
    auth_code: tr.authCode,
    amount_cents: expected.cents,
  });
});
