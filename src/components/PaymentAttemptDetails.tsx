// One card payment attempt (payment_attempts, migrations 0029–0030 and
// 20260919210542_payment_attempt_resolution): status, amount, processor and
// environment, the card, the processor's codes and message, any reversal, and
// any dismissal by an admin of a charge that cannot be reversed. Used on the
// Payments page and each order in the Orders screen.

export interface PaymentAttempt {
  id: string;
  created_at: string;
  payment_type: 'authnet' | 'stripe';
  environment: 'sandbox' | 'production' | null;
  amount_cents: number;
  status: 'processing' | 'pending' | 'approved' | 'declined' | 'held' | 'error' | 'voided' | 'refunded';
  transaction_id: string | null;
  auth_code: string | null;
  response_code: string | null;
  reason_code: string | null;
  message: string | null;
  avs_result: string | null;
  cvv_result: string | null;
  card_brand: string | null;
  card_last4: string | null;
  reversal_reason: string | null;
  reversal_transaction_id: string | null;
  reversed_at: string | null;
  reversal_error: string | null;
  resolved_at?: string | null;
  resolved_by_name?: string | null;
  resolution_note?: string | null;
}

export const PAYMENT_TYPE_LABELS: Record<string, string> = { authnet: 'Authorize.net', stripe: 'Stripe' };
const ENVIRONMENT_LABELS: Record<string, string> = { sandbox: 'Sandbox', production: 'Production' };

export const PAYMENT_STATUS_LABELS: Record<PaymentAttempt['status'], string> = {
  processing: 'Processing',
  pending: 'Pending',
  approved: 'Approved',
  declined: 'Declined',
  held: 'Held for review',
  error: 'Error',
  voided: 'Voided',
  refunded: 'Refunded',
};

const STATUS_STYLES: Record<PaymentAttempt['status'], string> = {
  processing: 'bg-white/10',
  pending: 'bg-white/10',
  approved: 'bg-green-700/80 text-white',
  declined: 'bg-red-700/80 text-white',
  held: 'bg-amber-400 text-brand-black',
  error: 'bg-red-700/80 text-white',
  voided: 'bg-sky-800/80 text-white',
  refunded: 'bg-sky-800/80 text-white',
};

// Authorize.net's address (AVS) and card code (CVV) results.
const AUTHNET_AVS: Record<string, string> = {
  A: "address matches, ZIP doesn't",
  B: 'no address given',
  E: 'AVS error',
  G: 'non-US card',
  N: 'address and ZIP do not match',
  P: 'not applicable',
  R: 'retry',
  S: 'not supported',
  U: 'unavailable',
  W: "ZIP matches, address doesn't",
  X: 'address and ZIP match',
  Y: 'address and ZIP match',
  Z: "ZIP matches, address doesn't",
};
const AUTHNET_CVV: Record<string, string> = {
  M: 'match',
  N: 'no match',
  P: 'not processed',
  S: 'should be on card',
  U: 'unavailable',
};

const REVERSAL_REASONS: Record<string, string> = {
  booking_failed: "the order couldn't be created",
  no_order_after_30_minutes: 'no order within 30 minutes',
  staff_retry: 'retried by an admin',
};

export const formatMoney = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export function formatWhen(iso: string) {
  return new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function PaymentStatusBadge({ status }: { status: PaymentAttempt['status'] }) {
  return (
    <span className={`rounded px-2 py-0.5 text-xs font-medium ${STATUS_STYLES[status] ?? 'bg-white/10'}`}>
      {PAYMENT_STATUS_LABELS[status] ?? status}
    </span>
  );
}

const withMeaning = (code: string, meanings: Record<string, string>) => (meanings[code] ? `${code} (${meanings[code]})` : code);

export default function PaymentAttemptDetails({ attempt }: { attempt: PaymentAttempt }) {
  const authnet = attempt.payment_type === 'authnet';
  const brand = attempt.card_brand ? attempt.card_brand.charAt(0).toUpperCase() + attempt.card_brand.slice(1) : 'Card';
  const facts = [
    attempt.card_last4 && `${brand} ••${attempt.card_last4}`,
    attempt.auth_code && `Auth ${attempt.auth_code}`,
    attempt.avs_result && `AVS ${authnet ? withMeaning(attempt.avs_result, AUTHNET_AVS) : attempt.avs_result}`,
    attempt.cvv_result && `CVV ${authnet ? withMeaning(attempt.cvv_result, AUTHNET_CVV) : attempt.cvv_result}`,
    attempt.transaction_id && `Transaction ${attempt.transaction_id}`,
    (attempt.response_code || attempt.reason_code) &&
      `Code ${[attempt.response_code, attempt.reason_code].filter(Boolean).join(' / ')}`,
  ].filter(Boolean) as string[];
  const failed = ['declined', 'error', 'held'].includes(attempt.status);

  return (
    <div className="grid gap-1 text-sm min-w-0">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <PaymentStatusBadge status={attempt.status} />
        <span className="font-medium">{formatMoney(attempt.amount_cents)}</span>
        <span className="text-gray-400">
          {PAYMENT_TYPE_LABELS[attempt.payment_type] ?? attempt.payment_type}
          {attempt.environment ? ` ${ENVIRONMENT_LABELS[attempt.environment]}` : ''} · {formatWhen(attempt.created_at)}
        </span>
      </div>
      {facts.length > 0 && <div className="text-gray-300 break-words">{facts.join(' · ')}</div>}
      {attempt.message && <div className={failed ? 'text-red-300' : 'text-gray-400'}>{attempt.message}</div>}
      {attempt.reversed_at && ['voided', 'refunded'].includes(attempt.status) && (
        <div className="text-gray-300">
          {attempt.status === 'refunded' ? 'Refunded' : 'Voided'} {formatWhen(attempt.reversed_at)}
          {attempt.reversal_reason && REVERSAL_REASONS[attempt.reversal_reason] ? ` — ${REVERSAL_REASONS[attempt.reversal_reason]}` : ''}
          {attempt.reversal_transaction_id ? ` · ${attempt.reversal_transaction_id}` : ''}
        </div>
      )}
      {attempt.reversal_error && !['voided', 'refunded'].includes(attempt.status) && (
        <div className={attempt.resolved_at ? 'text-gray-400' : 'text-red-400'} role="note">
          Couldn't reverse automatically: {attempt.reversal_error}
        </div>
      )}
      {attempt.resolved_at && (
        <div className="text-gray-300" role="note">
          Resolved without reversing {formatWhen(attempt.resolved_at)}
          {attempt.resolved_by_name ? ` by ${attempt.resolved_by_name}` : ''}
          {attempt.resolution_note ? ` — ${attempt.resolution_note}` : ''}
        </div>
      )}
    </div>
  );
}
