import {
  Dec,
  decAdd,
  decCeilDiv,
  decCompare,
  decMin,
  decMul,
  decSub,
  parseDecimal,
  roundToCents,
} from './decimal';
import { validateMeterRule } from './plan';
import type { DecimalString, InvoiceLine, MeterRule, Plan, RatedInvoice } from './types';

const ZERO: Dec = { units: 0n, scale: 0 };

/**
 * Rates a quantity exactly in dollars and rounds to whole cents once, at the end of the line
 * (half away from zero).
 */
export function rateMeter(rule: MeterRule, quantityText: DecimalString): bigint {
  validateMeterRule(rule);
  const quantity = parseDecimal(quantityText);
  if (quantity.units < 0n) throw new RangeError('quantity must not be negative');
  if (quantity.units === 0n) return 0n;

  switch (rule.model) {
    case 'per_unit':
      return roundToCents(decMul(quantity, parseDecimal(rule.unitPrice ?? '0')));

    case 'graduated': {
      let remaining = quantity;
      let previousBound = ZERO;
      let total = ZERO;
      for (const tier of rule.tiers ?? []) {
        if (decCompare(remaining, ZERO) <= 0) break;
        let units = remaining;
        if (tier.upTo !== null) {
          const upTo = parseDecimal(tier.upTo);
          units = decMin(remaining, decSub(upTo, previousBound));
          previousBound = upTo;
        }
        total = decAdd(total, decMul(units, parseDecimal(tier.unitPrice)));
        remaining = decSub(remaining, units);
      }
      return roundToCents(total);
    }

    case 'volume': {
      const tiers = rule.tiers ?? [];
      const tier = tiers.find((t) => t.upTo === null || decCompare(quantity, parseDecimal(t.upTo)) <= 0);
      return tier ? roundToCents(decMul(quantity, parseDecimal(tier.unitPrice))) : 0n;
    }

    case 'package': {
      const packages = decCeilDiv(quantity, parseDecimal(rule.packageSize ?? '1'));
      const price = parseDecimal(rule.packagePrice ?? '0');
      return roundToCents(decMul({ units: packages, scale: 0 }, price));
    }
  }
}

export function ratePlan(plan: Plan, usage: Record<string, DecimalString>): RatedInvoice {
  const lines: InvoiceLine[] = [
    { description: `${plan.name} base fee`, quantity: '1', amountCents: BigInt(plan.baseCents) },
  ];
  for (const [meter, rule] of Object.entries(plan.meters)) {
    validateMeterRule(rule, `meters.${meter}`);
    const quantity = usage[meter] ?? '0';
    if (decCompare(parseDecimal(quantity), ZERO) <= 0) continue;
    lines.push({ description: `Usage: ${meter}`, quantity, amountCents: rateMeter(rule, quantity) });
  }
  return { lines, totalCents: lines.reduce((sum, l) => sum + l.amountCents, 0n) };
}
