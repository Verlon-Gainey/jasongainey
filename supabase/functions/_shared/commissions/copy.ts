// The wording a usage fee report goes out with.
//
// Two functions resolve this — the one that builds a draft and the one that
// resets a report's wording back to its template — so the placeholders are
// interpreted in exactly one place. A template that filled in differently
// depending on which button was pressed would be a nasty thing to debug.
//
// Templates live on the location's setup and are written generically, so a
// location added later reads correctly without anything being rewritten. The
// resolved text is stored on the report, which is what actually goes out.

export interface CopyContext {
  /** The location's own name, e.g. "Port Gamble Heritage Park". */
  location: string;
  /** The report period, e.g. "August 2026". */
  monthYear: string;
  /** The organization being billed, as it appears on the invoice. */
  organization: string;
  /** e.g. "PG-2026-8". */
  invoiceNumber: string;
}

/** What an admin may put in a template, shown next to the fields on screen. */
export const PLACEHOLDERS = ['{{Location}}', '{{MonthYear}}', '{{Organization}}', '{{InvoiceNumber}}'] as const;

/**
 * Fills a template in. Unknown placeholders are left exactly as typed rather
 * than blanked: a mistyped `{{Locaton}}` showing up in the draft is obvious,
 * whereas an empty gap in a sentence is easy to send without noticing.
 */
export function fillTemplate(template: string, context: CopyContext): string {
  return (template ?? '')
    .replaceAll('{{Location}}', context.location)
    .replaceAll('{{MonthYear}}', context.monthYear)
    .replaceAll('{{Organization}}', context.organization)
    .replaceAll('{{InvoiceNumber}}', context.invoiceNumber);
}

/** The templates a location's setup holds. */
export interface CopyTemplates {
  report_title_template: string;
  invoice_description_template: string;
  report_email_subject: string;
  report_email_body: string;
  invoice_email_subject: string;
  invoice_email_body: string;
}

/** The wording stored on a report, ready to print and send. */
export interface ResolvedCopy {
  report_title: string;
  invoice_description: string;
  report_email_subject: string;
  report_email_body: string;
  invoice_email_subject: string;
  invoice_email_body: string;
}

export function resolveCopy(templates: CopyTemplates, context: CopyContext): ResolvedCopy {
  return {
    report_title: fillTemplate(templates.report_title_template, context),
    invoice_description: fillTemplate(templates.invoice_description_template, context),
    report_email_subject: fillTemplate(templates.report_email_subject, context),
    report_email_body: fillTemplate(templates.report_email_body, context),
    invoice_email_subject: fillTemplate(templates.invoice_email_subject, context),
    invoice_email_body: fillTemplate(templates.invoice_email_body, context),
  };
}
