import { useState } from 'react';

export interface Identity {
  name: string;
  email: string;
}

/**
 * Two records that look like one person, and the decision that makes them
 * one — including which of the two is the correct one to keep.
 *
 * The signature is offered first because it is usually the right one: a rider
 * fills in their own waiver, so the name and address on it are their own,
 * while the rider line on a booking was typed by whoever did the booking — a
 * parent, or somebody organising a group — and that is where a spelling or an
 * address tends to go wrong. Usually is not always, and the person looking at
 * the two can see which is which, so it is offered as a choice with a reason
 * rather than applied as a rule.
 *
 * Whichever is kept becomes the record's own name and address. The other
 * still resolves to it, so nothing signed or booked under it is lost.
 */
export default function SamePersonChoice({
  signed,
  listed,
  reason,
  onMerge,
  busy,
}: {
  /** The identity that signed the form. */
  signed: Identity;
  /** The identity as it appears on the booking. */
  listed: Identity;
  /** Recorded against the merge, saying where the decision was made. */
  reason: string;
  onMerge: (keep: Identity, merge: Identity, reason: string) => Promise<void>;
  busy?: boolean;
}) {
  const [working, setWorking] = useState(false);
  const disabled = busy || working;

  // Only the part that actually differs is worth reading: showing a name
  // twice when only the address differs makes the choice harder to see, and
  // this is exactly the moment to be looking at the difference.
  const namesDiffer = signed.name.trim().toLowerCase() !== listed.name.trim().toLowerCase();
  const label = (identity: Identity) => (namesDiffer ? `${identity.name} <${identity.email}>` : identity.email);

  async function choose(keep: Identity, merge: Identity) {
    const ok = window.confirm(
      `Keep ${keep.name} <${keep.email}> and merge ${merge.name} <${merge.email}> into it?\n\n` +
        `The record will be known as ${keep.name} <${keep.email}>. The other still finds them, so ` +
        'nothing signed or booked under it is lost, and their forms count from now on.',
    );
    if (!ok) return;
    setWorking(true);
    try {
      await onMerge(keep, merge, reason);
    } finally {
      setWorking(false);
    }
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
      <span className="text-gray-400">Same person — keep</span>
      <button
        type="button"
        className="text-brand-gold hover:underline disabled:opacity-50"
        disabled={disabled}
        onClick={() => choose(signed, listed)}
        title="They entered this themselves when they signed, so it is usually the correct one."
      >
        {label(signed)}
      </button>
      <span className="text-gray-500">or</span>
      <button
        type="button"
        className="text-brand-gold hover:underline disabled:opacity-50"
        disabled={disabled}
        onClick={() => choose(listed, signed)}
        title="As entered on the booking, which may have been typed by somebody else."
      >
        {label(listed)}
      </button>
    </span>
  );
}
