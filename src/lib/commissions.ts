// Commission management (migrations 0044-0053): the shapes the Commissions
// screens work with, and the small formatters they share.

export type CommissionBasis = 'service_provided' | 'sale_completed';
export type CommissionPeriod = 'monthly' | 'quarterly' | 'annually';
export type CommissionMethod = 'percentage' | 'per_booking' | 'per_period';
export type CommissionStatus = 'draft' | 'approved' | 'sending' | 'sent' | 'failed';

export interface Payee {
  name: string;
  lines: string[];
}

export interface Tier {
  min_revenue_cents: number;
  rate_bps: number;
}

export interface CommissionPlan {
  id: string;
  /**
   * Null: a template — inert, never billed, there to be copied.
   * Set: a plan this organization owns outright.
   */
  organization_id: string | null;
  /** The template this was copied from, for reference only. */
  template_id: string | null;
  name: string;
  description: string | null;
  active: boolean;
  basis: CommissionBasis;
  period: CommissionPeriod;
  timezone: string;
  payee: Payee;
  invoice_prefix: string;
  method: CommissionMethod;
  rate_bps: number | null;
  tiers: Tier[] | null;
  amount_cents: number | null;
  minimum_cents: number | null;
  cap_cents: number | null;
  location_ids: string[];
  service_ids: string[];
  lesson_category_ids: string[];
  provider_ids: string[];
  package_ids: string[];
  customer_emails: string[];
  min_riders: number | null;
  max_riders: number | null;
  min_price_cents: number | null;
  max_price_cents: number | null;
  line_description_source: 'category' | 'service';
  /** Day of the month after a period ends on which its report is generated. */
  run_day: number;
  report_title_template: string;
  invoice_description_template: string;
  report_email_subject: string;
  report_email_body: string;
  invoice_email_subject: string;
  invoice_email_body: string;
  report_recipients: string[];
  invoice_recipient: string | null;
  approver_email: string | null;
  /** Set when the payee is an organization here, making what this bills their income. */
  payee_organization_id: string | null;
  /** Also count commission other organizations owe this one in the same period. */
  include_commission_income: boolean;
}

export interface CommissionCopy {
  report_title: string;
  invoice_description: string;
  report_email_subject: string;
  report_email_body: string;
  invoice_email_subject: string;
  invoice_email_body: string;
}

export interface CommissionReport extends CommissionCopy {
  id: string;
  plan_id: string;
  organization_id: string;
  period_start: string;
  period_end: string;
  period_label: string;
  year: number;
  period_index: number;
  invoice_number: string;
  invoice_date: string;
  total_bookings: number;
  total_revenue_cents: number;
  total_commission_cents: number;
  method: CommissionMethod;
  rate_bps: number | null;
  amount_cents: number | null;
  status: CommissionStatus;
  report_pdf_path: string | null;
  invoice_pdf_path: string | null;
  approved_at: string | null;
  report_sent_at: string | null;
  invoice_sent_at: string | null;
  last_error: string | null;
  created_at: string;
  copy_customized: boolean;
  commission_plans?: { name: string; payee: Payee; invoice_prefix: string; period: CommissionPeriod; basis: CommissionBasis } | null;
}

export interface CommissionLine {
  id: string;
  // external_event — the fee a host paid for a coach to work their event.
  kind: 'booking' | 'order' | 'income' | 'adjustment' | 'external_event';
  booking_id: string | null;
  occurred_on: string;
  order_ref: string;
  description: string;
  amount_cents: number;
  commission_cents: number;
  excluded: boolean;
  exclusion_note: string | null;
  problem: string | null;
}

