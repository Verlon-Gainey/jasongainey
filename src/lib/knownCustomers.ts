import { useEffect, useState } from 'react';
import { callAdmin } from './adminApi';

// The customers a provider or admin can pick from wherever the dashboard asks
// who a customer is (New Invoice, riders, access lists, coupons). They are the
// people the Customers page lists, scoped to the login's organization, from
// manage-invoices' customers action. A new customer can always be typed in.

export interface KnownCustomer {
  name: string;
  email: string;
  phone: string | null;
}

export const customerLabel = (c: KnownCustomer) => `${c.name} <${c.email}>`;

export const findCustomerByEmail = (customers: KnownCustomer[], email: string) => {
  const wanted = email.trim().toLowerCase();
  return wanted ? customers.find((c) => c.email.toLowerCase() === wanted) : undefined;
};

/** The list, or empty until it loads. Without it the fields still take a
 *  typed customer, so a failure isn't worth stopping the page for. A site
 *  admin's page that is about one organization passes it; a provider always
 *  gets their own organization's customers. */
export function useKnownCustomers(organizationId?: string | null) {
  const [customers, setCustomers] = useState<KnownCustomer[]>([]);
  useEffect(() => {
    let live = true;
    callAdmin<{ customers: KnownCustomer[] }>('manage-invoices', {
      action: 'customers',
      organization_id: organizationId ?? null,
    })
      .then((loaded) => live && setCustomers(loaded.customers))
      .catch(() => live && setCustomers([]));
    return () => {
      live = false;
    };
  }, [organizationId]);
  return customers;
}
