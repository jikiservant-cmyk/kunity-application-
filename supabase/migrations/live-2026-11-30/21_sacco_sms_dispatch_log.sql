-- Kunity-owned, tenant-scoped operational log. NaJiki's public.sms_messages is
-- a different provider-owned schema and must not be altered or written here.
-- This table stores dispatch outcomes, NOT proof of handset delivery. Apply and
-- verify separately before deploying the app; no historical records are changed.
BEGIN;
CREATE TABLE IF NOT EXISTS kunity.sms_dispatch_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL,
  application_id text,
  phone_number text NOT NULL,
  compiled_message text NOT NULL,
  cost numeric NOT NULL DEFAULT 0 CHECK (cost >= 0),
  transaction_type text NOT NULL DEFAULT 'debit',
  status text NOT NULL,
  event_code text,
  provider_message_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sms_dispatch_log_tenant_created_idx
  ON kunity.sms_dispatch_log (tenant_id, created_at DESC);
ALTER TABLE kunity.sms_dispatch_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE kunity.sms_dispatch_log FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE kunity.sms_dispatch_log TO service_role;
COMMENT ON TABLE kunity.sms_dispatch_log IS
  'SACCO SMS dispatch attempts; queued does not mean delivered. Access through tenant-scoped server endpoints only.';
COMMIT;
