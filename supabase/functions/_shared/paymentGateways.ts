// Payment gateway endpoints. Set AUTHNET_SANDBOX_API_URL,
// AUTHNET_PRODUCTION_API_URL or STRIPE_API_URL to point them elsewhere (a
// local mock in tests); unset, they're the real gateways.

export type PaymentEnvironment = 'sandbox' | 'production';

export const AUTHNET_ENDPOINTS: Record<PaymentEnvironment, string> = {
  sandbox: Deno.env.get('AUTHNET_SANDBOX_API_URL') ?? 'https://apitest.authorize.net/xml/v1/request.api',
  production: Deno.env.get('AUTHNET_PRODUCTION_API_URL') ?? 'https://api.authorize.net/xml/v1/request.api',
};

export const STRIPE_API_URL = Deno.env.get('STRIPE_API_URL') ?? 'https://api.stripe.com';

// Authorize.net sometimes prefixes its JSON with a byte-order mark.
export function parseAuthnetJson(text: string) {
  return JSON.parse(text.replace(/^﻿/, ''));
}
