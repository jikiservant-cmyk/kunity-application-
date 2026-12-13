-- ============================================================================
-- 55_najiki_per_tenant_credentials.sql
--
-- Option A: per-SACCO NaJiki credentials.
--
-- WHY
--   `public.tenants` (NaJiki's table, in this same database) has carried
--   `api_key_hash`, `api_key_hint`, `api_key_rotated_at` and
--   `webhook_secret_encrypted` since NaJiki's own migration, and
--   `src/lib/application-auth.ts` resolves a tenant key BEFORE an application
--   key. The capability exists; nothing has been provisioned into it.
--
--   Measured live on 2026-12-10:
--     sacco application -> 2 tenants (kun-sac, lun-sac)
--     tenants_with_own_key = 0, tenants_with_own_webhook_secret = 0
--     across all applications: 38 tenants, 0 with their own key
--
--   So today one credential authenticates every SACCO. NaJiki's own commit
--   7e33940 states the consequence: "the secret handed to one SACCO's
--   deployment was also sufficient to forge a notification the other SACCO's
--   deployment would verify".
--
-- WHAT THIS ADDS
--   One column on kunity.organizations holding CIPHERTEXT of each SACCO's
--   NaJiki API key. NaJiki issues that key into public.tenants.api_key_hash
--   (one-way), so the plaintext we must send as a Bearer token is not
--   recoverable from their table. We therefore hold our own encrypted copy.
--
--   The column is named `*_encrypted`, never `*_key`, so a future reader does
--   not mistake it for a usable credential.
--
-- WHY NOT REUSE public.tenants.webhook_secret_encrypted
--   That column is AES-256-GCM under NaJiki's `APP_ENCRYPTION_KEY`, which this
--   application does not hold and must not: sharing a decryption key would
--   re-couple the two services in exactly the way this migration is
--   un-coupling. NaJiki's own design keeps authentication and signing as two
--   separate credentials; we keep custody of our half.
--
-- WHY THERE IS NO "PREVIOUS KEY" COLUMN
--   An earlier draft of this file added `najiki_api_key_previous_encrypted` for
--   a rotation window. That was removed: NaJiki authenticates a tenant against a
--   single `api_key_hash`, so there is never a period in which both an old and a
--   new key are accepted. A dual-key column would have modelled a window that
--   does not exist upstream, and its only test could not have been made to pass
--   honestly. Rotation here is: write the new key, confirm it works, the old one
--   is already dead at NaJiki. One column, one truth.
--
-- SAFETY / BACKWARD COMPATIBILITY
--   * NULLable. NULL means "this SACCO uses the shared application credential",
--     which is the current behaviour of every row.
--   * No backfill, no UPDATE of existing data, no function changes, no RLS
--     change. A SACCO that is never configured keeps working exactly as today.
--   * Additive only. The rollback drops the column and nothing else.
--
-- Idempotent. Transactional.
-- ROLLBACK: supabase/rollbacks/55_najiki_per_tenant_credentials.down.sql
-- ============================================================================

BEGIN;

ALTER TABLE kunity.organizations
  ADD COLUMN IF NOT EXISTS najiki_api_key_encrypted text;

COMMENT ON COLUMN kunity.organizations.najiki_api_key_encrypted IS
  'AES-256-GCM ciphertext of this SACCO''s NaJiki API key (format v1.<iv>.<tag>.<ct>, key from KUNITY_SECRETS_KEY). NULL = use the shared NAJIKI_API_KEY. Never a plaintext credential; never sent to a browser.';

-- Operations query ("which SACCOs have their own key"), not a hot path. Cheap
-- on 2 rows.
CREATE INDEX IF NOT EXISTS idx_organizations_has_najiki_key
  ON kunity.organizations (id)
  WHERE najiki_api_key_encrypted IS NOT NULL;

COMMIT;
