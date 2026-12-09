// Loads Stripe.js via a plain <script> tag — same approach as
// acceptJs.ts for Authorize.net, rather than adding @stripe/stripe-js as
// an npm dependency, to keep both payment integrations consistent.

declare global {
  interface Window {
    Stripe?: (publishableKey: string) => StripeInstance;
  }
}

export interface StripeBillingDetails {
  name?: string;
  email?: string;
  phone?: string;
  address?: {
    line1?: string;
    line2?: string;
    city?: string;
    state?: string;
    postal_code?: string;
    country?: string; // two-letter ISO code
  };
}

export interface StripeInstance {
  elements: () => StripeElements;
  createPaymentMethod: (options: {
    type: 'card';
    card: unknown;
    billing_details?: StripeBillingDetails;
  }) => Promise<{ paymentMethod?: { id: string }; error?: { message: string } }>;
  confirmCardPayment: (
    clientSecret: string,
    options: { payment_method: string | { card: unknown; billing_details?: StripeBillingDetails } },
  ) => Promise<{ paymentIntent?: { id: string }; error?: { message: string } }>;
}

interface StripeElements {
  create: (type: 'card') => StripeCardElement;
}

interface StripeCardElement {
  mount: (domElement: HTMLElement) => void;
  unmount: () => void;
}

let loadPromise: Promise<void> | null = null;

export function loadStripeJs(): Promise<void> {
  if (typeof window !== 'undefined' && window.Stripe) return Promise.resolve();
  if (loadPromise) return loadPromise;

  loadPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://js.stripe.com/v3/';
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Failed to load Stripe.js'));
    document.head.appendChild(script);
  });

  return loadPromise;
}
