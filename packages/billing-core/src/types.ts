export type PricingModel = 'per_unit' | 'graduated' | 'volume' | 'package';

/** A decimal number written as text, e.g. "0.0023". */
export type DecimalString = string;

export interface Tier {
  /** Inclusive upper bound of the tier in units, as a decimal string; null means "no upper bound". */
  upTo: DecimalString | null;
  /** Price per unit in dollars, as a decimal string. */
  unitPrice: DecimalString;
}

export interface MeterRule {
  model: PricingModel;
  /** Used by per_unit. Price per unit in dollars, as a decimal string. */
  unitPrice?: DecimalString;
  /** Used by graduated and volume. */
  tiers?: Tier[];
  /** Used by package: units per package and price per package in dollars, as decimal strings. */
  packageSize?: DecimalString;
  packagePrice?: DecimalString;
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
  quantity: DecimalString;
  amountCents: bigint;
}

export interface RatedInvoice {
  lines: InvoiceLine[];
  totalCents: bigint;
}

export interface UsageEvent {
  idempotencyKey: string;
  customerId: string;
  meter: string;
  quantity: number;
  occurredAt: string;
}

export type LineKind = 'base' | 'usage' | 'proration_credit' | 'proration_charge' | 'adjustment';

/** The part of a customer's subscription inside one billing period, already clipped to the period. */
export interface Segment {
  plan: Plan;
  start: Date;
  end: Date;
  usage: Record<string, DecimalString>;
}

export interface DocumentLine {
  kind: LineKind;
  description: string;
  planId: string;
  segmentStart: Date;
  segmentEnd: Date;
  meter: string | null;
  quantity: DecimalString;
  amountCents: bigint;
}

export interface RatedDocument {
  lines: DocumentLine[];
  totalCents: bigint;
  /** Usage of meters a segment's plan does not price: never billed, reported so it is not lost silently. */
  unpriced: { segmentStart: Date; meter: string; quantity: DecimalString }[];
}
