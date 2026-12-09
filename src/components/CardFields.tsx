import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { AuthnetEnvironment, loadAcceptJs, tokenizeCard } from '../lib/acceptJs';

export interface CardFieldsHandle {
  tokenize: () => Promise<{ dataDescriptor: string; dataValue: string }>;
  // The card's BIN: its first 8 digits, once that many are typed in.
  bin: () => string | null;
}

// The first 8 digits — never more. A BIN alone isn't cardholder data; it says
// whether the card is credit, debit or prepaid (supabase/functions/_shared/binLookup.ts),
// which Authorize.net doesn't, for the card fees that skip debit cards.
function binOf(cardNumber: string): string | null {
  const digits = cardNumber.replace(/\D/g, '');
  return digits.length >= 8 ? digits.slice(0, 8) : null;
}

/**
 * Card number/expiry/CVC inputs, tokenized via Accept.js on demand through
 * the exposed `tokenize()` handle. Field values live only in this
 * component's local state and are never sent anywhere except directly to
 * Authorize.net's own script — the parent form only ever receives back the
 * opaque token, never raw card data — and, through `bin()` and `onBinChange`,
 * the card's first 8 digits.
 *
 * Uses the charging organization's own Authorize.net environment and public
 * keys (see lib/paymentMethods.ts).
 */
interface Props {
  environment: AuthnetEnvironment;
  apiLoginId: string;
  clientKey: string;
  // Called when the card's BIN changes: its first 8 digits, or null.
  onBinChange?: (bin: string | null) => void;
}

const CardFields = forwardRef<CardFieldsHandle, Props>(({ environment, apiLoginId, clientKey, onBinChange }, ref) => {
  const [cardNumber, setCardNumber] = useState('');
  const [month, setMonth] = useState('');
  const [year, setYear] = useState('');
  const [cardCode, setCardCode] = useState('');
  const [ready, setReady] = useState(false);

  const bin = binOf(cardNumber);
  const reportedBin = useRef<string | null>(null);
  useEffect(() => {
    if (bin === reportedBin.current) return;
    reportedBin.current = bin;
    onBinChange?.(bin);
  }, [bin, onBinChange]);

  useEffect(() => {
    loadAcceptJs(environment)
      .then(() => setReady(true))
      .catch(() => setReady(false));
  }, [environment]);

  useImperativeHandle(ref, () => ({
    tokenize: () => tokenizeCard({ cardNumber, month, year, cardCode }, { apiLoginId, clientKey }),
    bin: () => bin,
  }));

  return (
    <div className="grid gap-3">
      <input
        className="border rounded px-3 py-2"
        placeholder="Card number"
        inputMode="numeric"
        value={cardNumber}
        onChange={(e) => setCardNumber(e.target.value)}
      />
      <div className="grid grid-cols-3 gap-3">
        <input
          className="border rounded px-3 py-2"
          placeholder="MM"
          inputMode="numeric"
          maxLength={2}
          value={month}
          onChange={(e) => setMonth(e.target.value)}
        />
        <input
          className="border rounded px-3 py-2"
          placeholder="YYYY"
          inputMode="numeric"
          maxLength={4}
          value={year}
          onChange={(e) => setYear(e.target.value)}
        />
        <input
          className="border rounded px-3 py-2"
          placeholder="CVC"
          inputMode="numeric"
          maxLength={4}
          value={cardCode}
          onChange={(e) => setCardCode(e.target.value)}
        />
      </div>
      {!ready && <p className="text-xs text-gray-400">Loading secure payment form…</p>}
    </div>
  );
});

CardFields.displayName = 'CardFields';
export default CardFields;
