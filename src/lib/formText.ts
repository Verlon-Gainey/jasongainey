import { supabase } from './supabaseClient';

// The wording of a form (migration 20260926163921): published per
// organization as immutable versions, generated for a new organization from a
// template that says <<org name>> wherever its name goes. The same shape as
// supabase/functions/_shared/formText.ts, which the Edge Functions use.
//
// Which forms there are, and how each behaves, is data (migration
// configurable_forms): a form is 'required' — signed by riders, with an
// acknowledgment or an approve/decline answer, lasting a calendar year, for
// good or for one order — or a 'page' the website shows.
//
// A section's body is a list of paragraphs (strings) and bulleted lists
// (arrays of strings).

export type FormPlacement = 'required' | 'page';
export type FormResponse = 'acknowledge' | 'choice' | 'none';
export type FormValidity = 'calendar_year' | 'once' | 'per_order';
export type FormBlock = string | string[];

export interface FormSection {
  heading: string | null;
  body: FormBlock[];
}

export interface FormText {
  title: string;
  subtitle: string | null;
  sections: FormSection[];
  // What a signer ticks ('acknowledge') or approves or declines ('choice');
  // null for a page, which nobody signs.
  agreement_label: string | null;
}

export interface CurrentFormText extends FormText {
  slug: string;
  form_name: string;
  form_version_id: string;
  version: number;
  placement: FormPlacement;
  response: FormResponse;
  validity: FormValidity | null;
  checkout_acceptance: boolean;
  position: number;
}

export const ORG_NAME_PLACEHOLDER = '<<org name>>';

// What a template may say in place of an organization's details (migration
// policy_pages), filled in when a version is published. <<site url>> is filled
// when a page is shown instead, from this deployment's address.
export const PLACEHOLDERS: { placeholder: string; meaning: string }[] = [
  { placeholder: '<<org name>>', meaning: "the organization's name" },
  { placeholder: '<<org legal name>>', meaning: 'its legal name (its name, when none is set)' },
  { placeholder: '<<org email>>', meaning: 'its contact email' },
  { placeholder: '<<org address>>', meaning: 'its mailing address, on one line' },
  { placeholder: '<<site url>>', meaning: "this website's address" },
];
export const SITE_URL_PLACEHOLDER = '<<site url>>';

// values: placeholder → what it becomes (manage-form-text lists them per
// organization).
export function fillPlaceholders(text: FormText, values: Record<string, string>): FormText {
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

// The editor writes a section's body as plain text: paragraphs separated by a
// blank line, and lines starting with "- " as bullets. Consecutive bullet
// lines make one list; other consecutive lines join into one paragraph.
const BULLET = /^\s*[-•*]\s+/;

export function bodyToPlainText(body: FormBlock[]): string {
  return body
    .map((block) => (Array.isArray(block) ? block.map((item) => `- ${item}`).join('\n') : block))
    .join('\n\n');
}

export function plainTextToBody(text: string): FormBlock[] {
  const body: FormBlock[] = [];
  let paragraph: string[] = [];
  let list: string[] = [];
  const flush = () => {
    if (paragraph.length) body.push(paragraph.join(' '));
    if (list.length) body.push(list);
    paragraph = [];
    list = [];
  };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) {
      flush();
    } else if (BULLET.test(raw)) {
      if (paragraph.length) flush();
      const item = line.replace(BULLET, '').trim();
      if (item) list.push(item);
    } else {
      if (list.length) flush();
      paragraph.push(line);
    }
  }
  flush();
  return body;
}

// Whether two texts say the same thing. Compared field by field rather than
// as JSON: text read back from jsonb has its object keys in jsonb's order.
export function sameFormText(a: FormText, b: FormText) {
  const canonical = (t: FormText) =>
    JSON.stringify([t.title, t.subtitle ?? null, t.agreement_label ?? null, t.sections.map((s) => [s.heading ?? null, s.body])]);
  return canonical(a) === canonical(b);
}

// The current text of an organization's forms in use, in their order.
export async function fetchCurrentFormTexts(organizationId: string, placement?: FormPlacement): Promise<CurrentFormText[]> {
  let query = supabase
    .from('current_form_texts')
    .select(
      'slug, form_name, form_version_id, version, title, subtitle, sections, agreement_label, ' +
        'placement, response, validity, checkout_acceptance, position',
    )
    .eq('organization_id', organizationId)
    .order('position')
    .order('form_name');
  if (placement) query = query.eq('placement', placement);
  const { data } = await query;
  return (data ?? []) as unknown as CurrentFormText[];
}

/** How long a signature on a form lasts, as the signer is told it. */
export function validityPhrase(validity: FormValidity | null) {
  return validity === 'once' ? 'once' : validity === 'per_order' ? 'for each order' : 'once each calendar year';
}
