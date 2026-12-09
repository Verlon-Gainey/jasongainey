// Absolute base URL of the public site, for links that leave the app —
// emails, Google Calendar event descriptions, OAuth redirects. Comes only
// from the SITE_URL secret (e.g. https://v2.dirtcraftmtb.com), with no
// hardcoded fallback: a missing secret fails loudly instead of silently
// sending people to the wrong site.
export function getSiteUrl(): string {
  const value = Deno.env.get('SITE_URL')?.trim();
  if (!value) {
    throw new Error('SITE_URL is not configured for Edge Functions');
  }
  return value.replace(/\/+$/, '');
}
