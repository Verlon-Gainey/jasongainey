// manage-site-settings
//
// The installation's own settings (site_settings, one row): the site's name,
// who its email comes from, its social links, and the timezone a new
// organization starts in. Site admins only — an org admin runs one
// organization, not the site.
//
// POST actions:
//   get   — the settings, the platforms a social link may be for, and whether
//           the sender's domain is verified with Resend
//   save  — { site_name, email_from_name, email_from_address, social_links,
//           default_timezone, and the look: header_logo_path,
//           footer_logo_path, favicon_path, footer_text, credit_line, sponsors_title, trademark_notice,
//           accent_color, background_color, display_font, body_font,
//           headline_font }. A sender address whose domain Resend has not
//           verified is refused: every email would bounce off Resend.
//
// Each save that changes something is recorded in the admin audit log.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getStaffAccess } from '../_shared/staffAccess.ts';
import { ConfigChange, getActorProfile, recordAuditEvent } from '../_shared/audit.ts';
import { EMAIL_PATTERN } from '../_shared/emailAddress.ts';
import { getSiteSettings, SocialLink } from '../_shared/siteSettings.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

// Kept in step with social_platforms() in the database, which is what
// actually enforces it, and with the icons in src/lib/socialLinks.tsx.
const PLATFORMS = ['instagram', 'facebook', 'youtube', 'tiktok', 'strava', 'x', 'linkedin'];

const LABELS = {
  site_name: 'Site name',
  email_from_name: 'Sender name',
  email_from_address: 'Sender address',
  social_links: 'Social links',
  default_timezone: 'Default timezone',
  header_logo_path: 'Header logo',
  footer_logo_path: 'Footer logo',
  favicon_path: 'Browser tab icon',
  footer_text: 'Footer text',
  credit_line: 'Credit line',
  sponsors_title: 'Sponsors heading',
  trademark_notice: 'Trademark notice',
  accent_color: 'Accent colour',
  background_color: 'Background colour',
  display_font: 'Heading font',
  body_font: 'Text font',
  headline_font: 'Headline font',
} as const;

// Kept in step with site_fonts() in the database, which enforces it.
const FONTS = [
  'Mohave', 'Roboto', 'Cardo', 'Inter', 'Montserrat', 'Oswald', 'Bebas Neue', 'Lora',
  'Playfair Display', 'Open Sans', 'Lato', 'Merriweather', 'Libre Baskerville', 'Source Sans 3',
];
const SETTINGS_SELECT = Object.keys(LABELS).join(', ');
const optionalText = (value: unknown) => String(value ?? '').trim() || null;

