-- Drops webhook_deliveries_tenant_idx (tenant_id, id DESC), added by 0017 for the delivery log. It repeats the
-- unique index (tenant_id, id) that 0015 created for the composite foreign keys: a b-tree is read in either direction,
-- so the log's newest-first page is a backward scan of that index with the same plan and buffers. The copy only cost
-- writes – deliveries are updated on every claim and every result, never as HOT updates, and each update wrote it too
-- (measured by hand on the dev bench data, 20,000 updates wrote 15 MB of WAL with it and 13 MB without) – and 70 MB per million deliveries.
-- The drop takes an exclusive lock on webhook_deliveries, waiting for transactions already on it; it reads no data.
DROP INDEX IF EXISTS webhook_deliveries_tenant_idx;
