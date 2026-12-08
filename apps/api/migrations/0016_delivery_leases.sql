-- Delivery leases: a dispatcher claims a delivery before sending it, so no other dispatcher sends it meanwhile.
--
-- Claiming sets a random token and an expiry in one statement that skips rows another dispatcher is claiming at the
-- same moment. While the lease is valid no other dispatcher claims the delivery; the result of the attempt is written
-- only by the holder of the token, so a dispatcher whose lease expired (it stalled, or its host did) cannot overwrite
-- a newer result. A dispatcher that dies holding a lease leaves the delivery to be claimed again once it expires.
ALTER TABLE webhook_deliveries ADD COLUMN lease_token uuid;
ALTER TABLE webhook_deliveries ADD COLUMN lease_expires_at timestamptz;
ALTER TABLE webhook_deliveries
  ADD CONSTRAINT webhook_deliveries_lease_check CHECK ((lease_token IS NULL) = (lease_expires_at IS NULL)),
  ADD CONSTRAINT webhook_deliveries_lease_pending_check CHECK (lease_token IS NULL OR status = 'pending');

GRANT UPDATE (lease_token, lease_expires_at) ON webhook_deliveries TO meterflow_worker;
