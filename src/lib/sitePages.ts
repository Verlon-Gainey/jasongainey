import { useEffect, useState } from 'react';
import { supabase } from './supabaseClient';
import { useHasEvents } from './events';
import { useProviderTypes } from './coaches';
import { bookingPath, type BookingPageKey } from './serviceCategories';
import {
  providerPageLinks,
  useCoachesItems,
  useFormsItems,
  usePagesItems,
  useOrganizationItems,
  isNavGroup,
  type NavItem,
  type NavLink,
} from './navItems';

// The website's pages and menus (migration site_pages), as the public site
// reads them: site_page() for a published page with its sections, and
// site_menus() for the header and footer. Both resolve their links to
// addresses already, leaving out links to pages that aren't published.

export type SectionKind = 'content' | 'navigation' | 'required_forms' | 'provider_cards' | 'document' | 'booking';

export interface MenuItemData {
  label: string;
  target: 'page' | 'route' | 'url' | 'booking' | 'group' | 'provider_pages' | 'required_forms' | 'document_pages' | 'events' | 'organizations';
  style: 'link' | 'button' | 'light';
  /** An arrow: left/up before the label, right/circle after it. */
  icon?: string | null;
  media_path: string | null;
  /** Resolved for page, route and url targets. */
  href: string | null;
  booking_page: string | null;
  /** A providers' pages list of one provider type only (null: every type). */
  provider_type_id?: string | null;
  /** A group's links. */
  items: MenuItemData[] | null;
}

export interface SectionData {
  id: string;
  kind: SectionKind;
  layout: string;
  title: string | null;
  body: string | null;
  media_path: string | null;
  media_alt: string | null;
  settings: Record<string, string>;
  /** A navigation section's buttons. */
  items: MenuItemData[] | null;
}

export interface SitePageData {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  is_home: boolean;
  /** Draw the sections inside one gold-bordered card. */
  framed?: boolean;
  organization_id: string | null;
  provider_id: string | null;
  sections: SectionData[];
}

/** A published page, by its address; null slug for the home page. Null when there is none. */
export async function fetchSitePage(slug: string | null): Promise<SitePageData | null> {
  const { data, error } = await supabase.rpc('site_page', { p_slug: slug });
  if (error) return null;
  return (data as SitePageData | null) ?? null;
}

/**
 * A provider's published page for one type they hold, at
 * /<type segment>/<slug>. canonical_path is that address.
 */
export async function fetchCoachPage(
  typeSlug: string,
  coachSlug: string,
): Promise<(SitePageData & { canonical_path?: string }) | null> {
  const { data, error } = await supabase.rpc('site_provider_page', { p_type_slug: typeSlug, p_provider_slug: coachSlug });
  if (error) return null;
  return (data as (SitePageData & { canonical_path?: string }) | null) ?? null;
}

/** What one of a provider's pages says, for their card. */
export interface ProviderPageSummary {
  path: string;
  has_page: boolean;
  tagline: string | null;
  photo_path: string | null;
  photo_alt: string | null;
  intro: string | null;
}

/**
 * A provider on the site, with what their published pages say
 * (site_providers): the top-level fields are their first type's page, and
 * pages has one per type they hold.
 */
export interface SiteCoachCard extends ProviderPageSummary {
  id: string;
  name: string;
  slug: string;
  organization_id: string | null;
  pages: (ProviderPageSummary & { type_id: string; provider_id: string })[];
}

let coachCards: Promise<SiteCoachCard[]> | undefined;

export function useSiteCoachCards(): SiteCoachCard[] | undefined {
  const [cards, setCards] = useState<SiteCoachCard[]>();
  useEffect(() => {
    let active = true;
    coachCards ??= Promise.resolve(supabase.rpc('site_providers')).then(
      ({ data }) => (data as SiteCoachCard[] | null) ?? [],
      () => [],
    );
    coachCards.then((value) => {
      if (active) setCards(value);
    });
    return () => {
      active = false;
    };
  }, []);
  return cards;
}

/** The public address of a file in the site-media bucket. */
export function mediaUrl(path: string | null | undefined): string | null {
  if (!path) return null;
  return supabase.storage.from('site-media').getPublicUrl(path).data.publicUrl;
}

const isVideo = (path: string) => /\.(mp4|webm)$/i.test(path);
export { isVideo };

// ─────────────────────────────────────────────
// Menus
// ─────────────────────────────────────────────

type Menus = Record<'header' | 'footer' | 'sponsors', MenuItemData[]>;
let menus: Promise<Menus> | undefined;

function loadMenus() {
  const none: Menus = { header: [], footer: [], sponsors: [] };
  menus ??= Promise.resolve(supabase.rpc('site_menus')).then(
    ({ data }) => ({ ...none, ...((data as Partial<Menus> | null) ?? {}) }),
    () => none,
  );
  return menus;
}

