import { decCompare, parseDecimal } from './decimal';
import type { Dec } from './decimal';
import type { MeterRule } from './types';

export class PlanDefinitionError extends Error {
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(`${path}: ${message}`);
    this.name = 'PlanDefinitionError';
  }
}

const ZERO = parseDecimal('0');

function decimalAt(value: unknown, path: string): Dec {
  if (typeof value !== 'string') {
    throw new PlanDefinitionError(path, 'must be a decimal string');
  }
  try {
    return parseDecimal(value);
  } catch {
    throw new PlanDefinitionError(path, 'must be a decimal string');
  }
}

function nonNegative(value: unknown, path: string): Dec {
  const d = decimalAt(value, path);
  if (decCompare(d, ZERO) < 0) throw new PlanDefinitionError(path, 'must not be negative');
  return d;
}

function positive(value: unknown, path: string): Dec {
  const d = decimalAt(value, path);
  if (decCompare(d, ZERO) < 0) throw new PlanDefinitionError(path, 'must not be negative');
  if (decCompare(d, ZERO) === 0) throw new PlanDefinitionError(path, 'must be greater than 0');
  return d;
}

/** Throws PlanDefinitionError if the rule cannot be rated correctly. */
export function validateMeterRule(rule: MeterRule, path = 'rule'): void {
  switch (rule.model) {
    case 'per_unit':
      nonNegative(rule.unitPrice, `${path}.unitPrice`);
      return;

    case 'graduated':
    case 'volume': {
      const tiers = rule.tiers;
      if (!Array.isArray(tiers) || tiers.length === 0) {
        throw new PlanDefinitionError(`${path}.tiers`, 'must have at least one tier');
      }
      let previous: Dec | null = null;
      tiers.forEach((tier, i) => {
        const tierPath = `${path}.tiers[${i}]`;
        if (typeof tier !== 'object' || tier === null) {
          throw new PlanDefinitionError(tierPath, 'must be an object');
        }
        nonNegative(tier.unitPrice, `${tierPath}.unitPrice`);
        const isLast = i === tiers.length - 1;
        if (isLast) {
          if (tier.upTo !== null) {
            throw new PlanDefinitionError(
              `${tierPath}.upTo`,
              'last tier must be open-ended (upTo: null)',
            );
          }
          return;
        }
        if (tier.upTo === null) {
          throw new PlanDefinitionError(`${tierPath}.upTo`, 'only the last tier may be open-ended');
        }
        const bound = positive(tier.upTo, `${tierPath}.upTo`);
        if (previous !== null && decCompare(bound, previous) <= 0) {
          throw new PlanDefinitionError(
            `${tierPath}.upTo`,
            "must be greater than the previous tier's upTo",
          );
        }
        previous = bound;
      });
      return;
    }

    case 'package':
      positive(rule.packageSize, `${path}.packageSize`);
      nonNegative(rule.packagePrice, `${path}.packagePrice`);
      return;

    default:
      throw new PlanDefinitionError(
        `${path}.model`,
        `unknown pricing model "${String((rule as { model: unknown }).model)}"`,
      );
  }
}
