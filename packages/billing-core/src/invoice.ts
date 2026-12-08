import { decAdd, decCompare, decSub, formatDecimal, parseDecimal } from './decimal';
import type { Dec } from './decimal';
import { periodFor } from './period';
import type { Period } from './period';
import { validateMeterRule } from './plan';
import { prorate } from './proration';
import { rateMeter } from './rating';
import type { DecimalString, DocumentLine, RatedDocument, Segment } from './types';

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

export interface BilledLine {
  planId: string;
  segmentStart: Date;
  segmentEnd: Date;
  meter: string;
  quantity: DecimalString;
  amountCents: bigint;
}

interface KeyTotals {
  planId: string;
  segmentStart: Date;
  segmentEnd: Date;
  meter: string;
  quantity: Dec;
  amountCents: bigint;
}

function usageKey(line: { planId: string; segmentStart: Date; segmentEnd: Date; meter: string }): string {
  return JSON.stringify([line.planId, line.segmentStart.getTime(), line.segmentEnd.getTime(), line.meter]);
}

/**
 * Adjustment lines (kind 'adjustment') for every usage key whose current quantity or amount differs from what was
 * billed. A key is (plan, segment start, segment end, meter). Billed lines are summed per key, so earlier
 * adjustments count as billed. Keys come in the order of the current usage lines, then billed-only keys in billed
 * order, whose current value is zero.
 */
export function adjustmentLines(current: DocumentLine[], billed: BilledLine[]): DocumentLine[] {
  const keys = new Map<string, { current: KeyTotals | null; billed: KeyTotals | null }>();
  const slot = (key: string) => {
    let entry = keys.get(key);
    if (!entry) {
      entry = { current: null, billed: null };
      keys.set(key, entry);
    }
    return entry;
  };
  const add = (existing: KeyTotals | null, line: BilledLine): KeyTotals => ({
    planId: line.planId,
    segmentStart: line.segmentStart,
    segmentEnd: line.segmentEnd,
    meter: line.meter,
    quantity: decAdd(existing ? existing.quantity : ZERO, parseDecimal(line.quantity)),
    amountCents: (existing ? existing.amountCents : 0n) + line.amountCents,
  });
  for (const line of current) {
    if (line.kind !== 'usage' || line.meter === null) continue;
    const entry = slot(usageKey({ ...line, meter: line.meter }));
    entry.current = add(entry.current, { ...line, meter: line.meter });
  }
  for (const line of billed) {
    const entry = slot(usageKey(line));
    entry.billed = add(entry.billed, line);
  }
  const lines: DocumentLine[] = [];
  for (const { current: now, billed: before } of keys.values()) {
    const key = (now ?? before) as KeyTotals;
    const quantity = decSub(now ? now.quantity : ZERO, before ? before.quantity : ZERO);
    const amountCents = (now ? now.amountCents : 0n) - (before ? before.amountCents : 0n);
    if (decCompare(quantity, ZERO) === 0 && amountCents === 0n) continue;
    lines.push({
      kind: 'adjustment',
      description: `Usage adjustment: ${key.meter}`,
      planId: key.planId,
      segmentStart: key.segmentStart,
      segmentEnd: key.segmentEnd,
      meter: key.meter,
      quantity: formatDecimal(quantity),
      amountCents,
    });
  }
  return lines;
}
