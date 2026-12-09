// Absolute base URL of this site, for URLs that must be registered outside
// the app (e.g. the Google OAuth redirect URI). Set per environment with
// VITE_SITE_URL — .env.production sets it for the deployed site. Falls back
// to the current origin so local dev works without it.
export const SITE_URL = (import.meta.env.VITE_SITE_URL || window.location.origin).replace(/\/+$/, '');
