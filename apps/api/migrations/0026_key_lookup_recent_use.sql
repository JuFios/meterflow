-- The key lookup also says whether the key was used within the last minute. Last use is recorded at most once a
-- minute, so authentication skips the write transaction for such a key instead of running an UPDATE that changes
-- nothing. The function keeps its first two columns, so a running API built for the old one still works.
GRANT SELECT (last_used_at) ON api_keys TO meterflow_auth;
DROP FUNCTION api_key_lookup(text);
CREATE FUNCTION api_key_lookup(p_id text) RETURNS TABLE (tenant_id uuid, secret_hash bytea, used_recently boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$ SELECT k.tenant_id, k.secret_hash, coalesce(k.last_used_at >= now() - interval '1 minute', false)
          FROM public.api_keys k WHERE k.id = p_id AND k.revoked_at IS NULL $$;
ALTER FUNCTION api_key_lookup(text) OWNER TO meterflow_auth;
REVOKE EXECUTE ON FUNCTION api_key_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api_key_lookup(text) TO meterflow_app;
