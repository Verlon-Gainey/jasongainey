// sweep-payments
//
// Runs every 5 minutes, called by pg_cron through run_payment_sweep()
// (migration 0030) with the shared x-sweep-secret header, which must match
// this function's PAYMENT_SWEEP_SECRET.
//
// Reverses card charges no order used within 30 minutes — e.g. the buyer
// closed the tab between paying and the booking being created — and cancels
// Stripe PaymentIntents that were never confirmed. A reversal that failed is
// tried again after an hour; until it succeeds it shows on the dashboards.
// An attempt an admin resolved by hand is left alone.
//
// It also closes out checkouts left waiting for payment for 30 minutes
// (migration 0035): the order is marked failed and its held sessions are
// cancelled, so the slots are free again.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { reversePayment } from '../_shared/paymentReversal.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const MINUTE = 60 * 1000;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const expected = Deno.env.get('PAYMENT_SWEEP_SECRET');
  if (!expected) return jsonError('The payment sweep is not configured', 503);
  if (req.headers.get('x-sweep-secret') !== expected) return jsonError('Not allowed', 401);

  const olderThan = new Date(Date.now() - 30 * MINUTE).toISOString();
  const retryAfter = new Date(Date.now() - 60 * MINUTE).toISOString();
  const { data: candidates, error } = await supabase
    .from('payment_attempts')
    .select('id')
    .is('order_id', null)
    .is('resolved_at', null)
    .not('transaction_id', 'is', null)
    .lt('created_at', olderThan)
    .or('status.in.(approved,held),and(payment_type.eq.stripe,status.in.(pending,error))')
    .or(`reversal_attempted_at.is.null,reversal_attempted_at.lt.${retryAfter}`)
    .order('created_at')
    .limit(50);
  if (error) return jsonError(error.message, 500);

  // Checkouts nobody finished: their sessions are holding slots.
  const { data: staleCheckouts } = await supabase
    .from('orders')
    .select('id')
    .eq('status', 'pending')
    .neq('payment_provider', 'check')
    .lt('created_at', olderThan)
    .limit(50);
  let released = 0;
  for (const { id } of staleCheckouts ?? []) {
    const { data } = await supabase.rpc('fail_checkout', { p_order_id: id });
    if (data === true) released++;
  }

  const outcomes: Record<string, number> = {};
  for (const { id } of candidates ?? []) {
    const { outcome } = await reversePayment(supabase, id, 'no_order_after_30_minutes');
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
  }
  return jsonSuccess({ checked: candidates?.length ?? 0, outcomes, checkouts_released: released });
});
