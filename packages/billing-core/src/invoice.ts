import { decCompare, parseDecimal } from './decimal';
import { periodFor } from './period';
import type { Period } from './period';
import { validateMeterRule } from './plan';
import { prorate } from './proration';
import { rateMeter } from './rating';
import type { DocumentLine, RatedDocument, Segment } from './types';

const DAY_MS = 86_400_000;
const ZERO = parseDecimal('0');

function describeDate(date: Date): string {
  return Number.isNaN(date.getTime()) ? 'Invalid Date' : date.toISOString();
}

function isUtcMidnight(date: Date): boolean {
  const t = date.getTime();
  return Number.isFinite(t) && ((t % DAY_MS) + DAY_MS) % DAY_MS === 0;
}

function dayCount(from: Date, to: Date): string {
  return String((to.getTime() - from.getTime()) / DAY_MS);
}

function validate(period: Period, segments: Segment[]): void {
  const expected = periodFor(period.start);
  if (!(period.end instanceof Date) || period.end.getTime() !== expected.end.getTime()) {
    throw new RangeError(
      `ratePeriod: period must be a UTC calendar month, got ${describeDate(period.start)} to ${describeDate(period.end)}`,
    );
  }
  if (period.start.getTime() !== expected.start.getTime()) {
    throw new RangeError(
      `ratePeriod: period must start at the first day of a UTC month, got ${describeDate(period.start)}`,
    );
  }
  let previousEnd: Date | null = null;
  segments.forEach((segment, i) => {
    const label = `segment ${i}`;
    for (const [name, value] of [
      ['start', segment.start],
      ['end', segment.end],
    ] as const) {
      if (!(value instanceof Date) || !isUtcMidnight(value)) {
        throw new RangeError(`ratePeriod: ${label} ${name} must be a valid date at midnight UTC`);
      }
    }
    if (segment.start.getTime() >= segment.end.getTime()) {
      throw new RangeError(
        `ratePeriod: ${label} start must be before its end, got ${describeDate(segment.start)} and ${describeDate(segment.end)}`,
      );
    }
    if (segment.start.getTime() < period.start.getTime() || segment.end.getTime() > period.end.getTime()) {
      throw new RangeError(`ratePeriod: ${label} must lie inside the period`);
    }
    if (previousEnd !== null && segment.start.getTime() < previousEnd.getTime()) {
      throw new RangeError(`ratePeriod: ${label} overlaps or precedes the previous segment`);
    }
    previousEnd = segment.end;
  });
}

function quantityOf(value: string, meter: string): boolean {
  const comparison = decCompare(parseDecimal(value), ZERO);
  if (comparison < 0) throw new RangeError(`ratePeriod: usage of ${meter} must not be negative`);
  return comparison > 0;
}

/**
 * Rates one UTC month made of subscription segments: fee lines of every segment first (a full-month start gets
 * the base fee and a credit for the unused days, a later start is charged for its own days), then usage lines
 * per segment. All amounts are integer cents.
 */
export function ratePeriod(period: Period, segments: Segment[]): RatedDocument {
  validate(period, segments);

  const lines: DocumentLine[] = [];
  const unpriced: RatedDocument['unpriced'] = [];

  for (const segment of segments) {
    const { plan, start, end } = segment;
    const base = BigInt(plan.baseCents);
    const common = {
      planId: plan.id,
      segmentStart: start,
      segmentEnd: end,
      meter: null,
    };
    if (start.getTime() === period.start.getTime()) {
      lines.push({
        ...common,
        kind: 'base',
        description: `${plan.name} base fee`,
        quantity: '1',
        amountCents: base,
      });
      if (end.getTime() < period.end.getTime()) {
        lines.push({
          ...common,
          kind: 'proration_credit',
          description: `Credit for unused days of ${plan.name}`,
          quantity: dayCount(end, period.end),
          amountCents: -prorate(base, end, period.end),
        });
      }
    } else {
      lines.push({
        ...common,
        kind: 'proration_charge',
        description: `${plan.name} from ${start.toISOString().slice(0, 10)}`,
        quantity: dayCount(start, end),
        amountCents: prorate(base, start, end),
      });
    }
  }

  for (const segment of segments) {
    const { plan, start, end, usage } = segment;
    for (const [meter, rule] of Object.entries(plan.meters)) {
      validateMeterRule(rule, `meters.${meter}`);
      const quantity = Object.prototype.hasOwnProperty.call(usage, meter) ? usage[meter] : '0';
      if (!quantityOf(quantity, meter)) continue;
      lines.push({
        kind: 'usage',
        description: `Usage: ${meter}`,
        planId: plan.id,
        segmentStart: start,
        segmentEnd: end,
        meter,
        quantity,
        amountCents: rateMeter(rule, quantity),
      });
    }
    for (const [meter, quantity] of Object.entries(usage)) {
      if (Object.prototype.hasOwnProperty.call(plan.meters, meter)) continue;
      if (quantityOf(quantity, meter)) unpriced.push({ segmentStart: start, meter, quantity });
    }
  }

  return {
    lines,
    totalCents: lines.reduce((sum, line) => sum + line.amountCents, 0n),
    unpriced,
  };
}
