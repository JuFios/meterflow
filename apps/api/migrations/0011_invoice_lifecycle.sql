-- Invoice lifecycle, enforced by the database: draft -> issued -> void.
--
--   * A document is always inserted as a draft. Only a draft may change (its total and its lines), and it becomes
--     issued only when its total equals the sum of its lines.
--   * An issued invoice cannot change except by being voided; a void one cannot change at all.
--   * Lines of a document that is not a draft cannot be inserted, changed or deleted.
--   * Documents are never deleted; an issued one is voided instead. A void invoice no longer occupies its period,
--     so the period can be billed again.
-- The checks live in triggers, so they hold for every writer: the API, a script, or a person with a SQL console.
--
-- Invoices that exist before this migration were written by the starter, which only ever used the status 'final'.
-- They become issued. Any other status is not guessed at; the migration refuses to run. List them with:
--   SELECT id, status FROM invoices WHERE status <> 'final';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM invoices WHERE status <> 'final') THEN
    RAISE EXCEPTION 'invoices has statuses other than final; review them before migrating';
  END IF;
END
$$;

ALTER TABLE invoices ADD COLUMN issued_at timestamptz;
ALTER TABLE invoices ADD COLUMN voided_at timestamptz;
UPDATE invoices SET status = 'issued', issued_at = created_at;

ALTER TABLE invoices
  ADD CONSTRAINT invoices_status CHECK (status IN ('draft', 'issued', 'void')),
  ADD CONSTRAINT invoices_status_times CHECK (
    (status = 'draft' AND issued_at IS NULL AND voided_at IS NULL)
    OR (status = 'issued' AND issued_at IS NOT NULL AND voided_at IS NULL)
    OR (status = 'void' AND issued_at IS NOT NULL AND voided_at IS NOT NULL)
  );

-- A voided invoice no longer occupies its period, so a later run can issue a new one.
DROP INDEX invoices_one_per_period;
CREATE UNIQUE INDEX invoices_one_per_period ON invoices (tenant_id, customer_id, period_start) WHERE status <> 'void';

-- Lines say what they are and which plan and time span they cover. Legacy lines are classified from the text the
-- starter wrote, and cover the whole period of their invoice under the plan the customer had at its start.
ALTER TABLE invoice_lines
  ADD COLUMN kind text,
  ADD COLUMN meter text,
  ADD COLUMN plan_id text,
  ADD COLUMN segment_start timestamptz,
  ADD COLUMN segment_end timestamptz;

UPDATE invoice_lines l
   SET kind = CASE WHEN l.description LIKE '% base fee' THEN 'base' ELSE 'usage' END,
       meter = substring(l.description from '^Usage: (.+)$'),
       segment_start = i.period_start,
       segment_end = i.period_end,
       plan_id = (
         SELECT s.plan_id FROM subscriptions s
          WHERE s.tenant_id = i.tenant_id AND s.customer_id = i.customer_id
            AND s.started_at <= i.period_start AND (s.ended_at IS NULL OR s.ended_at > i.period_start)
          ORDER BY s.started_at DESC, s.id DESC
          LIMIT 1
       )
  FROM invoices i
 WHERE i.tenant_id = l.tenant_id AND i.id = l.invoice_id;

ALTER TABLE invoice_lines
  ALTER COLUMN kind SET NOT NULL,
  ADD CONSTRAINT invoice_lines_kind CHECK (
    kind IN ('base', 'usage', 'proration_credit', 'proration_charge', 'adjustment')
  ),
  ADD CONSTRAINT invoice_lines_segment CHECK (
    (segment_start IS NULL) = (segment_end IS NULL) AND (segment_start IS NULL OR segment_start < segment_end)
  ),
  ADD CONSTRAINT invoice_lines_tenant_plan_fkey FOREIGN KEY (tenant_id, plan_id) REFERENCES plans (tenant_id, id);

-- Every refusal uses SQLSTATE 23000 (integrity_constraint_violation).
CREATE FUNCTION invoices_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'an invoice is always inserted as a draft and issued afterwards'
        USING ERRCODE = 'integrity_constraint_violation';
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

CREATE TRIGGER invoices_guard BEFORE INSERT OR UPDATE OR DELETE ON invoices
  FOR EACH ROW EXECUTE FUNCTION invoices_guard();

-- The parent is read with FOR SHARE: a concurrent draft -> issued update locks the same row, so it either waits
-- for this line change and then sums it, or this change waits and then sees the invoice issued and is refused.
-- Either way the total check cannot miss a line. A line whose invoice does not exist is left to the foreign key,
-- which refuses it with its own error.
CREATE FUNCTION invoice_lines_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  parent_status text;
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    SELECT i.status INTO parent_status FROM public.invoices i
     WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.invoice_id FOR SHARE;
    IF FOUND AND parent_status <> 'draft' THEN
      RAISE EXCEPTION 'lines can change only while their invoice is a draft'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND (OLD.tenant_id, OLD.invoice_id) IS DISTINCT FROM (NEW.tenant_id, NEW.invoice_id)) THEN
    SELECT i.status INTO parent_status FROM public.invoices i
     WHERE i.tenant_id = OLD.tenant_id AND i.id = OLD.invoice_id FOR SHARE;
    IF FOUND AND parent_status <> 'draft' THEN
      RAISE EXCEPTION 'lines can change only while their invoice is a draft'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER invoice_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON invoice_lines
  FOR EACH ROW EXECUTE FUNCTION invoice_lines_guard();

-- The application role may move an invoice along its lifecycle and rewrite the lines of a draft; the triggers
-- decide which of those writes are allowed. INSERT on invoice_lines is table-wide, so it covers the new columns.
GRANT UPDATE (status, total_cents, issued_at, voided_at) ON invoices TO meterflow_app;
GRANT DELETE ON invoice_lines TO meterflow_app;
