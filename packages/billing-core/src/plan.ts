import { decCompare, parseDecimal } from './decimal';
import type { Dec } from './decimal';
import type { MeterRule, Plan } from './types';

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

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new PlanDefinitionError(path, 'must be a non-empty string');
  }
  return value;
}

const MAX_METER_KEY_LENGTH = 64;

/** Checks an untrusted plan definition (e.g. jsonb from the database) and returns it typed. Throws PlanDefinitionError. */
export function parsePlan(input: unknown): Plan {
  if (!isObject(input)) throw new PlanDefinitionError('plan', 'must be an object');
  const id = nonEmptyString(input.id, 'id');
  const name = nonEmptyString(input.name, 'name');
  const baseCents = input.baseCents;
  if (typeof baseCents !== 'number' || !Number.isSafeInteger(baseCents) || baseCents < 0) {
    throw new PlanDefinitionError('baseCents', 'must be a non-negative integer number of cents');
  }
  if (!isObject(input.meters)) throw new PlanDefinitionError('meters', 'must be an object');
  const meters: Record<string, MeterRule> = {};
  for (const [meter, rule] of Object.entries(input.meters)) {
    const path = `meters.${meter}`;
    // The same limit as the meter catalog and usage events, which store the key.
    if (meter.length < 1 || meter.length > MAX_METER_KEY_LENGTH) {
      throw new PlanDefinitionError(path, `meter key must be 1 to ${MAX_METER_KEY_LENGTH} characters`);
    }
    if (!isObject(rule)) throw new PlanDefinitionError(path, 'must be an object');
    validateMeterRule(rule as unknown as MeterRule, path);
    meters[meter] = rule as unknown as MeterRule;
  }
  return { id, name, baseCents, meters };
}
