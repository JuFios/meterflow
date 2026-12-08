-- Webhook deliveries: one row per message and endpoint, succeeded only once the receiver answered 2xx.
--
-- A message used to be one outbox row marked delivered before it was sent, so a receiver that failed never got it
-- and one failing endpoint could only be retried by sending the message to every endpoint again. Now every message
-- gets a delivery per endpoint of its tenant, written by a trigger in the transaction that writes the message: the
-- message and its deliveries commit together, for every writer. Endpoints added later do not receive older messages.
--
-- `outbox.delivered_at` was set before sending, so it does not say whether a message arrived. Messages it does not
-- mark get deliveries for the endpoints that exist now; then the column is dropped. The previous API writes that
-- column, so stop it before running this migration.

-- The id receivers use to recognise a message they already processed; the same on every attempt.
ALTER TABLE outbox ADD COLUMN webhook_id uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE outbox ADD CONSTRAINT outbox_webhook_id_key UNIQUE (webhook_id);
ALTER TABLE outbox ADD CONSTRAINT outbox_tenant_id_id_key UNIQUE (tenant_id, id);

CREATE TABLE webhook_deliveries (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL,
  outbox_id bigint NOT NULL,
  endpoint_id bigint NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  http_status integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  CONSTRAINT webhook_deliveries_status_check CHECK (status IN ('pending', 'succeeded')),
  CONSTRAINT webhook_deliveries_attempts_check CHECK (attempts >= 0),
  CONSTRAINT webhook_deliveries_http_status_check CHECK (http_status BETWEEN 100 AND 599),
  CONSTRAINT webhook_deliveries_delivered_check CHECK ((status = 'succeeded') = (delivered_at IS NOT NULL)),
  CONSTRAINT webhook_deliveries_once_per_endpoint UNIQUE (outbox_id, endpoint_id),
  CONSTRAINT webhook_deliveries_tenant_id_id_key UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, outbox_id) REFERENCES outbox (tenant_id, id),
  FOREIGN KEY (tenant_id, endpoint_id) REFERENCES webhook_endpoints (tenant_id, id)
);

-- The dispatcher's queue: pending deliveries in the order they are due.
CREATE INDEX webhook_deliveries_due_idx ON webhook_deliveries (next_attempt_at, id) WHERE status = 'pending';

INSERT INTO webhook_deliveries (tenant_id, outbox_id, endpoint_id, created_at)
SELECT o.tenant_id, o.id, e.id, o.created_at
  FROM outbox o
  JOIN webhook_endpoints e ON e.tenant_id = o.tenant_id
 WHERE o.delivered_at IS NULL;

ALTER TABLE outbox DROP COLUMN delivered_at;

-- Runs with the privileges of the inserting role, so row-level security scopes the endpoints it sees as well.
CREATE FUNCTION outbox_fan_out() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  INSERT INTO public.webhook_deliveries (tenant_id, outbox_id, endpoint_id)
  SELECT NEW.tenant_id, NEW.id, e.id FROM public.webhook_endpoints e WHERE e.tenant_id = NEW.tenant_id;
  RETURN NULL;
END
$$;

CREATE TRIGGER outbox_fan_out AFTER INSERT ON outbox FOR EACH ROW EXECUTE FUNCTION outbox_fan_out();

ALTER TABLE webhook_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON webhook_deliveries
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- The API writes deliveries only through the trigger, inside its tenant transaction.
GRANT INSERT (tenant_id, outbox_id, endpoint_id) ON webhook_deliveries TO meterflow_app;

-- The dispatcher works the queue of every tenant: it reads and updates deliveries without a tenant scope, and still
-- reads endpoints and secrets only inside a transaction scoped to the delivery's tenant. It no longer changes the
-- outbox, which it only reads.
GRANT SELECT, UPDATE (status, attempts, next_attempt_at, last_error, http_status, delivered_at)
  ON webhook_deliveries TO meterflow_worker;
CREATE POLICY worker_delivery_read ON webhook_deliveries FOR SELECT TO meterflow_worker USING (true);
CREATE POLICY worker_delivery_update ON webhook_deliveries FOR UPDATE TO meterflow_worker USING (true) WITH CHECK (true);
DROP POLICY worker_queue_update ON outbox;
REVOKE UPDATE ON outbox FROM meterflow_worker;
