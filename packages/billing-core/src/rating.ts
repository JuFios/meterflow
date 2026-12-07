import { validateMeterRule } from './plan';
import type { DecimalString, InvoiceLine, MeterRule, Plan, RatedInvoice } from './types';

/** Converts a dollar amount for `units` units into whole cents. */
function cents(units: number, unitPrice: number): number {
  return Math.round(units * unitPrice * 100);
}

export function rateMeter(rule: MeterRule, quantityText: DecimalString): bigint {
  validateMeterRule(rule);
  const quantity = Number(quantityText);
  switch (rule.model) {
    case 'per_unit':
      return BigInt(cents(quantity, Number(rule.unitPrice ?? 0)));

    case 'graduated': {
      let remaining = quantity;
      let previousBound = 0;
      let total = 0;
      for (const tier of rule.tiers ?? []) {
        if (remaining <= 0) break;
        const upTo = tier.upTo === null ? null : Number(tier.upTo);
        const size = upTo === null ? remaining : Math.min(remaining, upTo - previousBound);
        total += cents(size, Number(tier.unitPrice));
        remaining -= size;
        previousBound = upTo ?? previousBound;
      }
      return BigInt(total);
    }

    case 'volume': {
      const tier = (rule.tiers ?? []).find((t) => t.upTo === null || quantity <= Number(t.upTo));
      return tier ? BigInt(cents(quantity, Number(tier.unitPrice))) : 0n;
    }

    case 'package': {
      const size = Number(rule.packageSize ?? 1);
      return BigInt(cents(Math.ceil(quantity / size), Number(rule.packagePrice ?? 0)));
    }
  }
}

export function ratePlan(plan: Plan, usage: Record<string, DecimalString>): RatedInvoice {
  const lines: InvoiceLine[] = [
    { description: `${plan.name} base fee`, quantity: '1', amountCents: BigInt(plan.baseCents) },
  ];
  for (const [meter, rule] of Object.entries(plan.meters)) {
    const quantity = usage[meter] ?? '0';
    if (Number(quantity) <= 0) continue;
    lines.push({ description: `Usage: ${meter}`, quantity, amountCents: rateMeter(rule, quantity) });
  }
  return { lines, totalCents: lines.reduce((sum, l) => sum + l.amountCents, 0n) };
}
