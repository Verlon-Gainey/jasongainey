import { supabase } from './supabaseClient';
import { AuthnetEnvironment } from './acceptJs';

// An organization's turned-on payment types (migration 0026), read from
// organization_payment_public_values — the environment in use and that
// environment's public values only, never secrets. At most one online
// (card) type is on per organization.
//
// Checkout can take payment with the online types it has code for
// (Authorize.net and Stripe). A newly defined online type shows on the
// Payment Methods page straight away, but isn't offered here until its
// checkout and charge code exist.

export type CardProcessor =
  | { type: 'authnet'; environment: AuthnetEnvironment; apiLoginId: string; clientKey: string; testMode: boolean }
  | { type: 'stripe'; publishableKey: string; testMode: boolean };

export interface OrganizationPayments {
  card: CardProcessor | null;
  checkEnabled: boolean;
}

export const NO_PAYMENTS: OrganizationPayments = { card: null, checkEnabled: false };

export async function loadOrganizationPayments(organizationId: string): Promise<OrganizationPayments> {
  const { data } = await supabase
    .from('organization_payment_public_values')
    .select('payment_type, environment, field_key, value')
    .eq('organization_id', organizationId);

  type TypeValues = { environment: string | null; values: Record<string, string | null> };
  const types = new Map<string, TypeValues>();
  for (const row of data ?? []) {
    const entry: TypeValues = types.get(row.payment_type) ?? { environment: row.environment, values: {} };
    if (row.field_key) entry.values[row.field_key] = row.value;
    types.set(row.payment_type, entry);
  }

  const payments: OrganizationPayments = { card: null, checkEnabled: types.has('check') };
  const authnet = types.get('authnet');
  const stripe = types.get('stripe');
  if (authnet?.values.api_login_id && authnet.values.client_key) {
    const environment: AuthnetEnvironment = authnet.environment === 'production' ? 'production' : 'sandbox';
    payments.card = {
      type: 'authnet',
      environment,
      apiLoginId: authnet.values.api_login_id,
      clientKey: authnet.values.client_key,
      testMode: environment === 'sandbox',
    };
  } else if (stripe?.values.publishable_key) {
    payments.card = {
      type: 'stripe',
      publishableKey: stripe.values.publishable_key,
      testMode: stripe.environment !== 'production',
    };
  }
  return payments;
}
