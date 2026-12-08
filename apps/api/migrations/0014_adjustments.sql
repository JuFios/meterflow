-- Adjustment documents for late usage.
--
-- An issued invoice never changes. Usage that arrives after its month was invoiced is carried by a separate
-- invoice row of kind 'adjustment' that refers to the regular invoice (adjusts_invoice_id) and has a sequence
-- number (seq) among the adjustments of that invoice. Its lines hold the difference between what the period's
-- usage costs now and what was already billed, so they may be negative or zero. Existing invoices are regular.
--
-- Two rules are added to the invoices trigger, so they hold for every writer:
--   * An adjustment can only be inserted for an issued regular invoice of the same customer and period. The
--     referenced row is read FOR SHARE, so it cannot be voided between the check and the insert.
--   * A regular invoice cannot be voided while one of its adjustments is not void; void the adjustments first.
-- A regular invoice and its adjustments cover the same period, so only regular invoices occupy a period.

ALTER TABLE invoices
  ADD COLUMN kind text NOT NULL DEFAULT 'regular',
  ADD COLUMN adjusts_invoice_id bigint,
  ADD COLUMN seq int;

ALTER TABLE invoices
  ADD CONSTRAINT invoices_kind CHECK (kind IN ('regular', 'adjustment')),
  ADD CONSTRAINT invoices_adjustment_ref CHECK (
    (kind = 'adjustment') = (adjusts_invoice_id IS NOT NULL AND seq IS NOT NULL)
  ),
  ADD CONSTRAINT invoices_seq_positive CHECK (seq IS NULL OR seq >= 1),
  ADD CONSTRAINT invoices_adjusts_fkey FOREIGN KEY (tenant_id, adjusts_invoice_id) REFERENCES invoices (tenant_id, id),
  ADD CONSTRAINT invoices_adjustment_seq UNIQUE (adjusts_invoice_id, seq);

DROP INDEX invoices_one_per_period;
CREATE UNIQUE INDEX invoices_one_per_period ON invoices (tenant_id, customer_id, period_start)
  WHERE kind = 'regular' AND status <> 'void';

-- Every refusal uses SQLSTATE 23000 (integrity_constraint_violation).
CREATE OR REPLACE FUNCTION invoices_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  target record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'an invoice is always inserted as a draft and issued afterwards'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NEW.kind = 'adjustment' THEN
      -- A row that does not exist is left to the foreign key, which refuses it with its own error.
      SELECT i.kind, i.status, i.customer_id, i.period_start, i.period_end INTO target
        FROM public.invoices i
       WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.adjusts_invoice_id FOR SHARE;
      IF FOUND AND (
        target.kind <> 'regular'
        OR target.status <> 'issued'
        OR target.customer_id <> NEW.customer_id
        OR target.period_start <> NEW.period_start
        OR target.period_end <> NEW.period_end
      ) THEN
        RAISE EXCEPTION 'an adjustment must refer to an issued regular invoice of the same customer and period'
          USING ERRCODE = 'integrity_constraint_violation';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'invoices are never deleted; void an issued invoice instead'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  IF OLD.status = 'void' THEN
    RAISE EXCEPTION 'a void invoice cannot change' USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  IF OLD.status = 'issued' THEN
    -- Compared as whole rows, so a column added later is protected without touching this function.
    IF NEW.status <> 'void'
       OR (to_jsonb(NEW) - 'status' - 'voided_at') <> (to_jsonb(OLD) - 'status' - 'voided_at') THEN
      RAISE EXCEPTION 'an issued invoice can only be voided' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF OLD.kind = 'regular' AND EXISTS (
      SELECT 1 FROM public.invoices a
       WHERE a.tenant_id = OLD.tenant_id AND a.adjusts_invoice_id = OLD.id AND a.status <> 'void'
    ) THEN
      RAISE EXCEPTION 'an invoice cannot be voided while its adjustments are not void; void its adjustments first'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- OLD.status = 'draft'
  IF (to_jsonb(NEW) - 'status' - 'total_cents' - 'issued_at') <> (to_jsonb(OLD) - 'status' - 'total_cents' - 'issued_at') THEN
    RAISE EXCEPTION 'only the status, total and issue time of a draft can change'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.status NOT IN ('draft', 'issued') THEN
    RAISE EXCEPTION 'a draft can only stay a draft or be issued' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.status = 'issued' AND NEW.total_cents <> (
    SELECT coalesce(sum(l.amount_cents), 0) FROM public.invoice_lines l
     WHERE l.tenant_id = NEW.tenant_id AND l.invoice_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'an invoice can be issued only when its total equals the sum of its lines'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;
