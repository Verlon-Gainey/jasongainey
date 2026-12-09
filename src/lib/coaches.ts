import { useEffect, useState } from 'react';
import { supabase } from './supabaseClient';

// The providers the public site introduces: every active provider of an
// active organization who holds a provider type (site_providers, migration
// 20261205134510). Each gets a card, an entry in their type's menu, and a
// page of its own for each type they hold, at /<type segment>/<slug>
// (migration a_page_per_provider_type); path is their first type's.
//
// Admins add providers and switch them on and off on the Organizations &
// Providers page. Each provider's page is a website page (migration
// default_site), written on the Pages screen; the cards show its summary.
export interface SiteCoach {
  id: string;
  name: string;
  slug: string;
  /** Whose required forms their riders sign (the Forms menu links to them). */
  organization_id: string | null;
  /** The provider types they hold. */
  type_ids: string[];
  /** Their first type's public address. */
  path: string;
  /** A page per type they hold, in type order. */
  pages: ProviderTypePage[];
}

/** One of a provider's pages: the one for one of their types. */
export interface ProviderTypePage {
  type_id: string;
  /** The record it is provided through, in that type's organization. */
  provider_id: string;
  path: string;
}

/** A provider's address as one of their types: that type's page, or else their first. */
export function pathAs(provider: Pick<SiteCoach, 'path' | 'pages'>, typeId: string | null | undefined): string {
  return (typeId && provider.pages?.find((p) => p.type_id === typeId)?.path) || provider.path;
}

// Coaches in name order.
function siteOrder(coaches: SiteCoach[]) {
  return [...coaches].sort((a, b) => a.name.localeCompare(b.name));
}

// Cached at module level: the header, mobile menu, footer and page all ask,
// and one read per page load is enough.
let pending: Promise<SiteCoach[]> | undefined;

function fetchSiteCoaches(): Promise<SiteCoach[]> {
  pending ??= Promise.resolve(supabase.rpc('site_providers')).then(
    ({ data, error }) => (error ? [] : siteOrder((data as SiteCoach[] | null) ?? [])),
    () => [],
  );
  return pending;
}

/** A provider type, as the public site needs it (provider_types). */
export interface ProviderType {
  id: string;
  name: string;
  name_plural: string;
  slug: string;
}

let pendingTypes: Promise<ProviderType[]> | undefined;

/** Every provider type, in order; undefined until it arrives. */
export function useProviderTypes(): ProviderType[] | undefined {
  const [types, setTypes] = useState<ProviderType[]>();
  useEffect(() => {
    let active = true;
    pendingTypes ??= Promise.resolve(
      supabase.from('provider_types').select('id, name, name_plural, slug').order('sort_order').order('created_at'),
    ).then(
      ({ data, error }) => (error ? [] : (data ?? [])),
      () => [],
    );
    pendingTypes.then((value) => {
      if (active) setTypes(value);
    });
    return () => {
      active = false;
    };
  }, []);
  return types;
}

/** Undefined until the list arrives, so callers can wait rather than flash an empty one. */
export function useSiteCoaches(): SiteCoach[] | undefined {
  const [coaches, setCoaches] = useState<SiteCoach[]>();

  useEffect(() => {
    let active = true;
    fetchSiteCoaches().then((value) => {
      if (active) setCoaches(value);
    });
    return () => {
      active = false;
    };
  }, []);

  return coaches;
}
