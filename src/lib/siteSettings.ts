import { useEffect, useState } from 'react';
import { supabase } from './supabaseClient';

// The installation's public settings (site_settings_public) and the
// organization whose site this is (organizations_public.is_site_organization):
// the name, social links, contact address and legal details the header,
// footer and checkout show. Set on the Site Settings and Organization Profile
// pages; nothing here is written into the code.

export interface SocialLink {
  platform: string;
  url: string;
}

export interface PublicSiteSettings {
  site_name: string;
  social_links: SocialLink[];
  default_timezone: string;
  header_logo_path: string | null;
  footer_logo_path: string | null;
  footer_text: string | null;
  credit_line: string | null;
  sponsors_title: string | null;
  trademark_notice: string | null;
  favicon_path: string | null;
  accent_color: string;
  background_color: string;
  display_font: string;
  body_font: string;
  headline_font: string;
}

const SETTINGS_COLUMNS =
  'site_name, social_links, default_timezone, header_logo_path, footer_logo_path, footer_text, credit_line, ' +
  'sponsors_title, accent_color, background_color, display_font, body_font, headline_font, trademark_notice, favicon_path';

export interface SiteOrganization {
  id: string;
  name: string;
  timezone: string;
  contact_email: string | null;
  legal_name: string | null;
  mailing_address_lines: string[];
}

// Cached for the life of the page: the header, footer and page all ask, and
// the settings don't change under somebody browsing.
let settings: Promise<PublicSiteSettings | null> | undefined;
let organization: Promise<SiteOrganization | null> | undefined;

export function loadSiteSettings(): Promise<PublicSiteSettings | null> {
  settings ??= Promise.resolve(supabase.from('site_settings_public').select(SETTINGS_COLUMNS).maybeSingle()).then(
    ({ data }) => (data as unknown as PublicSiteSettings | null) ?? null,
    () => null,
  );
  return settings;
}

export function loadSiteOrganization(): Promise<SiteOrganization | null> {
  organization ??= Promise.resolve(
    supabase
      .from('organizations_public')
      .select('id, name, timezone, contact_email, legal_name, mailing_address_lines')
      .eq('is_site_organization', true)
      .maybeSingle(),
  ).then(
    ({ data }) => (data as SiteOrganization | null) ?? null,
    () => null,
  );
  return organization;
}

/** Whether a customer-facing contact address is known yet, and which: an organization's own, else the site organization's. */
export async function contactEmailFor(organizationId: string | null | undefined): Promise<string | null> {
  if (organizationId) {
    const { data } = await supabase.from('organizations_public').select('contact_email').eq('id', organizationId).maybeSingle();
    if (data?.contact_email) return data.contact_email;
  }
  return (await loadSiteOrganization())?.contact_email ?? null;
}

function usePromise<T>(load: () => Promise<T>): T | undefined {
  const [value, setValue] = useState<T>();
  useEffect(() => {
    let active = true;
    load().then((result) => {
      if (active) setValue(result);
    });
    return () => {
      active = false;
    };
  }, [load]);
  return value;
}

/** Undefined while loading; null if the settings couldn't be read. */
export function useSiteSettings(): PublicSiteSettings | null | undefined {
  return usePromise(loadSiteSettings);
}

/** Undefined while loading; null when there is no site organization yet. */
export function useSiteOrganization(): SiteOrganization | null | undefined {
  return usePromise(loadSiteOrganization);
}

/** An organization's contact address, falling back to the site organization's. Undefined while loading. */
export function useContactEmail(organizationId: string | null | undefined): string | null | undefined {
  const [value, setValue] = useState<string | null>();
  useEffect(() => {
    let active = true;
    contactEmailFor(organizationId).then((email) => {
      if (active) setValue(email);
    });
    return () => {
      active = false;
    };
  }, [organizationId]);
  return value;
}

// The weights each font the site offers comes in (site_fonts() in the
// database lists the fonts).
const FONT_WEIGHTS: Record<string, string> = {
  Mohave: 'wght@400;700;800;900',
  Roboto: 'wght@400;500;700',
  Cardo: 'ital,wght@0,400;0,700;1,400',
  Inter: 'wght@400;700;800;900',
  Montserrat: 'ital,wght@0,400;0,700;0,800;0,900;1,400',
  Oswald: 'wght@400;700',
  'Bebas Neue': '',
  Lora: 'ital,wght@0,400;0,700;1,400',
  'Playfair Display': 'ital,wght@0,400;0,700;0,900;1,400',
  'Open Sans': 'ital,wght@0,400;0,700;0,800;1,400',
  Lato: 'ital,wght@0,400;0,700;0,900;1,400',
  Merriweather: 'ital,wght@0,400;0,700;0,900;1,400',
  'Libre Baskerville': 'ital,wght@0,400;0,700;1,400',
  'Source Sans 3': 'ital,wght@0,400;0,700;0,900;1,400',
};

// "#C08D1D" → "192 141 29", the form the CSS variables take.
const rgb = (hex: string) =>
  [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(' ');

/**
 * Applies the site's colours, fonts and tab icon (Site Settings): sets the
 * CSS variables the theme is built on (index.css, tailwind.config.js), loads
 * the chosen fonts from Google Fonts and points the favicon at the chosen
 * image. Used once, at the root of the app.
 */
export function useSiteTheme() {
  const site = useSiteSettings();
  useEffect(() => {
    if (!site) return;
    const root = document.documentElement.style;
    root.setProperty('--color-accent', rgb(site.accent_color));
    root.setProperty('--color-background', rgb(site.background_color));
    root.setProperty('--font-display', `'${site.display_font}'`);
    root.setProperty('--font-body', `'${site.body_font}'`);
    root.setProperty('--font-headline', `'${site.headline_font}'`);

    // The tab's icon. index.html names none, so with no setting the browser
    // keeps its own.
    if (site.favicon_path) {
      let icon = document.querySelector<HTMLLinkElement>('link#site-favicon');
      if (!icon) {
        icon = document.createElement('link');
        icon.id = 'site-favicon';
        icon.rel = 'icon';
        document.head.appendChild(icon);
      }
      icon.href = supabase.storage.from('site-media').getPublicUrl(site.favicon_path).data.publicUrl;
    }

    // One stylesheet per font, each asking only for weights it has: Google
    // refuses a whole request that names a weight a font lacks.
    for (const font of new Set([site.display_font, site.body_font, site.headline_font])) {
      const id = `site-font-${font.replace(/ /g, '-')}`;
      if (document.getElementById(id)) continue;
      const link = document.createElement('link');
      link.id = id;
      link.rel = 'stylesheet';
      const weights = FONT_WEIGHTS[font];
      link.href = `https://fonts.googleapis.com/css2?family=${font.replace(/ /g, '+')}${weights ? `:${weights}` : ''}&display=swap`;
      document.head.appendChild(link);
    }
  }, [site]);
}
