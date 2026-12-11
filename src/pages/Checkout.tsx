import { FormEvent, ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { supabase } from '../lib/supabaseClient';
import { getCart, clearCart, resumeBookingState, cartHasItem } from '../lib/bookingCart';
import BookingWizard, { WizardStepKey } from '../components/BookingWizard';
import { getFunctionErrorMessage } from '../lib/functionError';
import { addressOf } from '../lib/emailAddress';
import { formatMoney, useCartDetails } from '../lib/bookingDetails';
import RestrictedNotice from '../components/RestrictedNotice';
import { COUNTRIES, US_STATES } from '../lib/addressOptions';
import BookingSummary from '../components/BookingSummary';
import { mediaUrl } from '../lib/sitePages';
import { useSiteSettings } from '../lib/siteSettings';
import CardFields, { CardFieldsHandle } from '../components/CardFields';
import StripeCardFields, { StripeCardFieldsHandle } from '../components/StripeCardFields';
import { loadOrganizationPayments, OrganizationPayments } from '../lib/paymentMethods';
import { loadSiteSettings, useContactEmail } from '../lib/siteSettings';
import { fetchCurrentFormTexts, type CurrentFormText } from '../lib/formText';

type PaymentMethod = 'card' | 'check';

// A coupon as the server priced it for this cart (checkout function, quote).
interface AppliedCoupon {
  code: string;
  description: string;
  subtotal_cents: number;
  discount_cents: number;
  total_cents: number;
}

// The organization's fees on this cart (checkout function, fees; migration
// fee_rules): the ones every order pays, and the ones paying by card adds
// when the card is charged. A card fee that skips debit and prepaid cards is
// charged only on a credit card.
interface CartFees {
  fees: { name: string; amount_cents: number }[];
  card_fees: { name: string; amount_cents: number; skips_debit: boolean }[];
  // Whether Authorize.net cards can be told apart (a BIN lookup); without it
  // a fee that skips debit cards isn't charged there.
  bin_lookup?: boolean;
}

interface Billing {
  first_name: string;
  last_name: string;
  company: string;
  country: string;
  address_line1: string;
  address_line2: string;
  city: string;
  state: string;
  postal_code: string;
  phone: string;
  email: string;
}

const REQUIRED_FIELDS: [keyof Billing, string][] = [
  ['first_name', 'First name'],
  ['last_name', 'Last name'],
  ['address_line1', 'Street address'],
  ['city', 'Town / City'],
  ['state', 'State'],
  ['postal_code', 'ZIP Code'],
  ['phone', 'Phone'],
  ['email', 'Email address'],
];

const inputClass = 'border border-white/30 rounded px-3 py-2 w-full';
const sectionHeadingClass = 'text-2xl pb-3 mb-5 border-b border-white/15';

// The booking flow collects one full name for the buyer — split it to
// prefill billing first/last name, which card processors want separately.
function splitName(fullName: string) {
  const [first = '', ...rest] = fullName.trim().split(/\s+/);
  return { first, last: rest.join(' ') };
}

function Field({
  label,
  required,
  className,
  children,
}: {
  label: string;
  required?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <label className={`grid gap-1 ${className ?? ''}`}>
      <span className="text-sm font-bold">
        {label}
        {required && <span className="text-brand-gold"> *</span>}
      </span>
      {children}
    </label>
  );
}

export default function Checkout() {
  const navigate = useNavigate();
  const cardFieldsRef = useRef<CardFieldsHandle>(null);
  const stripeFieldsRef = useRef<StripeCardFieldsHandle>(null);
  const [cart] = useState(getCart);
  const details = useCartDetails(cart);
  const [billing, setBilling] = useState<Billing>(() => {
    const { first, last } = splitName(cart.buyer?.name ?? '');
    return {
      first_name: first,
      last_name: last,
      company: '',
      country: 'US',
      address_line1: '',
      address_line2: '',
      city: '',
      state: '',
      postal_code: '',
      phone: cart.buyer?.phone ?? '',
      email: cart.buyer?.email ?? '',
    };
  });
  const isService = cart.item?.kind === 'service';
  // Who's buying. A lesson's buyer was entered on Your Information; a service
  // that isn't scheduled skips that step, so its buyer is the billing name,
  // email and phone entered here.
  const billingName = `${billing.first_name.trim()} ${billing.last_name.trim()}`.trim();
  const billingEmail = addressOf(billing.email);
  const billingPhone = billing.phone.trim();
  const buyer = useMemo(
    () => (isService ? { name: billingName, email: billingEmail, phone: billingPhone } : cart.buyer),
    [isService, billingName, billingEmail, billingPhone, cart.buyer],
  );
  const [notes, setNotes] = useState('');
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('card');
  const [checkAllowed, setCheckAllowed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const [organizationName, setOrganizationName] = useState<string>();
  // The organization's Checkout Page Message (migration 0031); none when blank.
  const [checkoutMessage, setCheckoutMessage] = useState<string>();
  const [payments, setPayments] = useState<OrganizationPayments>();
  const [couponInput, setCouponInput] = useState('');
  const [coupon, setCoupon] = useState<AppliedCoupon>();
  const [couponError, setCouponError] = useState<string>();
  const [applyingCoupon, setApplyingCoupon] = useState(false);
  const [fees, setFees] = useState<CartFees>();
  // What the BIN lookup says the Authorize.net card being typed in is.
  const [cardFunding, setCardFunding] = useState<'credit' | 'debit' | 'prepaid' | 'unknown'>();
  const latestBin = useRef<string | null>(null);

  // A lesson is a flat price per session regardless of rider count (up to
  // the lesson's max_riders); a package is its own price. The server prices
  // the order again, and the card is charged that amount.
  const subtotalCents = details?.totalCents;
  // With a coupon, the server's figures: it prices the order again anyway.
  const free = coupon !== undefined && coupon.total_cents === 0;
  // Fees every order pays are in the total; card fees are added when the
  // card is charged, so the total shown for a card includes the most they
  // can be (a credit card).
  const feeCents = (fees?.fees ?? []).reduce((sum, f) => sum + f.amount_cents, 0);
  // Only while a card is how this order will be paid.
  const authnet = payments?.card?.type === 'authnet';
  const offeredCardFees =
    free || paymentMethod !== 'card' || !payments?.card
      ? []
      : (fees?.card_fees ?? []).filter((f) => !(f.skips_debit && authnet && !fees?.bin_lookup));
  // An Authorize.net card says what it is from its BIN as it's typed in, so
  // the total is that card's. (Stripe's only says once Pay is pressed.) A card
  // the lookup can't place isn't charged a fee that skips debit cards.
  const fundingKnown = authnet && cardFunding !== undefined;
  const cardFees = fundingKnown
    ? offeredCardFees.filter((f) => !f.skips_debit || cardFunding === 'credit')
    : offeredCardFees;
  const beforeFees = coupon ? coupon.total_cents : subtotalCents;
  const totalCents = beforeFees === undefined ? undefined : beforeFees + feeCents;
  const organizationId = details?.organizationId;
  // The site's logo stands in for the lesson (lessons have no photo).
  const logo = mediaUrl(useSiteSettings()?.header_logo_path);
  const contactEmail = useContactEmail(organizationId);
  // The seller's website pages: those the customer agrees to at checkout
  // (such as its Terms and Cancellation Policy), and its privacy policy for the
  // notice above them. The versions agreed to go with the order.
  const [pages, setPages] = useState<CurrentFormText[]>();
  useEffect(() => {
    if (organizationId) fetchCurrentFormTexts(organizationId, 'page').then(setPages);
  }, [organizationId]);
  const agreePages = (pages ?? []).filter((p) => p.checkout_acceptance);
  const privacyPage = (pages ?? []).find((p) => p.slug === 'privacy-policy');
  const pageLink = (slug: string) => `/${slug}${organizationId ? `?org=${encodeURIComponent(organizationId)}` : ''}`;

  // The coach's organization: its name for the statement notice, and its
  // turned-on payment methods with their public keys (migration 0019) —
  // never the locked-down base tables.
  useEffect(() => {
    if (!organizationId) return;
    supabase
      .from('organizations_public')
      .select('name, checkout_message')
      .eq('id', organizationId)
      .single()
      .then(({ data: org }) => {
        setOrganizationName(org?.name);
        setCheckoutMessage(org?.checkout_message?.trim() || undefined);
      });
    loadOrganizationPayments(organizationId).then(setPayments);
  }, [organizationId]);

  // Check payment is only offered when an org admin enabled it for this
  // lesson, this package or this buyer (migration 0033). The checkout
  // function re-checks it server-side.
  // For a service the buyer is still being typed in, so ask once they pause.
  useEffect(() => {
    const item = cart.item;
    if (!item || !buyer) return;
    let current = true;
    const timer = setTimeout(
      () => {
        const request =
          item.kind === 'package'
            ? supabase.rpc('check_payment_allowed_for_package', {
                p_package_id: item.package_id,
                p_buyer_name: buyer.name,
                p_buyer_email: buyer.email,
              })
            : supabase.rpc('check_payment_allowed', {
                p_service_id: item.service_id,
                p_buyer_name: buyer.name,
                p_buyer_email: buyer.email,
                p_provider_id: item.kind === 'service' ? item.provider_id : cart.sessions[0]?.provider_id,
              });
        request.then(({ data }) => {
          if (current) setCheckAllowed(data === true);
        });
      },
      isService ? 400 : 0,
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [cart, buyer, isService]);

  // With no card processor turned on, check payment (when offered) is the
  // only choice.
  useEffect(() => {
    if (payments && !payments.card && checkAllowed) setPaymentMethod('check');
    // A service's buyer is typed in here, so check payment can stop being
    // allowed after it was chosen: fall back to the card.
    if (payments?.card && !checkAllowed) setPaymentMethod((method) => (method === 'check' ? 'card' : method));
  }, [payments, checkAllowed]);

  // A validation message from a previous "Place order" attempt goes stale
  // as soon as the buyer edits anything it was about.
  useEffect(() => setError(undefined), [billing, termsAccepted]);

  // Riders are either per lesson or the order's shared list.
  const sessionsForServer = () =>
    cart.sessions.map((session) => ({
      ...session,
      riders: session.riders?.length ? session.riders : cart.riders,
    }));

  // The organization's fees, priced again whenever the coupon changes.
  useEffect(() => {
    if (!cart.item) return;
    let current = true;
    supabase.functions
      .invoke('checkout', {
        body: { action: 'fees', item: cart.item, sessions: sessionsForServer(), buyer, coupon_code: coupon?.code },
      })
      .then(({ data }) => {
        if (current) setFees(data ? (data as CartFees) : { fees: [], card_fees: [] });
      });
    return () => {
      current = false;
    };
    // sessionsForServer reads the cart, which doesn't change on this page; the
    // buyer only matters to a coupon, so it's read as it was when that changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cart, coupon?.code]);

  // Asks only when there's a fee the answer changes.
  const lookUpBin = useCallback(
    (bin: string | null) => {
      latestBin.current = bin;
      setCardFunding(undefined);
      if (!bin || !fees?.bin_lookup || !fees.card_fees.some((f) => f.skips_debit)) return;
      supabase.functions.invoke('checkout', { body: { action: 'card_funding', bin } }).then(({ data }) => {
        if (latestBin.current === bin) setCardFunding(data?.funding ?? 'unknown');
      });
    },
    [fees],
  );

  async function applyCoupon() {
    const code = couponInput.trim();
    if (!code) return;
    setApplyingCoupon(true);
    setCouponError(undefined);
    try {
      const { data, error: quoteError } = await supabase.functions.invoke('checkout', {
        body: { action: 'quote', item: cart.item, sessions: sessionsForServer(), buyer, coupon_code: code },
      });
      if (quoteError) throw quoteError;
      setCoupon(data as AppliedCoupon);
      setCouponInput('');
    } catch (err) {
      setCouponError(await getFunctionErrorMessage(err, "That coupon couldn't be applied"));
    } finally {
      setApplyingCoupon(false);
    }
  }

  function updateBilling(field: keyof Billing, value: string) {
    setBilling((prev) => ({
      ...prev,
      [field]: value,
      // State options differ per country, so a country change clears it.
      ...(field === 'country' ? { state: '' } : {}),
    }));
  }

  // What the confirmation page needs to say: how it was paid, and what kind
  // of order it was.
  function confirmationQuery(payment?: 'check') {
    const params = new URLSearchParams();
    if (payment) params.set('payment', payment);
    if (cart.item?.kind === 'package') params.set('package', '1');
    if (cart.item?.kind === 'service') params.set('service', '1');
    const query = params.toString();
    return query ? `?${query}` : '';
  }

  async function handlePlaceOrder(e: FormEvent) {
    e.preventDefault();
    const missing = REQUIRED_FIELDS.filter(([key]) => !billing[key].trim()).map(([, label]) => label);
    if (missing.length) {
      setError(`Please fill in: ${missing.join(', ')}.`);
      return;
    }
    if (!pages) return;
    if (agreePages.length > 0 && !termsAccepted) {
      setError(`Please read and agree to the ${agreePages.map((p) => p.form_name).join(' and ')}.`);
      return;
    }
    if (!totalCents && !free) return;

    setSubmitting(true);
    setError(undefined);
    const b = Object.fromEntries(
      Object.entries(billing).map(([key, value]) => [key, value.trim()]),
    ) as unknown as Billing;

    // Nothing to pay on a free order; the server records it as paid by coupon
    // whichever method is sent, so send one that needs no permission.
    const provider: 'authnet' | 'stripe' | 'check' =
      paymentMethod === 'check' && !free ? 'check' : payments?.card?.type === 'stripe' ? 'stripe' : 'authnet';
    // The order, its sessions and the amount to charge are all made by the
    // server: a card checkout holds the times while the card is charged, and
    // the hold is released if anything goes wrong (checkout function).
    let heldOrderId: string | undefined;

    try {
      // A Stripe card is checked before the order is made, so incomplete or
      // invalid card details (a missing ZIP, a mistyped number) are caught
      // here and don't leave a failed order behind. Nothing is charged yet.
      let stripePaymentMethodId: string | undefined;
      if (provider === 'stripe' && !free) {
        stripePaymentMethodId = await stripeFieldsRef.current!.createPaymentMethod({
          name: `${b.first_name} ${b.last_name}`,
          email: b.email,
          phone: b.phone,
          address: {
            line1: b.address_line1,
            line2: b.address_line2 || undefined,
            city: b.city,
            state: b.state,
            postal_code: b.postal_code,
            country: b.country,
          },
        });
      }

      const { data: held, error: holdError } = await supabase.functions.invoke('checkout', {
        body: {
          action: 'create',
          item: cart.item,
          sessions: sessionsForServer(),
          buyer,
          billing: b,
          notes: notes.trim() || undefined,
          accepted_documents: agreePages.map((p) => p.form_version_id),
          payment_provider: provider,
          coupon_code: coupon?.code,
        },
      });
      if (holdError) throw holdError;
      heldOrderId = held.order_id;

      // The coupon covered all of it: the order is paid and booked already.
      if (held.paid) {
        clearCart();
        navigate(`/confirmation/${held.order_id}${confirmationQuery()}`);
        return;
      }

      if (provider === 'check') {
        clearCart();
        navigate(`/confirmation/${held.order_id}${confirmationQuery('check')}`);
        return;
      }

      let paymentTransactionId: string | undefined;

      if (payments?.card?.type === 'stripe') {
        // The card checked above: the server asks Stripe what kind it is,
        // adds any card fee to the order, and the charge is for that total.
        if (!stripePaymentMethodId) throw new Error('Card payments are not available for this order.');
        const paymentMethodId = stripePaymentMethodId;
        const { data: intent, error: intentError } = await supabase.functions.invoke(
          'stripe-create-payment-intent',
          {
            body: {
              order_id: heldOrderId,
              amount_cents: held.total_cents ?? held.price_cents ?? totalCents,
              customer_email: b.email,
              payment_method_id: paymentMethodId,
            },
          },
        );
        if (intentError) throw intentError;

        const { paymentIntentId } = await stripeFieldsRef.current!.confirmPayment(intent.client_secret, paymentMethodId);
        paymentTransactionId = paymentIntentId;
      } else {
        if (payments?.card?.type !== 'authnet') throw new Error('Card payments are not available for this order.');
        const opaqueData = await cardFieldsRef.current!.tokenize();
        const { data: charge, error: chargeError } = await supabase.functions.invoke(
          'authnet-charge',
          {
            body: {
              order_id: heldOrderId,
              amount_cents: held.total_cents ?? held.price_cents ?? totalCents,
              opaque_data: opaqueData,
              card_bin: cardFieldsRef.current!.bin() ?? undefined,
              order_description: `${(await loadSiteSettings())?.site_name ?? organizationName ?? ''} ${cart.item?.kind === 'package' ? 'package' : cart.item?.kind === 'service' ? 'order' : 'lesson'}`.trim(),
              customer_email: b.email,
              bill_to: {
                first_name: b.first_name,
                last_name: b.last_name,
                company: b.company || undefined,
                address: [b.address_line1, b.address_line2].filter(Boolean).join(', '),
                city: b.city,
                state: b.state,
                zip: b.postal_code,
                country: b.country,
              },
            },
          },
        );
        if (chargeError) throw chargeError;
        paymentTransactionId = charge.transaction_id;
      }

      const { error: confirmError } = await supabase.functions.invoke('checkout', {
        body: {
          action: 'confirm',
          order_id: heldOrderId,
          payment_provider: provider,
          payment_transaction_id: paymentTransactionId,
        },
      });
      if (confirmError) throw confirmError;

      clearCart();
      navigate(`/confirmation/${heldOrderId}${confirmationQuery()}`);
    } catch (err: unknown) {
      // The card wasn't charged, or the charge was reversed by the server:
      // let the held times go so someone else can book them.
      if (heldOrderId) {
        await supabase.functions.invoke('checkout', { body: { action: 'abandon', order_id: heldOrderId } });
      }
      setError(
        await getFunctionErrorMessage(err, paymentMethod === 'check' ? (isService ? 'Order failed' : 'Booking failed') : 'Payment failed'),
      );
    } finally {
      setSubmitting(false);
    }
  }

  if (!cartHasItem(cart)) {
    return (
      <div className="max-w-xl mx-auto px-6 py-16">
        <p className="mb-2">Your cart is empty.</p>
        <Link to="/booking" className="underline text-brand-gold">
          Buy Now
        </Link>
      </div>
    );
  }

  const price = subtotalCents !== undefined ? formatMoney(subtotalCents) : '—';
  const total = totalCents !== undefined ? formatMoney(totalCents) : '—';
  const riders = cart.riders.filter((r) => r.name);
  const isUS = billing.country === 'US';
  const card = payments?.card ?? null;
  const cardTestMode = !!card?.testMode;
  const noPaymentMethod = payments !== undefined && !card && !checkAllowed && !free;

  // The step bar: back to the cart, or an earlier booking step.
  function goToStep(step: WizardStepKey) {
    if (step === 'checkout') return;
    if (step === 'cart') navigate('/cart');
    else navigate(`/booking${cart.booking_search ?? ''}`, { state: resumeBookingState(step) });
  }

  return (
    <CheckoutFrame service={isService} onStepClick={goToStep}>
    <form onSubmit={handlePlaceOrder} noValidate>
      <Link to="/cart" className="text-sm text-brand-cream-muted hover:text-brand-gold block mb-3">
        ← Back to Cart
      </Link>
      <h1 className="text-3xl mb-8">Checkout</h1>

      <div className="grid gap-10 xl:grid-cols-[minmax(0,1fr)_26rem] items-start">
        <div className="space-y-10 min-w-0">
          <section>
            <h2 className={sectionHeadingClass}>Billing details</h2>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="First name" required>
                <input
                  className={inputClass}
                  autoComplete="given-name"
                  value={billing.first_name}
                  onChange={(e) => updateBilling('first_name', e.target.value)}
                />
              </Field>
              <Field label="Last name" required>
                <input
                  className={inputClass}
                  autoComplete="family-name"
                  value={billing.last_name}
                  onChange={(e) => updateBilling('last_name', e.target.value)}
                />
              </Field>
              <Field label="Company name (optional)" className="sm:col-span-2">
                <input
                  className={inputClass}
                  autoComplete="organization"
                  value={billing.company}
                  onChange={(e) => updateBilling('company', e.target.value)}
                />
              </Field>
              <Field label="Country / Region" required className="sm:col-span-2">
                <select
                  className={inputClass}
                  autoComplete="country"
                  value={billing.country}
                  onChange={(e) => updateBilling('country', e.target.value)}
                >
                  {COUNTRIES.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Street address" required className="sm:col-span-2">
                <input
                  className={inputClass}
                  placeholder="House number and street name"
                  autoComplete="address-line1"
                  value={billing.address_line1}
                  onChange={(e) => updateBilling('address_line1', e.target.value)}
                />
              </Field>
              <input
                className={`${inputClass} sm:col-span-2`}
                aria-label="Apartment, suite, unit, etc. (optional)"
                placeholder="Apartment, suite, unit, etc. (optional)"
                autoComplete="address-line2"
                value={billing.address_line2}
                onChange={(e) => updateBilling('address_line2', e.target.value)}
              />
              <Field label="Town / City" required className="sm:col-span-2">
                <input
                  className={inputClass}
                  autoComplete="address-level2"
                  value={billing.city}
                  onChange={(e) => updateBilling('city', e.target.value)}
                />
              </Field>
              <Field label={isUS ? 'State' : 'State / Province'} required>
                {isUS ? (
                  <select
                    className={inputClass}
                    autoComplete="address-level1"
                    value={billing.state}
                    onChange={(e) => updateBilling('state', e.target.value)}
                  >
                    <option value="">Select a state…</option>
                    {US_STATES.map((s) => (
                      <option key={s.code} value={s.code}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    className={inputClass}
                    autoComplete="address-level1"
                    value={billing.state}
                    onChange={(e) => updateBilling('state', e.target.value)}
                  />
                )}
              </Field>
              <Field label={isUS ? 'ZIP Code' : 'Postal code'} required>
                <input
                  className={inputClass}
                  autoComplete="postal-code"
                  value={billing.postal_code}
                  onChange={(e) => updateBilling('postal_code', e.target.value)}
                />
              </Field>
              <Field label="Phone" required>
                <input
                  type="tel"
                  className={inputClass}
                  autoComplete="tel"
                  value={billing.phone}
                  onChange={(e) => updateBilling('phone', e.target.value)}
                />
              </Field>
              <Field label="Email address" required>
                <input
                  type="email"
                  className={inputClass}
                  autoComplete="email"
                  value={billing.email}
                  onChange={(e) => updateBilling('email', e.target.value)}
                />
              </Field>
            </div>
          </section>

          <section>
            {!isService && <h2 className={sectionHeadingClass}>Rider Information</h2>}
            {riders.map((r, i) => (
              <div key={i} className="mb-4">
                <p className="font-bold">Rider {i + 1}:</p>
                <p>Name: {r.name}</p>
                {r.email && <p>Email: {r.email}</p>}
                {r.phone && <p>Phone: {r.phone}</p>}
              </div>
            ))}
            {checkoutMessage && (
              <div className="border-2 border-brand-gold rounded p-5 mt-6" role="note" aria-label="Checkout message">
                <p className="font-display font-extrabold text-2xl text-brand-gold whitespace-pre-line break-words">{checkoutMessage}</p>
              </div>
            )}
          </section>

          <section>
            <h2 className={sectionHeadingClass}>Additional information</h2>
            <Field label="Order notes (optional)">
              <textarea
                className={inputClass}
                rows={4}
                placeholder={
                  isService
                    ? `Notes about your order, e.g. what you have in mind for your ${details?.title ?? 'order'}.`
                    : 'Notes about your order, e.g. anything your coach should know.'
                }
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </Field>
          </section>
        </div>

        <aside className="border-2 border-brand-gold rounded-2xl p-6 min-w-0">
          <h2 className="text-2xl mb-4">Your order</h2>
          <div className="flex justify-between font-bold pb-3 border-b border-white/15">
            <span>{cart.item?.kind === 'package' ? 'Package' : isService ? 'Service' : 'Lesson'}</span>
            <span>Subtotal</span>
          </div>
          <div className="flex justify-between gap-4 py-4 border-b border-white/15">
            <div className="flex gap-3 min-w-0">
              {logo && <img src={logo} alt="" className="w-14 h-14 object-contain rounded shrink-0" />}
              <div className="text-sm min-w-0">
                <BookingSummary details={details} compact />
              </div>
            </div>
            <span className="shrink-0">{price}</span>
          </div>
          <div className="flex justify-between py-3 border-b border-white/15">
            <span>Subtotal</span>
            <span>{price}</span>
          </div>
          {coupon && (
            <div className="flex justify-between items-start gap-4 py-3 border-b border-white/15">
              <span>
                Coupon: <strong>{coupon.code}</strong>
                <span className="block text-sm text-brand-cream-muted">{coupon.description}</span>
                <button
                  type="button"
                  className="text-sm underline text-brand-cream-muted hover:text-brand-gold"
                  onClick={() => setCoupon(undefined)}
                  disabled={submitting}
                >
                  Remove
                </button>
              </span>
              <span className="shrink-0">−{formatMoney(coupon.discount_cents)}</span>
            </div>
          )}
          {!free &&
            (fees?.fees ?? []).map((fee) => (
              <div key={fee.name} className="flex justify-between gap-4 py-3 border-b border-white/15">
                <span>{fee.name}</span>
                <span className="shrink-0">{formatMoney(fee.amount_cents)}</span>
              </div>
            ))}
          {cardFees.map((fee) => (
              <div key={fee.name} className="flex justify-between gap-4 py-3 border-b border-white/15">
                <span>
                  {fee.name}
                  <span className="block text-sm text-brand-cream-muted">
                    {!fee.skips_debit
                      ? 'Added when you pay by card.'
                      : fundingKnown
                        ? 'Added because this is a credit card.'
                        : "Added when you pay by credit card. Debit and prepaid cards aren't charged it."}
                  </span>
                </span>
                <span className="shrink-0">{formatMoney(fee.amount_cents)}</span>
              </div>
            ))}
          <div className="flex justify-between items-start gap-4 py-3 border-b border-white/15 font-bold text-lg">
            <span>Total</span>
            <span className="text-right">
              {cardFees.length > 0 && totalCents !== undefined
                ? formatMoney(totalCents + cardFees.reduce((sum, f) => sum + f.amount_cents, 0))
                : total}
              {!fundingKnown && cardFees.some((f) => f.skips_debit) && totalCents !== undefined && (
                <span className="block text-sm font-normal text-brand-cream-muted">
                  {formatMoney(totalCents + cardFees.filter((f) => !f.skips_debit).reduce((sum, f) => sum + f.amount_cents, 0))}{' '}
                  with a debit or prepaid card
                </span>
              )}
            </span>
          </div>

          {!coupon && (
            <div className="py-4 border-b border-white/15">
              <label htmlFor="coupon-code" className="text-sm font-bold block mb-1">
                Coupon code
              </label>
              <div className="flex gap-2">
                <input
                  id="coupon-code"
                  className={inputClass}
                  autoComplete="off"
                  value={couponInput}
                  onChange={(e) => {
                    setCouponInput(e.target.value);
                    setCouponError(undefined);
                  }}
                  onKeyDown={(e) => {
                    // Enter applies the code rather than placing the order.
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      applyCoupon();
                    }
                  }}
                />
                <button
                  type="button"
                  className="px-4 rounded border border-brand-gold text-brand-gold hover:bg-brand-gold hover:text-brand-black disabled:opacity-50"
                  onClick={applyCoupon}
                  disabled={applyingCoupon || !couponInput.trim()}
                >
                  {applyingCoupon ? 'Applying…' : 'Apply'}
                </button>
              </div>
              {couponError && (
                <p className="text-red-400 text-sm mt-2" role="alert">
                  {couponError}
                </p>
              )}
            </div>
          )}

          <RestrictedNotice details={details} />

          {free && (
            <p className="py-5 text-sm" role="status">
              Your coupon covers the whole order, so there's nothing to pay.
            </p>
          )}

          <fieldset className={`py-5 space-y-3 ${free ? 'hidden' : ''}`} disabled={free}>
            <legend className="sr-only">Payment method</legend>
            {noPaymentMethod && (
              <p className="text-sm" role="alert">
                Online payment isn't available for this {isService ? 'order' : 'lesson'} yet. Please contact us
                {contactEmail && (
                  <>
                    {' '}at{' '}
                    <a href={`mailto:${contactEmail}`} className="underline text-brand-gold">
                      {contactEmail}
                    </a>
                  </>
                )}{' '}
                {isService ? 'to order.' : 'to book.'}
              </p>
            )}
            {card && (
              <label className="flex items-center gap-2 font-bold">
                <input
                  type="radio"
                  name="payment-method"
                  checked={paymentMethod === 'card'}
                  onChange={() => setPaymentMethod('card')}
                />
                Card
              </label>
            )}
            {card && paymentMethod === 'card' && (
              <div className="bg-white/5 rounded p-4 space-y-3 text-sm">
                <p>Pay with a credit or debit card via {card.type === 'stripe' ? 'Stripe' : 'Authorize.net'}.</p>
                {organizationName && (
                  <p className="text-brand-cream-muted">
                    You will see a payment to <strong>{organizationName}</strong> on your statement.
                  </p>
                )}
                {cardTestMode && (
                  <div>
                    <p className="font-bold">TEST MODE ENABLED</p>
                    <p className="text-brand-cream-muted">
                      {card.type === 'stripe'
                        ? 'Use card number 4242 4242 4242 4242 with any future expiration date and any CVC.'
                        : // The BIN lookup (supabase/functions/_shared/binLookup.ts)
                          // reads these two as credit and debit, so a fee for
                          // credit cards only can be tried both ways.
                          'Use card number 5424000000000015 (a credit card) or 4111111111111111 (a debit card) with any CVC and a valid expiration date.'}
                    </p>
                  </div>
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
              </div>
            )}

            {checkAllowed && (
              <>
                <label className="flex items-center gap-2 font-bold">
                  <input
                    type="radio"
                    name="payment-method"
                    checked={paymentMethod === 'check'}
                    onChange={() => setPaymentMethod('check')}
                  />
                  Check payments
                </label>
                {paymentMethod === 'check' && (
                  <div className="bg-white/5 rounded p-4 text-sm">
                    <p>
                      Your lesson will be booked now, and your order stays marked unpaid until your check
                      is received
                      {organizationName ? <> — please make it payable to <strong>{organizationName}</strong></> : null}.
                    </p>
                  </div>
                )}
              </>
            )}
          </fieldset>

          <p className="text-sm text-brand-cream-muted mb-4">
            Your personal data will be used to process your order, support your experience throughout
            this website, and for other purposes described in our{' '}
            {privacyPage ? (
              <Link to={pageLink(privacyPage.slug)} target="_blank" className="underline hover:text-brand-gold">
                privacy policy
              </Link>
            ) : (
              'privacy policy'
            )}
            .
          </p>

          {agreePages.length > 0 && (
            <label className="flex items-start gap-2 text-sm font-bold mb-4">
              <input
                type="checkbox"
                className="mt-1"
                checked={termsAccepted}
                onChange={(e) => setTermsAccepted(e.target.checked)}
              />
              <span>
                I have read and agree to the{' '}
                {agreePages.map((page, i) => (
                  <span key={page.slug}>
                    {i > 0 && (i === agreePages.length - 1 ? ' and ' : ', ')}
                    <Link to={pageLink(page.slug)} target="_blank" className="underline text-brand-gold">
                      {page.form_name}
                    </Link>
                  </span>
                ))}
                <span className="text-brand-gold"> *</span>
              </span>
            </label>
          )}

          {error && (
            <p className="text-red-400 text-sm mb-4" role="alert">
              {error}
            </p>
          )}

          <button
            type="submit"
            className="w-full px-4 py-3 rounded bg-brand-gold text-brand-black font-display font-extrabold text-lg hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed"
            disabled={
              submitting ||
              (free
                ? false
                : !totalCents ||
                  fees === undefined ||
                  payments === undefined ||
                  (paymentMethod === 'card' ? !card : !checkAllowed))
            }
          >
            {submitting ? 'Processing…' : 'Place order'}
          </button>
        </aside>
      </div>
    </form>
    </CheckoutFrame>
  );
}

// A service that isn't scheduled skips the booking's own steps.
function CheckoutFrame({
  service,
  onStepClick,
  children,
}: {
  service: boolean;
  onStepClick: (step: WizardStepKey) => void;
  children: ReactNode;
}) {
  return (
    <BookingWizard current="checkout" onStepClick={onStepClick} scheduled={!service}>
      {children}
    </BookingWizard>
  );
}