export interface CommissionChoices {
  locations: { id: string; name: string }[];
  services: { id: string; name: string }[];
  lesson_categories: { id: string; name: string }[];
  coaches: { id: string; name: string }[];
  packages: { id: string; name: string }[];
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

export const BASIS_LABELS: Record<CommissionBasis, string> = {
  service_provided: 'Service provided — the day the lesson was taught',
  sale_completed: 'Sale completed — the day the order was paid',
};

export const PERIOD_LABELS: Record<CommissionPeriod, string> = {
  monthly: 'Monthly',
  quarterly: 'Quarterly',
  annually: 'Annually',
};

export const METHOD_LABELS: Record<CommissionMethod, string> = {
  percentage: 'Percentage of revenue',
  per_booking: 'Flat amount per booking',
  per_period: 'Flat amount per period',
};

export const STATUS_LABELS: Record<CommissionStatus, string> = {
  draft: 'Draft',
  approved: 'Approved, not yet sent',
  sending: 'Sending…',
  sent: 'Sent',
  failed: 'Delivery failed',
};

export const STATUS_CLASSES: Record<CommissionStatus, string> = {
  draft: 'bg-white/10 text-gray-200',
  approved: 'bg-brand-gold/20 text-brand-gold',
  sending: 'bg-blue-500/20 text-blue-300',
  sent: 'bg-green-500/20 text-green-300',
  failed: 'bg-red-500/20 text-red-300',
};

/** What an admin may put in a wording template. */
export const PLACEHOLDERS = ['{{Location}}', '{{MonthYear}}', '{{Organization}}', '{{InvoiceNumber}}'];

export const COPY_FIELDS: { key: keyof CommissionCopy; label: string; hint: string; long?: boolean }[] = [
  { key: 'report_title', label: 'Report heading', hint: 'Printed across the top of the report PDF.' },
  { key: 'invoice_description', label: 'Invoice description', hint: 'The single line item on the invoice PDF.' },
  { key: 'report_email_subject', label: 'Report email subject', hint: 'Subject of the email to whoever is owed.' },
  { key: 'report_email_body', label: 'Report email message', hint: 'Including the greeting.', long: true },
  { key: 'invoice_email_subject', label: 'Invoice email subject', hint: 'Subject of the email to your books.' },
  { key: 'invoice_email_body', label: 'Invoice email message', hint: '', long: true },
];

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

/** 4750 -> "$47.50". Matches the PDF exactly. */
export function formatUsd(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${sign}$${dollars}.${String(abs % 100).padStart(2, '0')}`;
}

/** "2026-08-18" -> "8/18/2026", worked out on the string so no timezone can shift it. */
export function formatLocalDate(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) return isoDate;
  return `${Number(match[2])}/${Number(match[3])}/${match[1]}`;
}

export const formatRate = (bps: number) => `${Number((bps / 100).toFixed(2))}%`;

/** "10", "10%" or "10.25" -> 1025; null when it isn't a usable rate. */
export function rateToBps(value: string): number | null {
  const cleaned = value.replace(/[%\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const bps = Math.round(Number(cleaned) * 100);
  return bps >= 0 && bps <= 10000 ? bps : null;
}

/** How a plan's amount reads in a sentence. */
export function describeRate(plan: Pick<CommissionPlan, 'method' | 'rate_bps' | 'tiers' | 'amount_cents'>): string {
  if (plan.method === 'percentage') {
    if (plan.tiers && plan.tiers.length > 0) {
      return `${plan.tiers.map((t) => formatRate(t.rate_bps)).join(' / ')} by volume`;
    }
    return formatRate(plan.rate_bps ?? 0);
  }
  const amount = formatUsd(plan.amount_cents ?? 0);
  return plan.method === 'per_booking' ? `${amount} per booking` : `${amount} per period`;
}

// ---------------------------------------------------------------------------
// Periods
// ---------------------------------------------------------------------------

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

export function periodLabel(period: CommissionPeriod, year: number, index: number): string {
  if (period === 'monthly') return `${MONTHS[index - 1]} ${year}`;
  if (period === 'quarterly') return `Q${index} ${year}`;
  return String(year);
}

/**
 * The periods that can still be reported on: finished ones, newest first.
 * A period still running isn't finished, and a report is only ever run once
 * its period is over.
 */
export function reportablePeriods(period: CommissionPeriod, count = 12): { year: number; index: number; label: string }[] {
  const now = new Date();
  const year = now.getFullYear();
  const out: { year: number; index: number; label: string }[] = [];

  let cursorYear = year;
  let cursorIndex: number;
  if (period === 'monthly') {
    cursorIndex = now.getMonth(); // 0-indexed now == 1-indexed previous month
    if (cursorIndex === 0) {
      cursorIndex = 12;
      cursorYear -= 1;
    }
  } else if (period === 'quarterly') {
    cursorIndex = Math.floor(now.getMonth() / 3); // previous quarter, 1-indexed
    if (cursorIndex === 0) {
      cursorIndex = 4;
      cursorYear -= 1;
    }
  } else {
    cursorIndex = 1;
    cursorYear -= 1;
  }

  const wrap = period === 'monthly' ? 12 : period === 'quarterly' ? 4 : 1;
  for (let i = 0; i < count; i++) {
    out.push({ year: cursorYear, index: cursorIndex, label: periodLabel(period, cursorYear, cursorIndex) });
    if (period === 'annually') {
      cursorYear -= 1;
    } else {
      cursorIndex -= 1;
      if (cursorIndex === 0) {
        cursorIndex = wrap;
        cursorYear -= 1;
      }
    }
  }
  return out;
}

// Email addresses the way people actually paste them. Outlook and Gmail hand
// over a whole row of recipients as "Name <addr>, Name <addr>" on one line, so
// commas and semicolons separate addresses as surely as newlines do — but only
// outside quotes and angle brackets, since a display name may hold one.
// Outlook also writes "Last, First <addr>" without the quotes RFC 5322 asks
// for, so a fragment with no @ is rejoined to a bracketed address after it.
//
// Mirrors parseAddresses in the manage-commissions function, which is
// authoritative; this runs on blur so a field shows what will actually be
// saved. splitAddresses keeps the display name, which is what gets sent and
// what a recipient sees; bareAddresses drops it, for the qualifying customer
// list, which is matched against lower(customers.email).
function splitEntries(text: string): string[] {
  const fragments: string[] = [];
  let current = '';
  let quoted = false;
  let angled = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === '<') angled = true;
    else if (!quoted && ch === '>') angled = false;
    else if (!quoted && !angled && (ch === ',' || ch === ';' || ch === '\n')) {
      fragments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  fragments.push(current);

  const joined: string[] = [];
  for (const fragment of fragments) {
    const previous = joined[joined.length - 1];
    if (previous !== undefined && previous.trim() && !previous.includes('@') && fragment.includes('<')) {
      joined[joined.length - 1] = `${previous},${fragment}`;
    } else {
      joined.push(fragment);
    }
  }
  return joined;
}

function parseAddresses(value: string | string[]): { address: string; full: string }[] {
  const entries = Array.isArray(value) ? value : [value];
  const seen = new Set<string>();
  const parsed: { address: string; full: string }[] = [];
  for (const entry of entries) {
    for (const fragment of splitEntries(String(entry ?? ''))) {
      const bracketed = fragment.match(/<([^<>]*)>/);
      const address = (bracketed ? bracketed[1] : fragment).trim();
      if (!address || seen.has(address.toLowerCase())) continue;
      seen.add(address.toLowerCase());
      const name = bracketed ? fragment.slice(0, fragment.indexOf('<')).trim().replace(/"/g, '').trim() : '';
      parsed.push({ address, full: name ? `${/[,;<>]/.test(name) ? `"${name}"` : name} <${address}>` : address });
    }
  }
  return parsed;
}

export function splitAddresses(value: string | string[]): string[] {
  return parseAddresses(value).map((entry) => entry.full);
}

export function bareAddresses(value: string | string[]): string[] {
  return parseAddresses(value).map((entry) => entry.address);
}
