import { FormEvent, ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { supabase } from '../lib/supabaseClient';
import { getFunctionErrorMessage } from '../lib/functionError';
import { formatMoney } from '../lib/bookingDetails';
import { COUNTRIES, US_STATES } from '../lib/addressOptions';
import { loadOrganizationPayments, OrganizationPayments } from '../lib/paymentMethods';
import { loadSiteSettings } from '../lib/siteSettings';
import CardFields, { CardFieldsHandle } from '../components/CardFields';
import StripeCardFields, { StripeCardFieldsHandle } from '../components/StripeCardFields';

// The page a customer opens from their invoice email (/invoice/<token>,
// migration provider_invoices): the sessions a provider scheduled for them,
// what's owed, and a card form to pay it. The invoice Edge Function reads it
// by the token in the link; paying goes through checkout's own card path for
// the order (authnet-charge or stripe-create-payment-intent, then checkout's
// confirm), so card fees, payment records and reversals work as at checkout.
// A declined card leaves the invoice and its sessions as they were.

interface Invoice {
  order_id: string;
  order_number: number;
  status: 'pending' | 'paid' | 'failed' | 'refunded' | 'cancelled';
  paid_at: string | null;
  payment_provider: string | null;
  customer: { name: string; email: string; phone: string | null };
  sessions: {
    booking_id: string;
    service_name: string;
    starts_at: string;
    ends_at: string;
    timezone: string;
    location_name: string | null;
    provider_name: string | null;
    price_cents: number;
    cancelled: boolean;
  }[];
  subtotal_cents: number;
  discount_cents: number;
  fees: { name: string; amount_cents: number }[];
  amount_due_cents: number;
  organization: { id: string; name: string; billing_name: string | null; contact_email: string | null } | null;
  card_fees: { name: string; amount_cents: number; skips_debit: boolean }[];
  bin_lookup: boolean;
}

interface Billing {
  first_name: string;
  last_name: string;
  address_line1: string;
  city: string;
  state: string;
  postal_code: string;
  country: string;
}

const inputClass = 'border border-white/30 rounded px-3 py-2 w-full';

function when(s: Invoice['sessions'][number]) {
  const day = new Date(s.starts_at).toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: s.timezone,
  });
  const time = (iso: string) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: s.timezone });
  return `${day} · ${time(s.starts_at)} – ${time(s.ends_at)}`;
}

function Field({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <label className={`grid gap-1 ${className ?? ''}`}>
      <span className="text-sm font-bold">{label}</span>
      {children}
    </label>
  );
}