function validTimezone(timezone: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

type SenderCheck =
  | { status: 'verified' }
  | { status: 'unverified'; message: string }
  // The key can send but not list domains (a "sending access" key), or Resend
  // didn't answer: nothing is known either way.
  | { status: 'unknown'; message: string };

// Whether Resend will send from this address: its domain has to be one of the
// account's verified domains.
async function checkSender(address: string): Promise<SenderCheck> {
  const domain = address.split('@').pop()!.toLowerCase();
  try {
    const response = await fetch('https://api.resend.com/domains', {
      headers: { Authorization: `Bearer ${Deno.env.get('RESEND_API_KEY') ?? ''}` },
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      return {
        status: 'unknown',
        message: `Resend wouldn't list its domains (${body.message ?? `HTTP ${response.status}`}), so ${domain} couldn't be checked. ` +
          'Send a test email to be sure.',
      };
    }
    const match = ((body.data ?? []) as { name: string; status: string }[]).find((d) => d.name.toLowerCase() === domain);
    if (!match) return { status: 'unverified', message: `${domain} isn't a domain in the Resend account. Add and verify it in Resend first.` };
    if (match.status !== 'verified') {
      return { status: 'unverified', message: `${domain} is in Resend but not verified yet (${match.status}). Finish its DNS records first.` };
    }
    return { status: 'verified' };
  } catch (e) {
    return { status: 'unknown', message: `Couldn't reach Resend to check ${domain}: ${(e as Error).message}` };
  }
}

function cleanLinks(value: unknown): SocialLink[] | string {
  if (!Array.isArray(value)) return 'Social links must be a list.';
  const links: SocialLink[] = [];
  for (const entry of value) {
    const platform = String(entry?.platform ?? '').trim().toLowerCase();
    const url = String(entry?.url ?? '').trim();
    if (!platform && !url) continue;
    if (!PLATFORMS.includes(platform)) return `Choose a platform for ${url || 'each link'}.`;
    if (links.some((l) => l.platform === platform)) return `There's more than one ${platform} link. Keep one.`;
    if (!/^https:\/\/[^\s/]+\.[^\s]+$/.test(url)) return `The ${platform} link must be a full address starting with https://.`;
    links.push({ platform, url });
  }
  return links;
}

const shown = (value: unknown) => (Array.isArray(value) ? value.map((l: SocialLink) => `${l.platform}: ${l.url}`).join(', ') || null : value ?? null);

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const staff = await getStaffAccess(req, supabase);
  if (!staff || staff.role !== 'admin') return jsonError('Site admin access required', 403);

  const body = await req.json();

  let current;
  try {
    current = await getSiteSettings(supabase);
  } catch (e) {
    return jsonError((e as Error).message, 500);
  }

  if (body.action === 'get') {
    const sender = current.email_from_address ? await checkSender(current.email_from_address) : null;
    return jsonSuccess({ settings: current, platforms: PLATFORMS, fonts: FONTS, sender });
  }

  if (body.action !== 'save') return jsonError('Unknown action', 400);

  const siteName = String(body.site_name ?? '').trim();
  if (!siteName) return jsonError('The site needs a name.', 400);

  const fromName = String(body.email_from_name ?? '').trim() || null;
  if (fromName && /[<>"\r\n]/.test(fromName)) return jsonError('The sender name can\'t contain < > " or line breaks.', 400);

  const fromAddress = String(body.email_from_address ?? '').trim().toLowerCase() || null;
  if (fromAddress && !EMAIL_PATTERN.test(fromAddress)) return jsonError('Enter a valid sender address, like bookings@example.com.', 400);

  const links = cleanLinks(body.social_links ?? []);
  if (typeof links === 'string') return jsonError(links, 400);

  const timezone = String(body.default_timezone ?? '').trim();
  if (!validTimezone(timezone)) return jsonError('Choose a valid timezone.', 400);

  const color = (value: unknown, fallback: string) => {
    const text = String(value ?? '').trim();
    return /^#[0-9A-Fa-f]{6}$/.test(text) ? text : text ? null : fallback;
  };
  const accent = color(body.accent_color, current.accent_color);
  const background = color(body.background_color, current.background_color);
  if (!accent || !background) return jsonError('Colours are written like #C08D1D.', 400);
  const font = (value: unknown, fallback: string) => (FONTS.includes(String(value)) ? String(value) : fallback);

  // Only a changed address is checked: re-saving the name shouldn't fail
  // because Resend is briefly unreachable.
  let sender: SenderCheck | null = null;
  if (fromAddress && fromAddress !== current.email_from_address) {
    sender = await checkSender(fromAddress);
    if (sender.status === 'unverified') return jsonError(sender.message, 400);
  }

  const next = {
    site_name: siteName,
    email_from_name: fromName,
    email_from_address: fromAddress,
    social_links: links,
    default_timezone: timezone,
    header_logo_path: optionalText(body.header_logo_path),
    footer_logo_path: optionalText(body.footer_logo_path),
    favicon_path: optionalText(body.favicon_path),
    footer_text: optionalText(body.footer_text),
    credit_line: optionalText(body.credit_line),
    sponsors_title: optionalText(body.sponsors_title),
    trademark_notice: optionalText(body.trademark_notice),
    accent_color: accent,
    background_color: background,
    display_font: font(body.display_font, current.display_font),
    body_font: font(body.body_font, current.body_font),
    headline_font: font(body.headline_font, current.headline_font),
  };
  const changes: ConfigChange[] = (Object.keys(LABELS) as (keyof typeof LABELS)[])
    .filter((key) => JSON.stringify(current[key] ?? null) !== JSON.stringify(next[key] ?? null))
    .map((key) => ({ field: LABELS[key], from: shown(current[key]), to: shown(next[key]) }));
  if (changes.length === 0) return jsonSuccess({ saved: true, settings: current, sender });

  const { data: saved, error } = await supabase
    .from('site_settings')
    .update({ ...next, updated_at: new Date().toISOString(), updated_by: staff.userId })
    .eq('id', true)
    .select(SETTINGS_SELECT)
    .single();
  if (error) return jsonError(error.message, 500);

  const actor = await getActorProfile(supabase, staff.userId);
  await recordAuditEvent(supabase, {
    event_type: 'config_change',
    summary: 'Site settings updated',
    actor_user_id: staff.userId,
    actor_role: 'admin',
    actor_name: actor.name,
    actor_email: actor.email,
    details: { area: 'site_settings', changes },
  });

  return jsonSuccess({ saved: true, settings: saved, sender });
});
