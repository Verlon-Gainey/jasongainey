// Card BIN lookup (migration card_bin_lookup): whether a card is credit,
// debit or prepaid, from its BIN — the first 6–8 digits of its number — for
// a processor that doesn't say (Authorize.net).
//
// Service: Neutrino API's BIN Lookup (https://www.neutrinoapi.com/api/bin-lookup/).
// It takes 8-digit BINs, which Visa and Mastercard have issued since 2022 and
// which a 6-digit lookup can get wrong, its database is updated weekly, and it
// says prepaid apart from credit and debit. Its account is the site's, not an
// organization's: set NEUTRINO_USER_ID and NEUTRINO_API_KEY as Edge Function
// secrets. Without them every card is 'unknown'.
//
// The answer decides whether a credit-card surcharge is added, and surcharging
// a debit or prepaid card breaks the card networks' rules, so anything short
// of a definite answer is 'unknown', which a skip-debit fee treats as debit:
// no answer, an error, a timeout, a BIN the service doesn't know.

import { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { CardFunding } from './cardFees.ts';

const NEUTRINO_URL = 'https://neutrinoapi.net/bin-lookup';
const STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

export function binLookupConfigured(): boolean {
  return !!(Deno.env.get('NEUTRINO_USER_ID')?.trim() && Deno.env.get('NEUTRINO_API_KEY')?.trim());
}

// 6 to 8 digits, or null. Never more: a longer number is the card's, and
// nothing but Accept.js may see that.
export function normalizeBin(value: unknown): string | null {
  return typeof value === 'string' && /^[0-9]{6,8}$/.test(value) ? value : null;
}

// Neutrino's answer as a funding. card-type is always DEBIT, CREDIT or
// CHARGE CARD; a charge card is paid off monthly from no account of the
// cardholder's, so it isn't debit and is surcharged as credit.
function fundingOf(result: any): CardFunding {
  if (result?.valid !== true) return 'unknown';
  if (result['is-prepaid'] === true) return 'prepaid';
  const type = String(result['card-type'] ?? '').toUpperCase();
  if (type === 'DEBIT') return 'debit';
  if (type === 'CREDIT' || type === 'CHARGE CARD') return 'credit';
  return 'unknown';
}

export async function lookupCardFunding(supabase: SupabaseClient, binValue: unknown): Promise<CardFunding> {
  const bin = normalizeBin(binValue);
  if (!bin || !binLookupConfigured()) return 'unknown';

  const { data: cached } = await supabase.from('card_bins').select('funding, looked_up_at').eq('bin', bin).maybeSingle();
  if (cached && Date.now() - new Date(cached.looked_up_at).getTime() < STALE_AFTER_MS) {
    return cached.funding as CardFunding;
  }

  let result: any;
  try {
    const response = await fetch(NEUTRINO_URL, {
      method: 'POST',
      headers: {
        'User-ID': Deno.env.get('NEUTRINO_USER_ID')!.trim(),
        'API-Key': Deno.env.get('NEUTRINO_API_KEY')!.trim(),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ 'bin-number': bin }),
      signal: AbortSignal.timeout(8000),
    });
    result = await response.json().catch(() => null);
    if (!response.ok) {
      console.error(`BIN lookup failed (HTTP ${response.status}):`, result?.['api-error-msg'] ?? '');
      return 'unknown';
    }
  } catch (e) {
    console.error('BIN lookup unreachable:', String(e));
    return 'unknown';
  }

  const funding = fundingOf(result);
  if (funding !== 'unknown') {
    const { error } = await supabase.from('card_bins').upsert({
      bin,
      funding,
      card_brand: typeof result['card-brand'] === 'string' ? result['card-brand'] : null,
      looked_up_at: new Date().toISOString(),
    });
    if (error) console.error('card_bins upsert failed:', error.message);
  }
  return funding;
}
