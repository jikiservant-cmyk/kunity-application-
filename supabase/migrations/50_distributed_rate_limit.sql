-- ============================================================================
-- 50_distributed_rate_limit.sql
--
-- Shared, fixed-window rate-limit counters for serverless/multi-instance
-- deployments. Upstash remains the preferred backend when configured; this
-- Postgres counter is the zero-extra-infrastructure fallback, so production no
-- longer silently degrades to one LRU per lambda instance.
--
-- The RPC is service-role-only. Browser roles cannot read or advance counters.
-- Safe to re-run.
-- ============================================================================
BEGIN;

CREATE TABLE IF NOT EXISTS kunity.rate_limit_buckets (
  bucket_key text PRIMARY KEY,
  count      integer NOT NULL DEFAULT 0,
  reset_at   timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rate_limit_buckets_key_length CHECK (char_length(bucket_key) BETWEEN 1 AND 512),
  CONSTRAINT rate_limit_buckets_count_nonnegative CHECK (count >= 0)
);

CREATE INDEX IF NOT EXISTS rate_limit_buckets_reset_idx
  ON kunity.rate_limit_buckets (reset_at);

ALTER TABLE kunity.rate_limit_buckets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE kunity.rate_limit_buckets FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE kunity.rate_limit_buckets TO service_role;

CREATE OR REPLACE FUNCTION kunity.consume_rate_limit(
  p_bucket_key     text,
  p_limit          integer,
  p_window_seconds integer
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'kunity', 'pg_temp'
AS $function$
DECLARE
  v_now   timestamptz := now();
  v_count integer;
BEGIN
  IF p_bucket_key IS NULL OR char_length(p_bucket_key) < 1 OR char_length(p_bucket_key) > 512 THEN
    RAISE EXCEPTION 'invalid rate-limit bucket' USING ERRCODE = 'check_violation';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100000 THEN
    RAISE EXCEPTION 'invalid rate-limit ceiling' USING ERRCODE = 'check_violation';
  END IF;
  IF p_window_seconds IS NULL OR p_window_seconds < 1 OR p_window_seconds > 86400 THEN
    RAISE EXCEPTION 'invalid rate-limit window' USING ERRCODE = 'check_violation';
  END IF;

  INSERT INTO kunity.rate_limit_buckets AS b (bucket_key, count, reset_at, updated_at)
  VALUES (
    p_bucket_key,
    1,
    v_now + make_interval(secs => p_window_seconds),
    v_now
  )
  ON CONFLICT (bucket_key) DO UPDATE SET
    count = CASE
      WHEN b.reset_at <= v_now THEN 1
      ELSE b.count + 1
    END,
    reset_at = CASE
      WHEN b.reset_at <= v_now THEN v_now + make_interval(secs => p_window_seconds)
      ELSE b.reset_at
    END,
    updated_at = v_now
  RETURNING count INTO v_count;

  -- Cheap opportunistic cleanup, not a table scan on every request.
  IF random() < 0.01 THEN
    DELETE FROM kunity.rate_limit_buckets old
    WHERE old.reset_at < v_now - interval '1 day';
  END IF;

  RETURN v_count <= p_limit;
END;
$function$;

REVOKE ALL ON FUNCTION kunity.consume_rate_limit(text, integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.consume_rate_limit(text, integer, integer)
  TO service_role;

COMMIT;