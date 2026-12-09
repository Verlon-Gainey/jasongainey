// invoice
//
// Backs the pay page a customer opens from their invoice email
// (/invoice/<token>, migration provider_invoices). The token in the link is
// the only key: anyone holding it can see what's owed and pay it, which is
// what an emailed invoice link is for, and nothing else about the customer
// is shown beyond their own invoice.
//
// POST { token } → the invoice: its sessions, fees and amount due, whether
// it's paid, the organization to pay (for its card processor and check
// details), and the card fees a card would add (card_fees, as checkout's
// fees action gives them) with whether Authorize.net cards can be told apart
// (bin_lookup).
//
// Paying uses checkout's own card path with the order's id: authnet-charge or
// stripe-create-payment-intent, then checkout's confirm.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { loadInvoice } from '../_shared/invoice.ts';
import { getOrganizationDetails } from '../_shared/siteSettings.ts';
import { binLookupConfigured } from '../_shared/binLookup.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();
  if (req.method !== 'POST') return jsonError('Method not allowed', 405);

  const body = await req.json().catch(() => ({}));
  const token = String(body.token ?? '');
  if (!UUID.test(token)) return jsonError('Invoice not found', 404);

  const invoice = await loadInvoice(supabase, { token });
  if (!invoice) return jsonError('Invoice not found', 404);

  const organization = await getOrganizationDetails(supabase, invoice.organization_id);
  let cardFees: unknown[] = [];
  if (invoice.status === 'pending') {
    const { data, error } = await supabase.rpc('order_card_fee_quote', { p_order_id: invoice.order_id });
    if (error) return jsonError(error.message, 500);
    cardFees = data ?? [];
  }

  const { token: _token, sent_at: _sent, ...shown } = invoice;
  return jsonSuccess({
    ...shown,
    organization: organization
      ? { id: organization.id, name: organization.name, billing_name: organization.billing_name, contact_email: organization.contact_email }
      : null,
    card_fees: cardFees,
    bin_lookup: binLookupConfigured(),
  });
});
