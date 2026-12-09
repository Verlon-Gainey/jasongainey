// Loads Authorize.net's Accept.js and wraps its tokenization call in a
// Promise. Card data is handed to Accept.js directly and never sent to our
// own server — only the resulting opaque token (dataDescriptor/dataValue)
// goes to the authnet-charge Edge Function. Confirmed as the integration
// mode already in production use (see docs/schema-design.md).
//
// The environment, API login ID and public client key are the charging
// organization's own (organization_payment_methods, migration 0019), so the
// token is always created for the same Authorize.net account that charges it.

declare global {
  interface Window {
    Accept: {
      dispatchData: (secureData: unknown, callback: (response: AcceptJsResponse) => void) => void;
    };
  }
}

interface AcceptJsResponse {
  messages: { resultCode: 'Ok' | 'Error'; message: Array<{ code: string; text: string }> };
  opaqueData: { dataDescriptor: string; dataValue: string };
}

export type AuthnetEnvironment = 'sandbox' | 'production';

export interface AuthnetPublicKeys {
  apiLoginId: string;
  clientKey: string;
}

// The sandbox and production scripts are NOT interchangeable; a sandbox
// token is rejected by the production charge endpoint and vice versa.
const SCRIPT_URLS: Record<AuthnetEnvironment, string> = {
  sandbox: 'https://jstest.authorize.net/v1/Accept.js',
  production: 'https://js.authorize.net/v1/Accept.js',
};

let loaded: { environment: AuthnetEnvironment; promise: Promise<void> } | null = null;

export function loadAcceptJs(environment: AuthnetEnvironment): Promise<void> {
  if (loaded?.environment === environment) return loaded.promise;

  const promise = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = SCRIPT_URLS[environment];
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Failed to load Accept.js'));
    document.head.appendChild(script);
  });
  loaded = { environment, promise };
  return promise;
}

export interface CardData {
  cardNumber: string;
  month: string; // "MM"
  year: string; // "YYYY"
  cardCode: string;
}

export function tokenizeCard(
  card: CardData,
  keys: AuthnetPublicKeys,
): Promise<{ dataDescriptor: string; dataValue: string }> {
  return new Promise((resolve, reject) => {
    const secureData = {
      authData: { clientKey: keys.clientKey, apiLoginID: keys.apiLoginId },
      cardData: card,
    };

    window.Accept.dispatchData(secureData, (response) => {
      if (response.messages.resultCode === 'Error') {
        reject(new Error(response.messages.message[0]?.text ?? 'Card validation failed'));
      } else {
        resolve(response.opaqueData);
      }
    });
  });
}
