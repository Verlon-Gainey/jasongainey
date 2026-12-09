// Turning qualifying bookings into what is owed.
//
// Five shapes, all integer arithmetic:
//
//   percentage            a rate of each booking's commissionable amount
//   percentage, tiered    the same, at whichever rate the PERIOD's total
//                         revenue falls into. The band is chosen once for the
//                         whole period, so each line is still a plain
//                         percentage and the lines still add up
//   per_booking           a flat amount for each qualifying booking
//   per_period            a flat amount once, whatever the volume
//   minimum / cap         a floor or ceiling on the period's total
//
// The one rule everything here protects: the figures printed in the table add
// up to the total printed underneath it. The legacy script rounded its rows
// for display but summed unrounded floats, so its table didn't agree with its
// own total, and that is in the handoff as a defect to not repeat.
//
// Minimums, caps and per-period fees are period-level, not per-booking, so
// they cannot be folded into a line without breaking that. They become their
// own visible ADJUSTMENT lines instead — "Monthly minimum adjustment
// +$12.50" — which keeps the sum honest and, more usefully, shows an admin
// exactly why the total isn't simply the rate times the revenue.

import { feeCents, type CommissionLine } from './math.ts';

export type CommissionMethod = 'percentage' | 'per_booking' | 'per_period';

export interface Tier {
  min_revenue_cents: number;
  rate_bps: number;
}

export interface PlanCalculation {
  method: CommissionMethod;
  rate_bps: number | null;
  tiers: Tier[] | null;
  amount_cents: number | null;
  minimum_cents: number | null;
  cap_cents: number | null;
}

/** A line before it has been priced: the commissionable amount is known, what's owed is not. */
export interface PricedBooking {
  lessonDate: string;
  orderRef: string;
  category: string;
  unitPriceCents: number;
}

export interface CalculationResult {
  /** Booking lines, now with what each one owes. */
  lines: CommissionLine[];
  /** Period-level lines: a per-period fee, a minimum top-up, a cap reduction. */
  adjustments: CommissionLine[];
  totalRevenueCents: number;
  totalCommissionCents: number;
  /** The rate actually used, for the report's own record. Null when not a percentage. */
  effectiveRateBps: number | null;
}

/**
 * The rate for a period, given what it earned. Tiers are bands by the
 * period's total revenue: the highest band whose floor the revenue reaches
 * wins. Falls back to the plain rate when a plan has no tiers.
 */
export function rateForRevenue(
  tiers: Tier[] | null | undefined,
  plainRateBps: number | null,
  revenueCents: number,
): number {
  if (!tiers || tiers.length === 0) return plainRateBps ?? 0;
  const applicable = tiers
    .filter((tier) => revenueCents >= tier.min_revenue_cents)
    .sort((a, b) => a.min_revenue_cents - b.min_revenue_cents)
    .at(-1);
  // Revenue below every band: the lowest band's rate, so a quiet month is
  // charged at the starting rate rather than at nothing.
  return applicable?.rate_bps ?? tiers.sort((a, b) => a.min_revenue_cents - b.min_revenue_cents)[0].rate_bps;
}

const adjustment = (on: string, label: string, cents: number): CommissionLine => ({
  lessonDate: on,
  orderRef: '',
  category: label,
  unitPriceCents: 0,
  feeCents: cents,
});

/**
 * Prices a period.
 *
 * `periodEndOn` dates the adjustment lines — they belong to the period as a
 * whole rather than to any day in it, so they sit at its end.
 */
export function calculate(
  bookings: PricedBooking[],
  plan: PlanCalculation,
  periodEndOn: string,
): CalculationResult {
  const totalRevenueCents = bookings.reduce((sum, booking) => sum + booking.unitPriceCents, 0);

  let effectiveRateBps: number | null = null;
  let lines: CommissionLine[];

  if (plan.method === 'percentage') {
    // Chosen once, from the whole period, then applied line by line.
    effectiveRateBps = rateForRevenue(plan.tiers, plan.rate_bps, totalRevenueCents);
    const rate = effectiveRateBps;
    lines = bookings.map((booking) => ({ ...booking, feeCents: feeCents(booking.unitPriceCents, rate) }));
  } else if (plan.method === 'per_booking') {
    const each = plan.amount_cents ?? 0;
    lines = bookings.map((booking) => ({ ...booking, feeCents: each }));
  } else {
    // per_period: nothing is owed per booking; the fee is one period line.
    lines = bookings.map((booking) => ({ ...booking, feeCents: 0 }));
  }

  const adjustments: CommissionLine[] = [];

  if (plan.method === 'per_period') {
    adjustments.push(adjustment(periodEndOn, 'Period fee', plan.amount_cents ?? 0));
  }

  const beforeLimits =
    lines.reduce((sum, line) => sum + line.feeCents, 0) +
    adjustments.reduce((sum, line) => sum + line.feeCents, 0);

  // A minimum tops the period up; a cap brings it back down. Either way the
  // difference is its own line, so the column still adds up to the total.
  if (plan.minimum_cents !== null && plan.minimum_cents !== undefined && beforeLimits < plan.minimum_cents) {
    adjustments.push(adjustment(periodEndOn, 'Minimum adjustment', plan.minimum_cents - beforeLimits));
  } else if (plan.cap_cents !== null && plan.cap_cents !== undefined && beforeLimits > plan.cap_cents) {
    adjustments.push(adjustment(periodEndOn, 'Cap adjustment', plan.cap_cents - beforeLimits));
  }

  const totalCommissionCents =
    lines.reduce((sum, line) => sum + line.feeCents, 0) +
    adjustments.reduce((sum, line) => sum + line.feeCents, 0);

  return { lines, adjustments, totalRevenueCents, totalCommissionCents, effectiveRateBps };
}

/** Whether a booking's amount falls inside a plan's price range. */
export function withinPriceRange(
  amountCents: number,
  minPriceCents: number | null,
  maxPriceCents: number | null,
): boolean {
  if (minPriceCents !== null && minPriceCents !== undefined && amountCents < minPriceCents) return false;
  if (maxPriceCents !== null && maxPriceCents !== undefined && amountCents > maxPriceCents) return false;
  return true;
}
