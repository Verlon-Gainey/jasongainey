/**
 * A "next" param taken from the URL (used to return someone to the page
 * they were on before signing in) is attacker-controllable — without this
 * check, someone could craft a login link with ?next=https://evil.example
 * and redirect a signed-in user off-site after authenticating. Only
 * allows same-origin relative paths.
 */
export function safeNextPath(next: string | null, fallback: string): string {
  if (!next) return fallback;
  if (!next.startsWith('/') || next.startsWith('//')) return fallback;
  return next;
}
