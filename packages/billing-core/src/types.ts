export type PricingModel = 'per_unit' | 'graduated' | 'volume' | 'package';

export interface Tier {
  /** Inclusive upper bound of the tier in units; null means "no upper bound". */
  upTo: number | null;
  /** Price per unit in dollars. */
  unitPrice: number;
}

export interface MeterRule {
  model: PricingModel;
  /** Used by per_unit. */
  unitPrice?: number;
  /** Used by graduated and volume. */
  tiers?: Tier[];
  /** Used by package: units per package and price per package in dollars. */
  packageSize?: number;
  packagePrice?: number;
}

export interface Plan {
  id: string;
  name: string;
  /** Recurring fee per billing period, in cents. */
  baseCents: number;
  meters: Record<string, MeterRule>;
}

export interface InvoiceLine {
  description: string;
  quantity: number;
  amountCents: number;
}

export interface RatedInvoice {
  lines: InvoiceLine[];
  totalCents: number;
}

export interface UsageEvent {
  idempotencyKey: string;
  customerId: string;
  meter: string;
  quantity: number;
  occurredAt: string;
}
