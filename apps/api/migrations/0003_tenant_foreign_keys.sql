-- Ties every tenant-owned row to its tenant in the database: composite foreign keys that include tenant_id,
-- so a row can never reference another tenant's customer, plan or invoice.
-- Existing data that already crosses tenants is not deleted or repaired: the migration refuses to run instead.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM usage_events u WHERE NOT EXISTS (
    SELECT 1 FROM customers c WHERE c.tenant_id = u.tenant_id AND c.id = u.customer_id)) THEN
    RAISE EXCEPTION 'usage_events has rows whose customer belongs to another tenant or does not exist; fix them before migrating';
  END IF;
  IF EXISTS (SELECT 1 FROM subscriptions s WHERE NOT EXISTS (
    SELECT 1 FROM customers c WHERE c.tenant_id = s.tenant_id AND c.id = s.customer_id)) THEN
    RAISE EXCEPTION 'subscriptions has rows whose customer belongs to another tenant or does not exist; fix them before migrating';
  END IF;
  IF EXISTS (SELECT 1 FROM subscriptions s WHERE NOT EXISTS (
    SELECT 1 FROM plans p WHERE p.tenant_id = s.tenant_id AND p.id = s.plan_id)) THEN
    RAISE EXCEPTION 'subscriptions has rows whose plan belongs to another tenant or does not exist; fix them before migrating';
  END IF;
  IF EXISTS (SELECT 1 FROM invoices i WHERE NOT EXISTS (
    SELECT 1 FROM customers c WHERE c.tenant_id = i.tenant_id AND c.id = i.customer_id)) THEN
    RAISE EXCEPTION 'invoices has rows whose customer belongs to another tenant or does not exist; fix them before migrating';
  END IF;
  IF EXISTS (SELECT 1 FROM usage_events u WHERE NOT EXISTS (SELECT 1 FROM tenants t WHERE t.id = u.tenant_id)) THEN
    RAISE EXCEPTION 'usage_events has rows whose tenant does not exist; fix them before migrating';
  END IF;
  IF EXISTS (SELECT 1 FROM subscriptions s WHERE NOT EXISTS (SELECT 1 FROM tenants t WHERE t.id = s.tenant_id)) THEN
    RAISE EXCEPTION 'subscriptions has rows whose tenant does not exist; fix them before migrating';
  END IF;
  IF EXISTS (SELECT 1 FROM invoices i WHERE NOT EXISTS (SELECT 1 FROM tenants t WHERE t.id = i.tenant_id)) THEN
    RAISE EXCEPTION 'invoices has rows whose tenant does not exist; fix them before migrating';
  END IF;
  IF EXISTS (SELECT 1 FROM webhook_endpoints w WHERE NOT EXISTS (SELECT 1 FROM tenants t WHERE t.id = w.tenant_id)) THEN
    RAISE EXCEPTION 'webhook_endpoints has rows whose tenant does not exist; fix them before migrating';
  END IF;
  IF EXISTS (SELECT 1 FROM outbox o WHERE NOT EXISTS (SELECT 1 FROM tenants t WHERE t.id = o.tenant_id)) THEN
    RAISE EXCEPTION 'outbox has rows whose tenant does not exist; fix them before migrating';
  END IF;
END
$$;

ALTER TABLE customers ADD CONSTRAINT customers_tenant_id_id_key UNIQUE (tenant_id, id);
ALTER TABLE invoices ADD CONSTRAINT invoices_tenant_id_id_key UNIQUE (tenant_id, id);
ALTER TABLE webhook_endpoints ADD CONSTRAINT webhook_endpoints_tenant_id_id_key UNIQUE (tenant_id, id);

ALTER TABLE usage_events
  ADD CONSTRAINT usage_events_tenant_customer_fkey
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id);

ALTER TABLE subscriptions DROP CONSTRAINT subscriptions_customer_id_fkey;
ALTER TABLE subscriptions
  ADD CONSTRAINT subscriptions_tenant_customer_fkey
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id);
ALTER TABLE subscriptions
  ADD CONSTRAINT subscriptions_tenant_plan_fkey
  FOREIGN KEY (tenant_id, plan_id) REFERENCES plans (tenant_id, id);

ALTER TABLE invoices
  ADD CONSTRAINT invoices_tenant_customer_fkey
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id);

ALTER TABLE invoice_lines ADD COLUMN tenant_id uuid;
UPDATE invoice_lines l SET tenant_id = i.tenant_id FROM invoices i WHERE i.id = l.invoice_id;
ALTER TABLE invoice_lines ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE invoice_lines DROP CONSTRAINT invoice_lines_invoice_id_fkey;
ALTER TABLE invoice_lines
  ADD CONSTRAINT invoice_lines_tenant_invoice_fkey
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices (tenant_id, id);

ALTER TABLE webhook_endpoints
  ADD CONSTRAINT webhook_endpoints_tenant_fkey FOREIGN KEY (tenant_id) REFERENCES tenants (id);
ALTER TABLE outbox
  ADD CONSTRAINT outbox_tenant_fkey FOREIGN KEY (tenant_id) REFERENCES tenants (id);
