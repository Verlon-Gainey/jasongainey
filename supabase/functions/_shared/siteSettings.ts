import { SupabaseClient } from 'npm:@supabase/supabase-js@2';

// The installation's settings and each organization's own details (migration
// site_settings): what used to be written into the code as Dirt Craft MTB's.
// Read fresh on every call rather than cached, so a change on the Site
// Settings page applies to the very next email.

export interface SocialLink {
  platform: string;
  url: string;
}

export interface SiteSettings {
  site_name: string;
  email_from_name: string | null;
  email_from_address: string | null;
  social_links: SocialLink[];
  default_timezone: string;
  header_logo_path: string | null;
  footer_logo_path: string | null;
  footer_text: string | null;
  credit_line: string | null;
  sponsors_title: string | null;
  trademark_notice: string | null;
  favicon_path: string | null;
  /** Buttons and headings, in email too (#rrggbb). */
  accent_color: string;
  background_color: string;
  display_font: string;
  body_font: string;
  headline_font: string;
}

export async function getSiteSettings(supabase: SupabaseClient): Promise<SiteSettings> {
  const { data, error } = await supabase
    .from('site_settings')
    .select(
      'site_name, email_from_name, email_from_address, social_links, default_timezone, header_logo_path, footer_logo_path, ' +
        'footer_text, credit_line, sponsors_title, accent_color, background_color, display_font, body_font, headline_font, trademark_notice, favicon_path',
    )
    .single();
  if (error || !data) throw new Error(`Couldn't read the site settings: ${error?.message ?? 'no row'}`);
  return data as unknown as SiteSettings;
}

export interface OrganizationDetails {
  id: string;
  name: string;
  timezone: string;
  contact_email: string | null;
  reply_to_email: string | null;
  email_signoff: string | null;
  billing_name: string | null;
}

export const ORGANIZATION_DETAILS = 'id, name, timezone, contact_email, reply_to_email, email_signoff, billing_name';

export async function getOrganizationDetails(
  supabase: SupabaseClient,
  organizationId: string | null | undefined,
): Promise<OrganizationDetails | null> {
  if (!organizationId) return null;
  const { data } = await supabase.from('organizations').select(ORGANIZATION_DETAILS).eq('id', organizationId).maybeSingle();
  return (data as OrganizationDetails | null) ?? null;
}

/** How the organization's email ends, as lines: its own sign-off, or "Best regards," and its name. */
export function signoffLines(organization: Pick<OrganizationDetails, 'name' | 'email_signoff'> | null, siteName: string): string[] {
  const text = organization?.email_signoff?.trim() || `Best regards,\n${organization?.name ?? siteName}`;
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

// Which organization an order belongs to, for its email's reply-to address and
// sign-off: the organization of its first lesson's coach, else of its event,
// else of its package. Expects whichever of these the order's select has:
// order_items.bookings.providers.organization_id (bookings in start order not
// required — the first found is used), event_registrations.events.organization_id,
// package_purchases.organization_id.
export function organizationOfOrder(order: any): string | null {
  for (const item of order?.order_items ?? []) {
    for (const booking of item.bookings ?? []) {
      if (booking.providers?.organization_id) return booking.providers.organization_id;
    }
    // A service that isn't scheduled names its provider on the line
    // (embedded as providers!order_items_provider_id_fkey).
    if (item.providers?.organization_id) return item.providers.organization_id;
  }
  for (const registration of order?.event_registrations ?? []) {
    if (registration.events?.organization_id) return registration.events.organization_id;
  }
  const purchase = Array.isArray(order?.package_purchases) ? order.package_purchases[0] : order?.package_purchases;
  return purchase?.organization_id ?? null;
}

/** The organization's timezone, or the site's when there is no organization (or it's gone). */
export async function organizationTimezone(supabase: SupabaseClient, organizationId: string | null | undefined): Promise<string> {
  const organization = await getOrganizationDetails(supabase, organizationId);
  return organization?.timezone ?? (await getSiteSettings(supabase)).default_timezone;
}

/** Every organization's timezone by id, for code that meets many organizations at once. */
export async function organizationTimezones(supabase: SupabaseClient): Promise<Map<string, string>> {
  const { data } = await supabase.from('organizations').select('id, timezone');
  return new Map((data ?? []).map((row: any) => [row.id as string, row.timezone as string]));
}
