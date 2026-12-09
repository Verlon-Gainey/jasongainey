import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { loadStripeJs, StripeBillingDetails, StripeInstance } from '../lib/stripeJs';

export interface StripeCardFieldsHandle {
  /**
   * Turns the card into a Stripe PaymentMethod, directly against Stripe's
   * own servers, and returns its id. The server reads the card's funding
   * (credit, debit or prepaid) from it to price any card fee before the
   * PaymentIntent is made. Billing details are attached to it.
   */
  createPaymentMethod: (billingDetails?: StripeBillingDetails) => Promise<string>;
  /**
   * Confirms payment against Stripe using the clientSecret from
   * stripe-create-payment-intent: with the PaymentMethod made above (its
   * id), or straight from the card fields, attaching any billing details.
   * Same as Accept.js, our backend never sees raw card data.
   */
  confirmPayment: (
    clientSecret: string,
    paymentMethod?: string | StripeBillingDetails,
  ) => Promise<{ paymentIntentId: string }>;
}

interface Props {
  publishableKey: string;
}

const StripeCardFields = forwardRef<StripeCardFieldsHandle, Props>(({ publishableKey }, ref) => {
  const mountRef = useRef<HTMLDivElement>(null);
  const stripeRef = useRef<StripeInstance | null>(null);
  const cardRef = useRef<{ unmount: () => void } | null>(null);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState<string>();

  useEffect(() => {
    let cancelled = false;

    loadStripeJs()
      .then(() => {
        if (cancelled || !mountRef.current) return;
        // Safe to assert non-null here: loadStripeJs() having resolved
        // means the script is loaded and window.Stripe is genuinely
        // defined, even though its declared type includes `undefined`
        // (correctly, since it isn't defined before the script loads).
        const stripe = window.Stripe!(publishableKey);
        stripeRef.current = stripe;
        const elements = stripe.elements();
        const card = elements.create('card');
        card.mount(mountRef.current);
        cardRef.current = card;
        setReady(true);
      })
      .catch(() => setLoadError('Failed to load the payment form'));

    return () => {
      cancelled = true;
      cardRef.current?.unmount();
    };
  }, [publishableKey]);

  useImperativeHandle(ref, () => ({
    createPaymentMethod: async (billingDetails?: StripeBillingDetails) => {
      const stripe = stripeRef.current;
      if (!stripe || !cardRef.current) throw new Error('Payment form is not ready yet');
      const { paymentMethod, error } = await stripe.createPaymentMethod({
        type: 'card',
        card: cardRef.current,
        ...(billingDetails ? { billing_details: billingDetails } : {}),
      });
      if (error) throw new Error(error.message);
      if (!paymentMethod) throw new Error("The card couldn't be read");
      return paymentMethod.id;
    },
    confirmPayment: async (clientSecret: string, paymentMethod?: string | StripeBillingDetails) => {
      const stripe = stripeRef.current;
      if (!stripe || !cardRef.current) throw new Error('Payment form is not ready yet');
      const { paymentIntent, error } = await stripe.confirmCardPayment(clientSecret, {
        payment_method:
          typeof paymentMethod === 'string'
            ? paymentMethod
            : { card: cardRef.current, ...(paymentMethod ? { billing_details: paymentMethod } : {}) },
      });
      if (error) throw new Error(error.message);
      if (!paymentIntent) throw new Error('Payment did not complete');
      return { paymentIntentId: paymentIntent.id };
    },
  }));

  return (
    <div>
      <div ref={mountRef} className="border rounded px-3 py-3 bg-white" />
      {!ready && !loadError && (
        <p className="text-xs text-gray-400 mt-1">Loading secure payment form…</p>
      )}
      {loadError && <p className="text-xs text-red-600 mt-1">{loadError}</p>}
    </div>
  );
});

StripeCardFields.displayName = 'StripeCardFields';
export default StripeCardFields;
