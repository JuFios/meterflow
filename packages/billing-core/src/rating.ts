import type { InvoiceLine, MeterRule, Plan, RatedInvoice } from './types';

/** Converts a dollar amount for `units` units into whole cents. */
function cents(units: number, unitPrice: number): number {
  return Math.round(units * unitPrice * 100);
}

export function rateMeter(rule: MeterRule, quantity: number): number {
  switch (rule.model) {
    case 'per_unit':
      return cents(quantity, rule.unitPrice ?? 0);

    case 'graduated': {
      let remaining = quantity;
      let previousBound = 0;
      let total = 0;
      for (const tier of rule.tiers ?? []) {
        if (remaining <= 0) break;
        const size = tier.upTo === null ? remaining : Math.min(remaining, tier.upTo - previousBound);
        total += cents(size, tier.unitPrice);
        remaining -= size;
        previousBound = tier.upTo ?? previousBound;
      }
      return total;
    }

    case 'volume': {
      const tier = (rule.tiers ?? []).find((t) => t.upTo === null || quantity <= t.upTo);
      return tier ? cents(quantity, tier.unitPrice) : 0;
    }

    case 'package': {
      const size = rule.packageSize ?? 1;
      return cents(Math.ceil(quantity / size), rule.packagePrice ?? 0);
    }
  }
}

export function ratePlan(plan: Plan, usage: Record<string, number>): RatedInvoice {
  const lines: InvoiceLine[] = [{ description: `${plan.name} base fee`, quantity: 1, amountCents: plan.baseCents }];
  for (const [meter, rule] of Object.entries(plan.meters)) {
    const quantity = usage[meter] ?? 0;
    if (quantity <= 0) continue;
    lines.push({ description: `Usage: ${meter}`, quantity, amountCents: rateMeter(rule, quantity) });
  }
  return { lines, totalCents: lines.reduce((sum, l) => sum + l.amountCents, 0) };
}
