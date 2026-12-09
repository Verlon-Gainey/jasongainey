import { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { getSiteSettings, organizationTimezones } from './siteSettings.ts';

// Required forms status for riders — every form an organization requires
// (form_types with placement 'required'), such as its Liability Waiver and
// Social Media Consent — shared by the Forms Status page (get-forms-status), the Orders
// list's forms indicator (manage-orders), the staff calendar (get-calendar)
// and the dashboard (get-dashboard), so they always agree with each other
// AND with the has_valid_form gate the booking flow uses.
//
// A form counts by its own validity, the rule has_valid_form uses: signed in
// the lesson's calendar year, signed ever, or signed for the lesson's order.
// A declined answer to an approve/decline form still counts.
//
// Riders are matched to signatures by name AND email, because households
// share one email address here. Matching on email alone reported one
// member's waiver as everybody's.
//
// A signature under a DIFFERENT identity counts only when somebody with
// authority has said the two are the same person (person_aliases, via
// merge_person_identities). That is a recorded human decision with a reason,
// not a guess: there is no fuzzy matching here or anywhere else.
//
// And a signature belongs to the organization whose document it is. The
// required forms name the organization being released and are written in its
// words, so signing Coaching by Taylor's waiver says nothing about riding for
// Dirt Craft. Every lookup here is therefore keyed by organization as well —
// the lesson's coach's organization, which is the one that needs the form.

/** A form an organization requires riders to sign. */
export interface RequiredForm {
  slug: string;
  label: string;
  response: 'acknowledge' | 'choice';
  validity: 'calendar_year' | 'once' | 'per_order';
}

export interface SignedForms {
  /** org|name|email|period|slug → the latest signature under that exact identity. */
  byIdentity: Map<string, Signature>;
  /** org|personId|period|slug → the latest signature by anybody linked to that person. */
  byPerson: Map<string, Signature>;
  /** name|email → the person that identity resolves to, following links. */
  personOf: Map<string, string>;
  /** Each organization's active required forms, in order. */
  formsOf: Map<string, RequiredForm[]>;
}

// What a signature covers, as a key: its calendar year, for good, or its order.
const periodOf = (validity: string, year: number | null, orderId: string | null | undefined) =>
  validity === 'once' ? 'once' : validity === 'per_order' ? `order:${orderId ?? ''}` : `year:${year}`;

export interface Signature {
  signed_at: string;
  /** The answer to an approve/decline form; null for any other. */
  media_consent_approved: boolean | null;
}

// The calendar year a lesson's forms are for, matching the database: a form
// is signed for an organization, and form_submissions.calendar_year is
// stamped in that organization's timezone by set_form_submission_calendar_year
// (has_valid_form compares against the current year there too). A lesson's
// year has to be read in the same zone or the two sides disagree across a New
// Year boundary — and deliberately NOT in the coach's own timezone, which
// would put an Eastern coach's Jan 1 00:30 ET lesson in 2026 while a
// signature taken at that very instant was stamped 2025.
export type FormsYear = (startsAt: string | Date, organizationId: string | null | undefined) => number;

// Reads every organization's timezone once, for a caller about to work out
// many lessons' years.
export async function formsYearReader(supabase: SupabaseClient): Promise<FormsYear> {
  const [zones, site] = await Promise.all([organizationTimezones(supabase), getSiteSettings(supabase)]);
  const formats = new Map<string, Intl.DateTimeFormat>();
  return (startsAt, organizationId) => {
    const timezone = (organizationId && zones.get(organizationId)) || site.default_timezone;
    let format = formats.get(timezone);
    if (!format) {
      format = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric' });
      formats.set(timezone, format);
    }
    return Number(format.format(new Date(startsAt)));
  };
}

// Mirror norm_person_name(text) and norm_email(text) exactly. Note the odd
// looking trims: Postgres trim() removes SPACES only (btrim defaults to ' '),
// where JavaScript's .trim() would also take tabs and newlines. Matching the
// database matters more than being tidy — these gate the same thing from
// opposite sides, and a rule that differs at the edges is worse than either
// rule on its own.
const normName = (name: string | null | undefined) =>
  String(name ?? '')
    .replace(/^ +| +$/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();

const normEmail = (email: string | null | undefined) =>
  String(email ?? '')
    .replace(/^ +| +$/g, '')
    .toLowerCase();

// An identity that normalizes away to nothing matches nobody, the same guard
// has_valid_form applies. Without it a rider with a blank name would collide
// with any other blank-named rider on the same address.
const IMPOSSIBLE_KEY = '\u0000no-identity';

const keyOf = (
  organizationId: string | null | undefined,
  name: string | null | undefined,
  email: string | null | undefined,
  period: string,
  slug: string,
) => {
  const n = normName(name);
  const e = normEmail(email);
  // A rider whose lesson has no organization is in the same position as one
  // with no name: there is no document that could cover them, so nothing
  // matches rather than everything.
  if (!n || !e || !organizationId) return IMPOSSIBLE_KEY;
  return `${organizationId}|${n}|${e}|${period}|${slug}`;
};

// Every organization's required forms, and every signature that could count
// for a lesson in the given years — that year's for a yearly form, any for the
// others — keeping the latest per rider and form
// — indexed both by the identity that signed and by the person it belongs
// to, so a signature somebody has linked to a rider counts here exactly as it
// does in has_valid_form. The two must agree: this module and that function
// gate the same thing from opposite sides.
export async function loadSignedForms(
  supabase: SupabaseClient,
  years: number[],
): Promise<{ signed: SignedForms; error: string | null }> {
  const signed: SignedForms = { byIdentity: new Map(), byPerson: new Map(), personOf: new Map(), formsOf: new Map() };

  const { data: formRows, error: formsError } = await supabase
    .from('form_types')
    .select('id, organization_id, slug, name, response, validity, position')
    .eq('placement', 'required')
    .eq('active', true)
    .not('organization_id', 'is', null)
    .order('position')
    .order('name');
  if (formsError) return { signed, error: formsError.message };
  for (const f of (formRows ?? []) as any[]) {
    const list = signed.formsOf.get(f.organization_id) ?? [];
    list.push({ slug: f.slug, label: f.name, response: f.response, validity: f.validity });
    signed.formsOf.set(f.organization_id, list);
  }
  if (years.length === 0) return { signed, error: null };

  const lasting = ((formRows ?? []) as any[]).filter((f) => f.validity !== 'calendar_year').map((f) => f.id);
  const SELECT =
    'id, rider_name, rider_email, signed_at, calendar_year, order_id, media_consent_approved, ' +
    'form_types(slug, organization_id, validity)';
  const [yearly, other, { data: people }, { data: aliases }] = await Promise.all([
    supabase.from('form_submissions').select(SELECT).in('calendar_year', years),
    lasting.length ? supabase.from('form_submissions').select(SELECT).in('form_type_id', lasting) : Promise.resolve({ data: [], error: null }),
    supabase.from('persons').select('id, norm_email, norm_name'),
    supabase.from('person_aliases').select('person_id, norm_email, norm_name'),
  ]);
  const error = yearly.error ?? other.error;
  if (error) return { signed, error: error.message };
  const data = [...new Map([...(yearly.data ?? []), ...(other.data ?? [])].map((s: any) => [s.id, s])).values()];

  // persons first, then aliases, matching resolve_person_key's coalesce: an
  // identity that is a person in its own right is that person.
  for (const a of (aliases ?? []) as any[]) signed.personOf.set(`${a.norm_name}|${a.norm_email}`, a.person_id);
  for (const p of (people ?? []) as any[]) signed.personOf.set(`${p.norm_name}|${p.norm_email}`, p.id);

  for (const s of (data ?? []) as any[]) {
    const organizationId = s.form_types?.organization_id ?? null;
    const period = periodOf(s.form_types?.validity, s.calendar_year, s.order_id);
    const key = keyOf(organizationId, s.rider_name, s.rider_email, period, s.form_types?.slug);
    // A signature that cannot identify anybody is not indexable: storing it
    // under the sentinel would make it the answer for every other
    // unidentifiable rider. A check constraint keeps these out of the table,
    // so this is belt and braces.
    if (key === IMPOSSIBLE_KEY) continue;
    const signature = { signed_at: s.signed_at, media_consent_approved: s.media_consent_approved };
    const current = signed.byIdentity.get(key);
    if (!current || String(s.signed_at) > String(current.signed_at)) signed.byIdentity.set(key, signature);

    const person = signed.personOf.get(`${normName(s.rider_name)}|${normEmail(s.rider_email)}`);
    if (person) {
      const personKey = `${organizationId}|${person}|${period}|${s.form_types?.slug}`;
      const held = signed.byPerson.get(personKey);
      if (!held || String(s.signed_at) > String(held.signed_at)) signed.byPerson.set(personKey, signature);
    }
  }
  return { signed, error: null };
}

// One rider's status for each form their lesson's organization requires, for
// a lesson in `year` on order `orderId`, taught by a coach at
// `organizationId` — whose documents are the ones that count.
export function riderForms(
  signed: SignedForms,
  name: string | null | undefined,
  email: string | null | undefined,
  year: number,
  organizationId: string | null | undefined,
  orderId: string | null | undefined,
) {
  const person = signed.personOf.get(`${normName(name)}|${normEmail(email)}`);
  return (signed.formsOf.get(organizationId ?? '') ?? []).map((form) => {
    const period = periodOf(form.validity, year, orderId);
    const exact = signed.byIdentity.get(keyOf(organizationId, name, email, period, form.slug));
    // Then anything linked to the same person — somebody signed under
    // another address and a human confirmed it was them.
    const linked = organizationId && person
      ? signed.byPerson.get(`${organizationId}|${person}|${period}|${form.slug}`)
      : undefined;
    const signature = exact ?? linked;
    return {
      slug: form.slug,
      label: form.label,
      response: form.response,
      validity: form.validity,
      completed: !!signature,
      signed_at: signature?.signed_at ?? null,
      /** The approve/decline answer, for a form that asks for one. */
      media_consent_approved: form.response === 'choice' ? signature?.media_consent_approved ?? null : null,
      // True when it only counts because of a link, which a screen may want
      // to show rather than pretend the identities always matched.
      via_link: !exact && !!linked,
    };
  });
}

/** The approve/decline forms a rider has declined, by name: a decline still completes the form, but staff need to know. */
export function declinedForms(forms: ReturnType<typeof riderForms>): string[] {
  return forms.filter((f) => f.response === 'choice' && f.completed && f.media_consent_approved === false).map((f) => f.label);
}
