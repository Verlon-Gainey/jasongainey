import { Link } from 'react-router-dom';

export interface OrderFormsSummary {
  complete: boolean;
  riders_total: number;
  riders_complete: number;
  /** Riders who answered an approve/decline form with decline. */
  declined: number;
  /** Which forms they declined, by name. */
  declined_forms: string[];
}

// An order's overall required-forms badge: green when every rider has signed
// every form, red when any are missing. An amber stripe and asterisk mark an
// order where a rider answered an approve/decline form (such as the Social
// Media Consent) with decline — completed, but not approved. Links to the order's Forms Status breakdown.
// Used on the Orders page and the dashboards' upcoming lessons.
export default function FormsBadge({ orderNumber, forms }: { orderNumber: number; forms: OrderFormsSummary }) {
  const label = forms.complete
    ? 'Forms complete'
    : forms.riders_total === 0
      ? 'Forms needed · no riders yet'
      : `Forms needed · ${forms.riders_complete} of ${forms.riders_total} riders done`;
  const declinedNote =
    forms.declined > 0
      ? `${forms.declined} ${forms.declined === 1 ? 'rider' : 'riders'} declined ${forms.declined_forms.join(' or ') || 'a form'}`
      : null;

  return (
    <Link
      to={`/forms-status?order=${orderNumber}`}
      aria-label={declinedNote ? `${label}. ${declinedNote}.` : label}
      title={declinedNote ? `${declinedNote} — see each rider's forms` : "See each rider's forms"}
      className={`rounded px-2 py-0.5 text-xs font-medium text-white hover:underline ${
        forms.complete ? 'bg-green-700/80' : 'bg-red-700/80'
      } ${declinedNote ? 'border-l-4 border-amber-400' : ''}`}
    >
      {label}
      {declinedNote && (
        <span className="text-amber-300 font-bold" aria-hidden="true">
          {' '}*
        </span>
      )}
    </Link>
  );
}