export default function InvoicePay() {
  const { token = '' } = useParams();
  const [invoice, setInvoice] = useState<Invoice>();
  const [loadError, setLoadError] = useState<string>();
  const [payments, setPayments] = useState<OrganizationPayments>();
  const [billing, setBilling] = useState<Billing>({
    first_name: '',
    last_name: '',
    address_line1: '',
    city: '',
    state: '',
    postal_code: '',
    country: 'US',
  });
  const [cardFunding, setCardFunding] = useState<string>();
  const latestBin = useRef<string | null>(null);
  const cardFieldsRef = useRef<CardFieldsHandle>(null);
  const stripeFieldsRef = useRef<StripeCardFieldsHandle>(null);
  const [paying, setPaying] = useState(false);
  const [error, setError] = useState<string>();
  const [paid, setPaid] = useState(false);

  const load = useCallback(async () => {
    const { data, error: invokeError } = await supabase.functions.invoke('invoice', { body: { token } });
    if (invokeError || data?.error) {
      setLoadError(data?.error ?? (await getFunctionErrorMessage(invokeError, "This invoice couldn't be found.")));
      return;
    }
    const loaded = data as Invoice;
    setInvoice(loaded);
    const [first = '', ...rest] = loaded.customer.name.trim().split(/\s+/);
    setBilling((b) => ({ ...b, first_name: b.first_name || first, last_name: b.last_name || rest.join(' ') }));
    if (loaded.organization) loadOrganizationPayments(loaded.organization.id).then(setPayments);
  }, [token]);

  useEffect(() => {
    load();
  }, [load]);

  // Which card fees this card pays, for a fee that skips debit cards.
  const lookUpBin = useCallback(
    (bin: string | null) => {
      latestBin.current = bin;
      setCardFunding(undefined);
      if (!bin || !invoice?.bin_lookup || !invoice.card_fees.some((f) => f.skips_debit)) return;
      supabase.functions.invoke('checkout', { body: { action: 'card_funding', bin } }).then(({ data }) => {
        if (latestBin.current === bin) setCardFunding(data?.funding ?? 'unknown');
      });
    },
    [invoice],
  );

  async function pay(e: FormEvent) {
    e.preventDefault();
    if (!invoice || !payments?.card) return;
    const missing = (['first_name', 'last_name', 'address_line1', 'city', 'state', 'postal_code'] as const).filter(
      (key) => !billing[key].trim(),
    );
    if (missing.length) {
      setError('Please fill in the billing name and address.');
      return;
    }
    setPaying(true);
    setError(undefined);
    const b = billing;
    const card = payments.card;
    try {
      let transactionId: string;
      if (card.type === 'stripe') {
        const paymentMethodId = await stripeFieldsRef.current!.createPaymentMethod({
          name: `${b.first_name} ${b.last_name}`,
          email: invoice.customer.email,
          address: { line1: b.address_line1, city: b.city, state: b.state, postal_code: b.postal_code, country: b.country },
        });
        const { data: intent, error: intentError } = await supabase.functions.invoke('stripe-create-payment-intent', {
          body: {
            order_id: invoice.order_id,
            amount_cents: invoice.amount_due_cents,
            customer_email: invoice.customer.email,
            payment_method_id: paymentMethodId,
          },
        });
        if (intentError) throw intentError;
        transactionId = (await stripeFieldsRef.current!.confirmPayment(intent.client_secret, paymentMethodId)).paymentIntentId;
      } else {
        const opaqueData = await cardFieldsRef.current!.tokenize();
        const siteName = (await loadSiteSettings())?.site_name ?? invoice.organization?.name ?? '';
        const { data: charge, error: chargeError } = await supabase.functions.invoke('authnet-charge', {
          body: {
            order_id: invoice.order_id,
            amount_cents: invoice.amount_due_cents,
            opaque_data: opaqueData,
            card_bin: cardFieldsRef.current!.bin() ?? undefined,
            order_description: `${siteName} invoice #${invoice.order_number}`.trim(),
            customer_email: invoice.customer.email,
            bill_to: {
              first_name: b.first_name,
              last_name: b.last_name,
              address: b.address_line1,
              city: b.city,
              state: b.state,
              zip: b.postal_code,
              country: b.country,
            },
          },
        });
        if (chargeError) throw chargeError;
        transactionId = charge.transaction_id;
      }

      const { error: confirmError } = await supabase.functions.invoke('checkout', {
        body: { action: 'confirm', order_id: invoice.order_id, payment_provider: card.type, payment_transaction_id: transactionId },
      });
      if (confirmError) throw confirmError;
      setPaid(true);
      load();
    } catch (err) {
      setError(await getFunctionErrorMessage(err, 'Payment failed'));
    } finally {
      setPaying(false);
    }
  }

  if (loadError) {
    return (
      <Frame>
        <p>{loadError}</p>
      </Frame>
    );
  }
  if (!invoice) {
    return (
      <Frame>
        <p className="text-brand-cream-muted">Loading…</p>
      </Frame>
    );
  }

  const organizationName = invoice.organization?.name ?? '';
  const sessions = invoice.sessions.filter((s) => !s.cancelled);
  const card = payments?.card ?? null;
  const cardFees = invoice.card_fees.filter((f) => !(f.skips_debit && (cardFunding === 'debit' || cardFunding === 'prepaid')));
  const cardFeeCents = cardFees.reduce((sum, f) => sum + f.amount_cents, 0);

  return (
    <Frame number={invoice.order_number} organizationName={organizationName}>
      {(paid || invoice.status === 'paid') && (
        <p className="border border-green-700/60 bg-green-900/30 rounded px-4 py-3 mb-6" role="status">
          {paid
            ? `Thank you! Your payment went through, and a receipt is on its way to ${invoice.customer.email}.`
            : `This invoice was paid${invoice.paid_at ? ` on ${new Date(invoice.paid_at).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}` : ''}. Thank you!`}
        </p>
      )}
      {(invoice.status === 'cancelled' || invoice.status === 'failed') && (
        <p className="border border-white/20 rounded px-4 py-3 mb-6">
          This invoice was cancelled, so there's nothing to pay.
          {invoice.organization?.contact_email && <> Questions? Write to {invoice.organization.contact_email}.</>}
        </p>
      )}

      <p className="mb-4">
        For {invoice.customer.name}
        {organizationName && <>, from {organizationName}</>}
      </p>
      <table className="w-full text-sm mb-8 border-collapse">
        <tbody>
          {sessions.map((s) => (
            <tr key={s.booking_id} className="border-b border-white/15 align-top">
              <td className="py-3 pr-4">
                <div className="font-bold">{s.service_name}</div>
                <div>{when(s)}</div>
                <div className="text-brand-cream-muted">
                  {[s.location_name, s.provider_name && `with ${s.provider_name}`].filter(Boolean).join(' · ')}
                </div>
              </td>
              <td className="py-3 text-right whitespace-nowrap">{formatMoney(s.price_cents)}</td>
            </tr>
          ))}
          {invoice.discount_cents > 0 && (
            <tr className="border-b border-white/15">
              <td className="py-2 pr-4">Discount</td>
              <td className="py-2 text-right">−{formatMoney(invoice.discount_cents)}</td>
            </tr>
          )}
          {invoice.fees.map((f) => (
            <tr key={f.name} className="border-b border-white/15">
              <td className="py-2 pr-4">{f.name}</td>
              <td className="py-2 text-right">{formatMoney(f.amount_cents)}</td>
            </tr>
          ))}
          <tr className="font-bold">
            <td className="py-3 pr-4">{invoice.status === 'pending' && !paid ? 'Amount due' : 'Total'}</td>
            <td className="py-3 text-right">{formatMoney(invoice.amount_due_cents)}</td>
          </tr>
        </tbody>
      </table>

      {sessions.length > 0 && invoice.status !== 'cancelled' && invoice.status !== 'failed' && (
        <p className="text-sm mb-8">
          Riding with someone else, or are the riders not right?{' '}
          <Link
            to={`/manage-riders?order=${invoice.order_number}&email=${encodeURIComponent(invoice.customer.email)}`}
            className="underline hover:text-brand-gold"
          >
            Manage Rider Info
          </Link>
        </p>
      )}

      {invoice.status === 'pending' && !paid && (
        <form onSubmit={pay} className="grid gap-6">
          {!payments ? (
            <p className="text-brand-cream-muted">Loading payment options…</p>
          ) : !card ? (
            <p>
              Card payments aren't available for this invoice.
              {payments.checkEnabled && (
                <> Please pay by check, made payable to <strong>{invoice.organization?.billing_name || organizationName}</strong>.</>
              )}
            </p>
          ) : (
            <>
              <section className="grid gap-4">
                <h2 className="text-xl pb-2 border-b border-white/15">Billing address</h2>
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="First name">
                    <input className={inputClass} autoComplete="given-name" value={billing.first_name} onChange={(e) => setBilling({ ...billing, first_name: e.target.value })} />
                  </Field>
                  <Field label="Last name">
                    <input className={inputClass} autoComplete="family-name" value={billing.last_name} onChange={(e) => setBilling({ ...billing, last_name: e.target.value })} />
                  </Field>
                  <Field label="Street address" className="sm:col-span-2">
                    <input className={inputClass} autoComplete="address-line1" value={billing.address_line1} onChange={(e) => setBilling({ ...billing, address_line1: e.target.value })} />
                  </Field>
                  <Field label="Town / City">
                    <input className={inputClass} autoComplete="address-level2" value={billing.city} onChange={(e) => setBilling({ ...billing, city: e.target.value })} />
                  </Field>
                  <Field label="Country">
                    <select className={inputClass} value={billing.country} onChange={(e) => setBilling({ ...billing, country: e.target.value, state: '' })}>
                      {COUNTRIES.map((c) => (
                        <option key={c.code} value={c.code}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label={billing.country === 'US' ? 'State' : 'Province'}>
                    {billing.country === 'US' ? (
                      <select className={inputClass} value={billing.state} onChange={(e) => setBilling({ ...billing, state: e.target.value })}>
                        <option value="">Select a state</option>
                        {US_STATES.map((s) => (
                          <option key={s.code} value={s.code}>
                            {s.name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input className={inputClass} value={billing.state} onChange={(e) => setBilling({ ...billing, state: e.target.value })} />
                    )}
                  </Field>
                  <Field label={billing.country === 'US' ? 'ZIP Code' : 'Postal code'}>
                    <input className={inputClass} autoComplete="postal-code" value={billing.postal_code} onChange={(e) => setBilling({ ...billing, postal_code: e.target.value })} />
                  </Field>
                </div>
              </section>

              <section className="grid gap-3">
                <h2 className="text-xl pb-2 border-b border-white/15">Card</h2>
                {organizationName && (
                  <p className="text-sm text-brand-cream-muted">
                    You will see a payment to <strong>{organizationName}</strong> on your statement.
                  </p>
                )}
                {card.testMode && (
                  <p className="text-sm">
                    <strong>TEST MODE ENABLED.</strong>{' '}
                    {card.type === 'stripe'
                      ? 'Use card number 4242 4242 4242 4242 with any future expiration date and any CVC.'
                      : 'Use card number 5424000000000015 (a credit card) or 4111111111111111 (a debit card) with any CVC and a valid expiration date.'}
                  </p>
                )}
                {card.type === 'stripe' ? (
                  <StripeCardFields ref={stripeFieldsRef} publishableKey={card.publishableKey} />
                ) : (
                  <CardFields
                    ref={cardFieldsRef}
                    environment={card.environment}
                    apiLoginId={card.apiLoginId}
                    clientKey={card.clientKey}
                    onBinChange={lookUpBin}
                  />
                )}
                {cardFees.length > 0 && (
                  <p className="text-sm text-brand-cream-muted">
                    Paying by card adds {cardFees.map((f) => `${f.name} (${formatMoney(f.amount_cents)})`).join(' and ')}
                    {cardFees.some((f) => f.skips_debit) && ', which debit cards don’t pay'}.
                  </p>
                )}
              </section>

              {payments.checkEnabled && (
                <p className="text-sm text-brand-cream-muted">
                  Would you rather pay by check? Make it payable to{' '}
                  <strong>{invoice.organization?.billing_name || organizationName}</strong>, and it will be marked paid
                  when it arrives.
                </p>
              )}

              {error && (
                <p className="text-red-400" role="alert">
                  {error}
                </p>
              )}
              <button
                type="submit"
                disabled={paying}
                className="w-full px-4 py-3 rounded bg-brand-gold text-brand-black font-display font-extrabold text-lg hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {paying ? 'Paying…' : `Pay ${formatMoney(invoice.amount_due_cents + cardFeeCents)}`}
              </button>
            </>
          )}
        </form>
      )}
    </Frame>
  );
}

function Frame({ children, number, organizationName }: { children: ReactNode; number?: number; organizationName?: string }) {
  return (
    <div className="max-w-2xl mx-auto px-6 py-16">
      <h1 className="text-3xl mb-1">{number ? `Invoice #${number}` : 'Invoice'}</h1>
      {organizationName && <p className="text-brand-cream-muted mb-8">{organizationName}</p>}
      {children}
    </div>
  );
}
