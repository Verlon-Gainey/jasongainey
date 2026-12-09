// Location usage fee math and formatting. Pure functions, no I/O.
// All money is integer cents; the fee rate is basis points (1000 = 10%).

export interface CommissionLine {
  /** Local date, YYYY-MM-DD, already on the plan's clock. */
  lessonDate: string;
  /** The order as the customer knows it. Empty for an adjustment line. */
  orderRef: string;
  /** What the report prints in its description column. */
  category: string;
  /** The commissionable amount this line is based on. Zero for an adjustment. */
  unitPriceCents: number;
  /** What is owed on this line. */
  feeCents: number;
}

export interface CommissionSummary {
  /** Qualifying bookings. Adjustment lines are not bookings and aren't counted. */
  totalLessons: number;
  totalRevenueCents: number;
  totalFeesCents: number;
}

/** Split an order total across n lessons so the parts add back exactly (e.g. 25000/3 -> 8334, 8333, 8333). */
export function splitCents(totalCents: number, n: number): number[] {
  if (!Number.isInteger(totalCents) || !Number.isInteger(n) || n < 1) {
    throw new Error(`splitCents: bad input total=${totalCents} n=${n}`);
  }
  const base = Math.floor(totalCents / n);
  const remainder = totalCents - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < remainder ? 1 : 0));
}

/** Fee for one lesson, rounded half-up to the cent. */
export function feeCents(unitPriceCents: number, rateBps: number): number {
  if (!Number.isInteger(unitPriceCents) || !Number.isInteger(rateBps)) {
    throw new Error(`feeCents: expected integers, got ${unitPriceCents}, ${rateBps}`);
  }
  return Math.floor((unitPriceCents * rateBps + 5000) / 10000);
}

/** Totals are sums of the rounded lines, so the report table always adds up to the total. */
export function summarize(lines: CommissionLine[]): CommissionSummary {
  return {
    totalLessons: lines.length,
    totalRevenueCents: lines.reduce((s, l) => s + l.unitPriceCents, 0),
    totalFeesCents: lines.reduce((s, l) => s + l.feeCents, 0),
  };
}

/** 4750 -> "$47.50", 123456 -> "$1,234.56" */
export function formatUsd(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign}$${dollars}.${String(abs % 100).padStart(2, "0")}`;
}

/** "2026-08-18" -> "8/18/2026". Works on the date string, so no timezone can shift it. */
export function formatDate(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m) throw new Error(`formatDate: expected YYYY-MM-DD, got "${isoDate}"`);
  return `${Number(m[2])}/${Number(m[3])}/${m[1]}`;
}

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** (2026, 8) -> "August 2026" */
export function monthLabel(year: number, month: number): string {
  return `${MONTHS[month - 1]} ${year}`;
}

/**
 * The invoice number for a period. The suffix comes from commission_period():
 * an unpadded month ("8"), a quarter ("Q3"), or empty for a whole year.
 *
 *   ("PG", 2026, "8")  -> "PG-2026-8"    — the legacy form, exactly
 *   ("PG", 2026, "Q3") -> "PG-2026-Q3"
 *   ("PG", 2026, "")   -> "PG-2026"
 *
 * The monthly form is unpadded on purpose: an existing accounts history is
 * keyed on it, and padding it would start a second, unrelated run of numbers.
 */
export function invoiceNumber(prefix: string, year: number, suffix: string): string {
  return suffix ? `${prefix}-${year}-${suffix}` : `${prefix}-${year}`;
}
