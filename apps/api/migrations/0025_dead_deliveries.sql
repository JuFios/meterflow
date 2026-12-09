-- Dead deliveries, for the worker's outbox gauge (meterflow_outbox_depth{status="dead"}), counted on every metrics
-- scrape. Without it the count reads the whole table, succeeded history included: 28,000 pages and about 100 ms at
-- a million deliveries, growing with every delivery ever made. With it the count reads the dead ones only
-- (250 pages at 40,000 dead). Built in about 0.1 s at a million deliveries; CREATE INDEX blocks writes to the
-- table meanwhile (the migration runner wraps each file in a transaction, so CONCURRENTLY is not available).
CREATE INDEX webhook_deliveries_dead_idx ON webhook_deliveries (id) WHERE status = 'dead';
