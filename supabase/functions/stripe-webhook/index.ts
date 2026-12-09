// stripe-webhook
//
// Stripe's own record of each payment's outcome, sent to
//   /functions/v1/stripe-webhook?organization=<id>&environment=<sandbox|production>
// (the URL the Payment Methods page shows). Each event is verified with that
// organization's webhook signing secret for the environment (Stripe-Signature
// header, 5-minute tolerance) before it's used.
//
// Updates the matching payment attempt (migration 0029):
//   payment_intent.succeeded       → approved
//   payment_intent.payment_failed  → declined, with Stripe's reason
//   payment_intent.canceled        → voided, when no order used it
//   charge.refunded                → refunded (recorded in the audit log when
//                                    it was an order's payment)
// This catches outcomes the booking flow never saw, e.g. a card confirmed
// after the buyer left. Charges with no order are then reversed by the sweep.
// Events for payments this site didn't create are acknowledged and ignored.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { recordAuditEvent } from '../_shared/audit.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const TOLERANCE_SECONDS = 300;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function timingSafeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

async function validSignature(header: string | null, payload: string, secret: string) {
  if (!header) return false;
  const pairs = header.split(',').map((part) => part.trim().split('='));
  const timestamp = pairs.find(([key]) => key === 't')?.[1];
  const signatures = pairs.filter(([key]) => key === 'v1').map(([, value]) => value);
  if (!timestamp || signatures.length === 0) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) return false;

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${payload}`)));
  const expected = [...mac].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return signatures.some((signature) => timingSafeEqual(signature, expected));
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();
  if (req.method !== 'POST') return jsonError('Method not allowed', 405);

  const url = new URL(req.url);
  const organizationId = url.searchParams.get('organization') ?? '';
  const environment = url.searchParams.get('environment') ?? '';
  if (!UUID.test(organizationId) || !['sandbox', 'production'].includes(environment)) {
    return jsonError('organization and environment are required', 400);
  }

  const payload = await req.text();
  const { data: values } = await supabase.rpc('payment_credentials_for', {
    p_organization_id: organizationId,
    p_payment_type: 'stripe',
    p_environment: environment,
  });
  const secret = values?.webhook_secret;
  if (!secret) return jsonError('No webhook signing secret is saved for this organization and environment', 400);
  if (!(await validSignature(req.headers.get('stripe-signature'), payload, secret))) {
    return jsonError('Invalid signature', 400);
  }

  let event: any;
  try {
    event = JSON.parse(payload);
  } catch {
    return jsonError('Invalid payload', 400);
  }
  const object = event?.data?.object ?? {};
  const intentId = event.type?.startsWith('charge.') ? object.payment_intent : object.id;
  if (!intentId) return jsonSuccess({ received: true, matched: false });

  const { data: attempt } = await supabase
    .from('payment_attempts')
    .select('*, orders(order_number)')
    .eq('payment_type', 'stripe')
    .eq('transaction_id', intentId)
    .eq('organization_id', organizationId)
    .maybeSingle();
  if (!attempt) return jsonSuccess({ received: true, matched: false });

  const now = new Date().toISOString();
  const gatewayResponse = {
    ...(attempt.gateway_response ?? {}),
    webhook: { id: event.id, type: event.type, created: event.created },
  };
  const update = (fields: Record<string, unknown>) =>
    supabase.from('payment_attempts').update({ ...fields, gateway_response: gatewayResponse, updated_at: now }).eq('id', attempt.id);

  switch (event.type) {
    case 'payment_intent.succeeded':
      if (['processing', 'pending', 'declined', 'error'].includes(attempt.status) && object.amount === attempt.amount_cents) {
        await update({ status: 'approved', response_code: 'succeeded', message: 'Payment succeeded (Stripe webhook)' });
      }
      break;
    case 'payment_intent.payment_failed':
      if (['processing', 'pending'].includes(attempt.status)) {
        const lastError = object.last_payment_error;
        await update({
          status: 'declined',
          response_code: object.status ?? null,
          reason_code: lastError?.decline_code ?? lastError?.code ?? null,
          message: lastError?.message ?? 'The payment failed (Stripe webhook)',
        });
      }
      break;
    case 'payment_intent.canceled':
      if (!attempt.order_id && !['approved', 'refunded', 'voided'].includes(attempt.status)) {
        await update({ status: 'voided', response_code: 'canceled', message: 'Payment canceled (Stripe webhook)' });
      }
      break;
    case 'charge.refunded': {
      const full = object.refunded === true || object.amount_refunded >= object.amount;
      if (full && attempt.status !== 'refunded') {
        await update({ status: 'refunded', reversed_at: attempt.reversed_at ?? now });
        if (attempt.order_id) {
          await recordAuditEvent(supabase, {
            event_type: 'payment',
            summary: `Payment refunded in Stripe for order #${attempt.orders?.order_number ?? '?'}: $${(attempt.amount_cents / 100).toFixed(2)}`,
            actor_user_id: null,
            actor_role: null,
            actor_name: null,
            actor_email: null,
            order_id: attempt.order_id,
            details: {
              action: 'refunded',
              reason: 'stripe_dashboard',
              payment_attempt_id: attempt.id,
              payment_type: 'stripe',
              environment: attempt.environment,
              amount_cents: attempt.amount_cents,
              transaction_id: attempt.transaction_id,
              customer_email: attempt.customer_email,
            },
          });
        }
      } else if (!full) {
        await update({ message: `Partially refunded in Stripe: $${(object.amount_refunded / 100).toFixed(2)}` });
      }
      break;
    }
    default:
      await update({});
  }

  return jsonSuccess({ received: true, matched: true });
});
