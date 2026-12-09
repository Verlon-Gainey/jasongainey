import { SupabaseClient } from 'npm:@supabase/supabase-js@2';

// What kind of card it is: Stripe's card.funding, or for Authorize.net a BIN
// lookup's answer (binLookup.ts); 'unknown' when neither can say.
export type CardFunding = 'credit' | 'debit' | 'prepaid' | 'unknown';

export function cardFunding(value: unknown): CardFunding {
  return value === 'credit' || value === 'debit' || value === 'prepaid' ? value : 'unknown';
}

// Prices a checkout's order again now that its card is known: the fees that
// only apply to cards go on it (apply_order_fees, migration fee_rules), and
// the charge is for the new total. shownCents is what the checkout page was
// told to charge before the card was known (the order's total then); it has
// to match the total less the card fees, or the price changed meanwhile.
export async function priceCardCheckout(
  supabase: SupabaseClient,
  orderId: string,
  funding: CardFunding,
  shownCents: number,
): Promise<{ cents: number; cardFeeCents: number } | { error: string; status: number }> {
  const { data, error } = await supabase.rpc('apply_order_fees', { p_order_id: orderId, p_funding: funding });
  if (error) {
    const status = error.code === 'P0002' ? 404 : error.code === '55000' ? 409 : 500;
    return { error: error.message, status };
  }
  const total = Number(data?.total_cents);
  const cardFee = Number(data?.card_fee_cents ?? 0);
  if (total - cardFee !== shownCents) {
    return { error: 'The price has changed. Refresh the page and try again.', status: 409 };
  }
  return { cents: total, cardFeeCents: cardFee };
}
