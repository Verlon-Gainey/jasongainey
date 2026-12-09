// The wording of a form, as stored in form_templates and form_versions
// (migration 20260926163921_required_form_text_versions), and the settings
// that say what kind of form it is (migration configurable_forms).
//
// A section's body is a list of paragraphs (strings) and bulleted lists
// (arrays of strings). The database's form_sections_are_valid() check is the
// last word on the shape; normalizeFormText() checks the same rules first so a
// bad save gets a readable message instead of a constraint name.

export type FormBlock = string | string[];

export interface FormSection {
  heading: string | null;
  body: FormBlock[];
}

export interface FormText {
  title: string;
  subtitle: string | null;
  sections: FormSection[];
  /** What the signer ticks or approves; null for a page, which nobody signs. */
  agreement_label: string | null;
}

export type FormPlacement = 'required' | 'page';
export type FormResponse = 'acknowledge' | 'choice' | 'none';
export type FormValidity = 'calendar_year' | 'once' | 'per_order';

export interface FormSettings {
  placement: FormPlacement;
  response: FormResponse;
  validity: FormValidity | null;
  checkout_acceptance: boolean;
}

export const ORG_NAME_PLACEHOLDER = '<<org name>>';

// The database's form_settings_are_valid(), with readable messages. A
// required form is ticked or answered and lasts a year, for good, or an
// order; a page is read, and may be one the customer agrees to at checkout.
export function normalizeSettings(input: unknown): FormSettings | string {
  const raw = (input ?? {}) as Record<string, unknown>;
  const placement = raw.placement;
  if (placement === 'required') {
    if (raw.response !== 'acknowledge' && raw.response !== 'choice') return 'Choose what the signer does: tick the statement, or approve or decline it.';
    if (raw.validity !== 'calendar_year' && raw.validity !== 'once' && raw.validity !== 'per_order') return 'Choose how long a signature lasts.';
    return { placement, response: raw.response, validity: raw.validity, checkout_acceptance: false };
  }
  if (placement === 'page') {
    return { placement, response: 'none', validity: null, checkout_acceptance: raw.checkout_acceptance === true };
  }
  return 'Choose whether this is a form riders sign or a page on the website.';
}

export const SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const TITLE_MAX = 200;
const LABEL_MAX = 300;
const TEXT_MAX = 60_000;

// Trims everything and drops empty paragraphs, list items and lists, so what
// is stored is exactly what is shown. Returns an error message instead when
// what is left is not a form.
// response: what the signer does, which decides whether there is an
// agreement statement at all.
export function normalizeFormText(input: unknown, response: FormResponse): FormText | string {
  const raw = (input ?? {}) as Record<string, unknown>;
  const title = String(raw.title ?? '').trim();
  const subtitle = String(raw.subtitle ?? '').trim() || null;
  const agreementLabel = String(raw.agreement_label ?? '').trim();

  if (!title) return 'The form needs a title.';
  if (title.length > TITLE_MAX) return `The title can be at most ${TITLE_MAX} characters.`;
  if (subtitle && subtitle.length > TITLE_MAX) return `The subtitle can be at most ${TITLE_MAX} characters.`;
  if (response !== 'none' && !agreementLabel) return 'The form needs the statement the signer agrees to.';
  if (agreementLabel.length > LABEL_MAX) return `The agreement statement can be at most ${LABEL_MAX} characters.`;
  if (!Array.isArray(raw.sections)) return 'The form needs at least one section.';

  const sections: FormSection[] = [];
  for (const [i, s] of (raw.sections as Record<string, unknown>[]).entries()) {
    const heading = String(s?.heading ?? '').trim() || null;
    const body: FormBlock[] = [];
    for (const block of Array.isArray(s?.body) ? s.body : []) {
      if (Array.isArray(block)) {
        const items = block.map((item) => String(item ?? '').trim()).filter(Boolean);
        if (items.length) body.push(items);
      } else {
        const para = String(block ?? '').trim();
        if (para) body.push(para);
      }
    }
    if (!body.length) return `Section ${i + 1}${heading ? ` ("${heading}")` : ''} has no text.`;
    sections.push({ heading, body });
  }
  if (!sections.length) return 'The form needs at least one section.';
  if (JSON.stringify(sections).length > TEXT_MAX) return 'The form text is too long.';

  return { title, subtitle, sections, agreement_label: response === 'none' ? null : agreementLabel };
}

// An organization's details as template placeholders, the same values the
// database's org_placeholder_values() fills in. <<site url>> is left for the
// page to fill when shown.
export function orgPlaceholderValues(organization: {
  name: string;
  billing_name: string | null;
  contact_email: string | null;
  billing_address_lines: string[] | null;
}): Record<string, string> {
  return {
    '<<org name>>': organization.name,
    '<<org legal name>>': organization.billing_name ?? organization.name,
    '<<org email>>': organization.contact_email ?? '',
    '<<org address>>': (organization.billing_address_lines ?? []).join(', '),
  };
}

export const ORG_PLACEHOLDER_COLUMNS = 'name, billing_name, contact_email, billing_address_lines';

// The text with the organization's details wherever a placeholder is, as a
// published version always says it.
export function fillOrgPlaceholders(text: FormText, values: Record<string, string>): FormText {
  const fill = (s: string) => Object.entries(values).reduce((out, [placeholder, value]) => out.split(placeholder).join(value), s);
  return {
    title: fill(text.title),
    subtitle: text.subtitle === null ? null : fill(text.subtitle),
    agreement_label: text.agreement_label === null ? null : fill(text.agreement_label),
    sections: text.sections.map((section) => ({
      heading: section.heading === null ? null : fill(section.heading),
      body: section.body.map((block) => (Array.isArray(block) ? block.map(fill) : fill(block))),
    })),
  };
}

// Compared field by field rather than as JSON: text read back from jsonb has
// its object keys in jsonb's order, not the order they were written in.
export function sameFormText(a: FormText, b: FormText) {
  return canonical(a) === canonical(b);
}

function canonical(t: FormText) {
  return JSON.stringify([
    t.title,
    t.subtitle ?? null,
    t.agreement_label ?? null,
    t.sections.map((s) => [s.heading ?? null, s.body]),
  ]);
}
