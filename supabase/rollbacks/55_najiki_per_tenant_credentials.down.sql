-- ============================================================================
-- 55_najiki_per_tenant_credentials.down.sql
--
-- Reverses 55_najiki_per_tenant_credentials.sql.
--
-- IMPORTANT — what this does NOT revert, and the warning that matters:
--
-- The column holds the only copy of each SACCO's NaJiki credential ciphertext.
-- Export it BEFORE running this, or every SACCO that was cut over to its own
-- key silently reverts to the shared application key — the isolation this
-- migration exists to provide is lost, and nothing will say so afterwards.
--
-- This file does NOT revert:
--   * the per-SACCO keys already provisioned at NaJiki (public.tenants.api_key_hash).
--     Those keep working; they simply become unreachable from this application.
--   * any money movement those keys authorised. It touches no ledger table.
--   * KUNITY_SECRETS_KEY. Leave it set; removing it makes any ciphertext
--     restored from a backup permanently unreadable.
--
--   SELECT id, name, code,
--          (najiki_api_key_encrypted IS NOT NULL) AS has_own_key
--     FROM kunity.organizations
--    ORDER BY code;
--
-- Idempotent. Transactional. Reviewed, NOT applied.
-- ============================================================================

BEGIN;

DROP INDEX IF EXISTS kunity.idx_organizations_has_najiki_key;

ALTER TABLE kunity.organizations
  DROP COLUMN IF EXISTS najiki_api_key_encrypted;

COMMIT;
