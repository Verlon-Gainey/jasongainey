import { useCallback, useEffect, useState } from 'react';
import { callAdmin } from './adminApi';

export interface CatalogOrganization {
  id: string;
  name: string;
}

export interface CatalogLesson {
  id: string;
  name: string;
  category: string | null;
  // Booked for a time, like a lesson; only these go in packages.
  scheduled: boolean;
  // Each organization sets its own price (Service Pricing); otherwise the
  // service has one price, set on Services.
  per_organization_pricing: boolean;
  duration_minutes: number;
  max_riders: number;
  default_price_cents: number;
  active: boolean;
  offerings: { organization_id: string; price_cents: number; offered: boolean }[];
}

export interface CatalogPackage {
  id: string;
  organization_id: string;
  name: string;
  description: string | null;
  price_cents: number;
  active: boolean;
  restricted: boolean; // invitation only: hidden unless the customer is granted it
  access: { name: string; email: string; note: string }[];
  purchase_count: number; // completed or pending purchases
  deletable: boolean; // never checked out, not even a failed checkout
  services: { service_id: string; quantity: number; min_at_checkout: number }[];
}

export interface PackagePurchase {
  purchase_id: string;
  package_id: string;
  status: 'pending' | 'active' | 'refunded';
  buyer_name: string | null;
  buyer_email: string | null;
  order_number: number | null;
  purchased_at: string | null;
  expires_at: string | null;
  expired: boolean;
  price_cents: number;
  refunded_amount_cents: number | null;
  refunded_at: string | null;
  refund_note: string | null;
  credits: { service_name: string; quantity: number; used: number; remaining: number }[];
}

export interface OrganizationCatalog {
  organizations: CatalogOrganization[];
  lessons: CatalogLesson[];
  packages: CatalogPackage[];
  purchases: PackagePurchase[];
}

// The organizations the signed-in org admin manages (every one for site
// admins), with every service, each organization's
// offerings and its packages — from manage-organization. Shared by Service
// Pricing, Packages and Check Payments.
export function useOrganizationCatalog() {
  const [data, setData] = useState<OrganizationCatalog>();
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    try {
      setData(await callAdmin<OrganizationCatalog>('manage-organization', { action: 'list' }));
      setError(undefined);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  return { data, error, reload: load };
}

// The services an organization offers, with its price; only scheduled ones
// (lessons) when it's for a package.
export function offeredLessons(catalog: OrganizationCatalog, organizationId: string, scheduledOnly = false) {
  return catalog.lessons
    .filter((lesson) => !scheduledOnly || lesson.scheduled)
    .map((lesson) => ({ lesson, offering: lesson.offerings.find((o) => o.organization_id === organizationId && o.offered) }))
    .filter((x) => x.offering)
    .map(({ lesson, offering }) => ({ ...lesson, price_cents: offering!.price_cents }));
}
