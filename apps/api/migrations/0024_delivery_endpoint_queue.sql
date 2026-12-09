-- Orders the pending deliveries of each endpoint by when they are due. The dispatcher's claim walks the endpoints
-- that have pending deliveries through this index (one probe per endpoint instead of reading every pending row) and
-- takes from each at most the deliveries its in-flight cap still allows, so one endpoint with many due deliveries
-- cannot fill every slot while another endpoint's deliveries wait.
CREATE INDEX webhook_deliveries_endpoint_queue_idx ON webhook_deliveries (endpoint_id, next_attempt_at, id)
  WHERE status = 'pending';
