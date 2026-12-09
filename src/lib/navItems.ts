import { useEffect, useState } from 'react';
import { pathAs, useSiteCoaches, type ProviderType, type SiteCoach } from './coaches';
import { fetchCurrentFormTexts, type CurrentFormText } from './formText';
import { supabase } from './supabaseClient';

export interface NavLink {
  label: string;
  to: string;
}

// A menu entry that opens a further list rather than going anywhere itself.
export interface NavGroup {
  label: string;
  items: NavLink[];
}

export type NavItem = NavLink | NavGroup;

export const isNavGroup = (item: NavItem): item is NavGroup => 'items' in item;


// Every provider on the site (lib/coaches.ts), for "providers' pages" menus.
// Empty until the list arrives.
export function useCoachesItems(): SiteCoach[] {
  return useSiteCoaches() ?? [];
}

// One "providers' pages" menu, however many providers there are. Naming a
// type, it lists that type's providers. Naming none, it cascades: each type
// (Coaches, Painters), then its providers, so somebody with two types is
// under both. Each link is the provider's page for that type: a coach who
// also paints opens their coach page from Coaches and their painter page
// from Painters.
// Empty — and so left out — when it has nobody to list.
export function providerPageLinks(
  providers: SiteCoach[],
  providerTypeId: string | null | undefined,
  types: ProviderType[],
): NavItem[] {
  const linksOf = (typeId: string) =>
    providers.filter((p) => p.type_ids.includes(typeId)).map((p) => ({ label: p.name, to: pathAs(p, typeId) }));
  if (providerTypeId) return linksOf(providerTypeId);
  return types.flatMap((type) => {
    const items = linksOf(type.id);
    return items.length > 0 ? [{ label: type.name_plural, items }] : [];
  });
}


// "Required Forms" keeps the existing name/email prompt → status check →
// pick-a-form flow. Each form after it (the organization's own list, such as
// its Waiver and Consent) jumps directly into that form via ?form=...,
// skipping the status check, with name/email intentionally left blank rather
// than prefilled from anywhere. A form signed per order isn't listed: it is
// opened from the order's forms email, which names the order.
//
// Each organization has its own forms, written in its name (migration
// 20260926163921), so every link names one (?org=). With more than one coach
// on the site the menu cascades: first the coach, then the form, and the
// coach decides whose forms they are. With one coach there is nothing to
// choose, so the three links sit directly in the menu, as with Coaches.
function formsLinks(organizationId: string | null, forms: CurrentFormText[]): NavLink[] {
  const to = (form?: string) => {
    const params = new URLSearchParams();
    if (form) params.set('form', form);
    if (organizationId) params.set('org', organizationId);
    const query = params.toString();
    return `/required-forms${query ? `?${query}` : ''}`;
  };
  return [
    { label: 'Required Forms', to: to() },
    ...forms.filter((f) => f.validity !== 'per_order').map((f) => ({ label: f.form_name, to: to(f.slug) })),
  ];
}

// Each organization's forms of one placement, read once per page load: the
// header, mobile menu and footer all ask.
const formsByOrganization = new Map<string, Promise<CurrentFormText[]>>();

function formsOf(organizationId: string, placement: 'required' | 'page'): Promise<CurrentFormText[]> {
  const cacheKey = `${placement}:${organizationId}`;
  let pending = formsByOrganization.get(cacheKey);
  if (!pending) {
    pending = fetchCurrentFormTexts(organizationId, placement).catch(() => []);
    formsByOrganization.set(cacheKey, pending);
  }
  return pending;
}

// A menu built from each site coach's organization's forms: with one coach,
// the links themselves; with several, a list per coach, since every
// organization has its own.
function useOrganizationMenu(
  placement: 'required' | 'page',
  links: (organizationId: string | null, forms: CurrentFormText[]) => NavLink[],
): NavItem[] {
  const coaches = useSiteCoaches() ?? [];
  const organizationIds = [...new Set(coaches.map((c) => c.organization_id).filter((id): id is string => !!id))];
  const [forms, setForms] = useState<Record<string, CurrentFormText[]>>({});
  const key = organizationIds.join(',');

  useEffect(() => {
    let active = true;
    const ids = key ? key.split(',') : [];
    Promise.all(ids.map((id) => formsOf(id, placement).then((list) => [id, list] as const))).then((entries) => {
      if (active) setForms(Object.fromEntries(entries));
    });
    return () => {
      active = false;
    };
  }, [key, placement]);

  if (coaches.length > 1) {
    return coaches.map((coach) => ({
      label: coach.name,
      items: links(coach.organization_id, forms[coach.organization_id ?? ''] ?? []),
    }));
  }
  const organizationId = coaches[0]?.organization_id ?? null;
  return links(organizationId, forms[organizationId ?? ''] ?? []);
}

export function useFormsItems(): NavItem[] {
  return useOrganizationMenu('required', formsLinks);
}

// The Policies menu: each organization's website pages (placement 'page'),
// such as its Terms, Privacy and Cancellation policies, at their own
// addresses. ?org= names whose, except for the organization whose site this
// is, whose pages are the default.
function pageLinks(organizationId: string | null, pages: CurrentFormText[]): NavLink[] {
  return pages.map((p) => ({ label: p.form_name, to: `/${p.slug}${organizationId ? `?org=${encodeURIComponent(organizationId)}` : ''}` }));
}

export function usePagesItems(): NavItem[] {
  return useOrganizationMenu('page', pageLinks);
}

// The Organizations menu: an entry per organization with something to buy
// or a page of its own (site_organizations). An entry opens the
// organization's page (migration organization_landing_pages), or, while it
// has none, Buy Now with only its services (?organization=). Empty, so left
// out, while there are none.
interface SiteOrganization {
  id: string;
  name: string;
  page_slug: string | null;
}

let pendingOrganizations: Promise<NavLink[]> | undefined;

function loadOrganizationItems() {
  pendingOrganizations ??= Promise.resolve(supabase.rpc('site_organizations')).then(
    ({ data, error }) =>
      error
        ? []
        : ((data ?? []) as SiteOrganization[]).map((o) => ({
            label: o.name,
            to: o.page_slug ? `/${o.page_slug}` : `/booking?organization=${o.id}`,
          })),
    () => [],
  );
  return pendingOrganizations;
}

// Undefined until the list arrives.
export function useOrganizationItems(): NavLink[] | undefined {
  const [items, setItems] = useState<NavLink[]>();
  useEffect(() => {
    let active = true;
    loadOrganizationItems().then((value) => {
      if (active) setItems(value);
    });
    return () => {
      active = false;
    };
  }, []);
  return items;
}
