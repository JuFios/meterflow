-- Indexes invoice lines by their invoice (found issue 23). Every read of an invoice's lines – the invoice view, the
-- billing run replacing a draft's lines, an adjustment reading what was billed, reconciliation, and the check of 0011
-- that an issued invoice's total equals the sum of its lines – filters by tenant and invoice, but the only index was
-- the primary key: each such statement read every line of every tenant, so its cost grew with all invoices ever
-- written, and a billing run paid it at least once per customer, twice when it issues.
-- Leading with tenant_id matches the composite foreign key to invoices and the tenant condition of every query.
-- Building the index locks invoice_lines against writes (reads continue) until the migration commits; on a large live
-- table it would be built with CREATE INDEX CONCURRENTLY outside the migration first.
CREATE INDEX invoice_lines_invoice_idx ON invoice_lines (tenant_id, invoice_id);
