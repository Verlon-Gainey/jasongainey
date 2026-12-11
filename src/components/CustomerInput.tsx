import { InputHTMLAttributes, useId } from 'react';
import { customerLabel, KnownCustomer } from '../lib/knownCustomers';

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'list' | 'type'> & {
  /** Which half of the customer this field holds. */
  field: 'name' | 'email';
  customers: KnownCustomer[];
  value: string;
  /** Typed text that isn't a pick. */
  onChange: (value: string) => void;
  /** An existing customer was chosen: fill in the rest from them. */
  onPick: (customer: KnownCustomer) => void;
};

/**
 * A customer's name or email that suggests existing customers as it is
 * typed, or takes a new one. Picking a suggestion calls onPick so the page
 * can fill the other fields; anything else is typed as is.
 */
export default function CustomerInput({ field, customers, value, onChange, onPick, placeholder, ...rest }: Props) {
  const listId = useId();

  function change(next: string) {
    const picked =
      field === 'name'
        ? customers.find((c) => customerLabel(c) === next)
        : customers.find((c) => c.email === next);
    if (picked) onPick(picked);
    else onChange(next);
  }

  return (
    <>
      <input
        {...rest}
        type={field === 'email' ? 'email' : 'text'}
        list={customers.length ? listId : undefined}
        autoComplete="off"
        placeholder={placeholder ?? (customers.length && field === 'name' ? 'Pick a customer or type a new one' : undefined)}
        value={value}
        onChange={(e) => change(e.target.value)}
      />
      {customers.length > 0 && (
        <datalist id={listId}>
          {customers.map((c) =>
            field === 'name' ? (
              <option key={c.email} value={customerLabel(c)} />
            ) : (
              <option key={c.email} value={c.email} label={c.name} />
            ),
          )}
        </datalist>
      )}
    </>
  );
}
