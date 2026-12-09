// One email address, as people actually type it.
//
// A customer pasting from their contacts or their own mail client hands over
// "Jane Rider <jane@example.com>" rather than the bare address. Refusing that
// is unhelpful, and storing it verbatim is worse: this codebase identifies a
// person by the PAIR (name, email) — get-calendar's samePerson compares
// normalName(rider.name) and normalEmail(rider.email) separately, and
// minorsOf matches a signed form's parent_name and parent_email the same way.
// A display name inside the email column duplicates one half of that pair
// while corrupting the other, so a rider stops matching their own sessions
// while their mail still arrives: it fails silently, in the direction that
// hides bookings rather than exposing them.
//
// So the name is taken off on the way in and the address stored on its own.
// The name the customer meant is already captured beside it, in customers.name
// or riders.name.
//
// Case is left as typed. Every comparison lowercases already — get-calendar's
// normalEmail, manage-riders' toLowerCase, and lower(cu.email) in
// commission_report_candidates — and the local part of an address is not
// officially case-insensitive, so there is nothing to gain by flattening it.

export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// The address alone. A bracketed display name is dropped; anything else is
// returned trimmed, for EMAIL_PATTERN to judge. A list is deliberately NOT
// split here — these fields hold one address each, so "a@b.com, c@d.com"
// stays whole and is refused rather than silently becoming its first entry.
export function addressOf(value: unknown): string {
  const text = String(value ?? '').trim();
  const bracketed = text.match(/<([^<>]*)>/);
  return (bracketed ? bracketed[1] : text).trim();
}

export function isAddress(value: unknown): boolean {
  return EMAIL_PATTERN.test(addressOf(value));
}
