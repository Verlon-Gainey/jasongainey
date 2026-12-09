// Connection tests for payment types (Payment Methods page, migration 0026).
// Each test makes one read-only call to the provider with the entered
// credentials — no charge, no money moved — so Sandbox and Production
// credentials can both be checked before they're saved.
//
// A payment type without a test here can't be turned on: saving requires a
// passing test. Add one alongside that provider's checkout and charge code.
//
// Provider URLs come from paymentGateways.ts (a local mock in tests).

import { AUTHNET_ENDPOINTS, parseAuthnetJson, PaymentEnvironment, STRIPE_API_URL } from './paymentGateways.ts';

export type { PaymentEnvironment };
export type PaymentValues = Record<string, string | null>;
export interface ConnectionTestResult {
  passed: boolean;
  message: string;
}

const ENVIRONMENT_LABELS: Record<PaymentEnvironment, string> = { sandbox: 'Sandbox', production: 'Production' };
const TIMEOUT_MS = 15000;

// Authorize.net: getMerchantDetailsRequest authenticates the API login ID and
// transaction key, and returns the account's public client key (checked
// against the one entered) and whether the account is in Test Mode.
async function testAuthnet(values: PaymentValues, environment: PaymentEnvironment): Promise<ConnectionTestResult> {
  const label = `Authorize.net ${ENVIRONMENT_LABELS[environment]}`;
  const response = await fetch(AUTHNET_ENDPOINTS[environment], {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      getMerchantDetailsRequest: {
        merchantAuthentication: { name: values.api_login_id, transactionKey: values.transaction_key },
      },
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await response.text();
  let data: any;
  try {
    data = parseAuthnetJson(text);
  } catch {
    return { passed: false, message: `${label} sent an unexpected response (HTTP ${response.status}).` };
  }

  if (data?.messages?.resultCode !== 'Ok') {
    const detail = data?.messages?.message?.[0]?.text;
    return {
      passed: false,
      message: `${label} didn't accept the API login ID and transaction key${detail ? `: ${detail}` : '.'}`,
    };
  }
  if (!data.publicClientKey) {
    return {
      passed: false,
      message: `This ${label} account has no public client key yet. Generate one in the Merchant Interface.`,
    };
  }
  if (data.publicClientKey !== values.client_key) {
    return { passed: false, message: `The public client key doesn't match this ${label} account.` };
  }
  if (environment === 'production' && data.isTestMode) {
    return {
      passed: false,
      message:
        "This Authorize.net account is in Test Mode, so live payments wouldn't be processed. Turn Test Mode off in the Merchant Interface.",
    };
  }
  return { passed: true, message: `Connected to ${label}${data.merchantName ? ` as ${data.merchantName}` : ''}.` };
}

// Stripe: retrieving the account proves the secret key works. The
// publishable key is checked by format (pk_test_ for Sandbox, pk_live_ for
// Production) before this runs.
async function testStripe(values: PaymentValues, environment: PaymentEnvironment): Promise<ConnectionTestResult> {
  const label = `Stripe ${ENVIRONMENT_LABELS[environment]}`;
  const response = await fetch(`${STRIPE_API_URL}/v1/account`, {
    headers: { Authorization: `Bearer ${values.secret_key}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data: any = await response.json().catch(() => ({}));

  if (response.status === 401) {
    return { passed: false, message: `${label} didn't accept the secret key.` };
  }
  if (response.status === 403) {
    return {
      passed: false,
      message: `This ${label} restricted key can't read the account. Give it read access to Account, or use the standard secret key.`,
    };
  }
  if (!response.ok) {
    return { passed: false, message: `${label} returned an error: ${data?.error?.message ?? `HTTP ${response.status}`}` };
  }
  if (environment === 'production' && data.charges_enabled === false) {
    return {
      passed: false,
      message: "This Stripe account can't take live charges yet. Finish activating it in the Stripe Dashboard.",
    };
  }
  const name = data.settings?.dashboard?.display_name || data.business_profile?.name;
  return { passed: true, message: `Connected to ${label}${name ? ` as ${name}` : ''}.` };
}

const CONNECTION_TESTS: Record<
  string,
  (values: PaymentValues, environment: PaymentEnvironment) => Promise<ConnectionTestResult>
> = {
  authnet: testAuthnet,
  stripe: testStripe,
};

export function hasConnectionTest(paymentType: string) {
  return paymentType in CONNECTION_TESTS;
}

export async function runConnectionTest(
  paymentType: string,
  values: PaymentValues,
  environment: PaymentEnvironment,
): Promise<ConnectionTestResult> {
  try {
    return await CONNECTION_TESTS[paymentType](values, environment);
  } catch (e) {
    const reason = e instanceof DOMException && e.name === 'TimeoutError' ? 'it took too long to respond' : String(e);
    return { passed: false, message: `Couldn't reach the payment provider: ${reason}` };
  }
}
