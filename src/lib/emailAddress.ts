// One email address, as people actually type it.
//
// Mirrors supabase/functions/_shared/emailAddress.ts, which is authoritative —
// an Edge Function may not import from outside supabase/functions/, so the two
// are kept in step by hand. Change both together.
//
// A customer pasting from their contacts hands over "Jane Rider
// <jane@example.com>". That is accepted, and the address is kept on its own,
// because a person is identified here by the PAIR (name, email): get-calendar
// compares the name and the email separately, so a display name in the email
// field would stop a rider matching their own sessions. Their name is already
// being collected in the field above.
//
// Normalising on blur rather than on every keystroke leaves someone free to
// type an address out; the field tidies itself once they move on, which also
// shows them what will be saved.

export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// The address alone. A bracketed display name is dropped; anything else is
// returned trimmed, for EMAIL_PATTERN to judge. A list is deliberately NOT
// split — these fields hold one address each, so "a@b.com, c@d.com" stays
// whole and is refused rather than silently becoming its first entry.
export function addressOf(value: string | null | undefined): string {
  const text = String(value ?? '').trim();
  const bracketed = text.match(/<([^<>]*)>/);
  return (bracketed ? bracketed[1] : text).trim();
}

export function isAddress(value: string | null | undefined): boolean {
  return EMAIL_PATTERN.test(addressOf(value));
}