/** A menu's stored items as they are (the sponsors band's logo links). */
export function useSiteMenuItems(menu: 'header' | 'footer' | 'sponsors'): MenuItemData[] {
  const [items, setItems] = useState<MenuItemData[]>([]);
  useEffect(() => {
    let active = true;
    loadMenus().then((all) => {
      if (active) setItems(all[menu]);
    });
    return () => {
      active = false;
    };
  }, [menu]);
  return items;
}

/** A menu entry ready to draw: a link (a filled button when style is 'button'), or a dropdown. */
export type MenuEntry = (NavLink & { style: 'link' | 'button' | 'light'; icon?: string | null }) | { label: string; items: NavItem[] };

export const isMenuGroup = (entry: MenuEntry): entry is { label: string; items: NavItem[] } => 'items' in entry;

/** Where a plain link goes; null for the lists the site builds itself. On a provider's page (coachId) Buy Now starts with them; on another page an organization owns, it offers only that organization's services. */
export function hrefOf(item: MenuItemData, coachId?: string | null, organizationId?: string | null): string | null {
  if (item.target === 'booking') {
    return bookingPath((item.booking_page ?? 'menu') as BookingPageKey, coachId ?? undefined, organizationId);
  }
  return item.href;
}

/**
 * The lists the site builds itself, ready to expand: its providers' pages,
 * each organization's forms and policy pages, the organizations with
 * something to buy, and whether
 * there are events to list.
 */
export function useGeneratedLists() {
  const providers = useCoachesItems();
  const organizations = useOrganizationItems();
  const organizationIds = new Set(providers.map((p) => p.organization_id).filter(Boolean));
  return {
    provider_pages: providers,
    provider_types: useProviderTypes() ?? [],
    required_forms: useFormsItems(),
    document_pages: usePagesItems(),
    organizations: organizations ?? [],
    // A site of one organization: no Organizations menu, and a providers'
    // pages menu of every type becomes a menu per type (Coaches, Painters)
    // rather than one that cascades. Undefined while that is unknown.
    single_organization: organizations && Math.max(organizations.length, organizationIds.size) <= 1,
    events: useHasEvents(),
  };
}

// Turns stored items into entries: a self-building list becomes a dropdown of
// what it currently holds (or disappears when it holds nothing).
export function toEntries(
  items: MenuItemData[],
  lists: ReturnType<typeof useGeneratedLists>,
  coachId?: string | null,
  organizationId?: string | null,
): MenuEntry[] {
  const entries: MenuEntry[] = [];
  for (const item of items) {
    switch (item.target) {
      case 'group':
        entries.push({
          label: item.label,
          items: (item.items ?? []).flatMap((child) => {
            const to = hrefOf(child);
            return to ? [{ label: child.label, to }] : [];
          }),
        });
        break;
      case 'provider_pages': {
        // Left out until the organizations are known, so a one-organization
        // site doesn't show the cascading menu first.
        if (lists.single_organization === undefined) break;
        const links = providerPageLinks(lists.provider_pages, item.provider_type_id, lists.provider_types);
        if (lists.single_organization && !item.provider_type_id) {
          entries.push(...links.filter(isNavGroup));
        } else if (links.length > 0) {
          entries.push({ label: item.label, items: links });
        }
        break;
      }
      case 'organizations':
        if (!lists.single_organization && lists.organizations.length > 0) {
          entries.push({ label: item.label, items: lists.organizations });
        }
        break;
      case 'required_forms':
      case 'document_pages': {
        const list = lists[item.target];
        if (list.length > 0) entries.push({ label: item.label, items: list });
        break;
      }
      case 'events':
        if (lists.events) entries.push({ label: item.label, to: '/events', style: item.style, icon: item.icon });
        break;
      default: {
        const to = hrefOf(item, coachId, organizationId);
        if (to) entries.push({ label: item.label, to, style: item.style, icon: item.icon });
      }
    }
  }
  return entries;
}

/**
 * The header or footer menu. Null while it loads, and also when nothing is
 * stored for it yet: the site then shows its built-in menu, until the
 * default site's menus are made (create_default_site, from /setup or Pages).
 */
export function useSiteMenu(menu: 'header' | 'footer'): MenuEntry[] | null {
  const [items, setItems] = useState<MenuItemData[]>();
  const lists = useGeneratedLists();
  useEffect(() => {
    let active = true;
    loadMenus().then((all) => {
      if (active) setItems(all[menu]);
    });
    return () => {
      active = false;
    };
  }, [menu]);
  if (!items || items.length === 0) return null;
  return toEntries(items, lists);
}
