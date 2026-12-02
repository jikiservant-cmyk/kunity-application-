-- Rollback for 28_revoke_inherited_schema_escalation.sql
-- Run this only if 28 must be undone. It restores the exact live definitions
-- captured from pg_policies on 2026-11-30. Re-granting these restores the
-- escalation paths.
--
-- No data is touched. Wrap in a transaction; already wrapped below.

BEGIN;

GRANT INSERT, UPDATE, DELETE, TRUNCATE ON sacco.profiles TO authenticated;
CREATE POLICY "own: insert" ON sacco.profiles
  FOR INSERT TO authenticated
  WITH CHECK (id = auth.uid());
CREATE POLICY "own: update" ON sacco.profiles
  FOR UPDATE TO authenticated
  USING (id = auth.uid())
  WITH CHECK (id = auth.uid());

GRANT INSERT, UPDATE, DELETE, TRUNCATE ON business.platform_admins TO authenticated;
CREATE POLICY platform_admins_insert_own ON business.platform_admins
  FOR INSERT TO authenticated
  WITH CHECK (auth_user_id = auth.uid());

-- 29_revoke_sacco_balance_helper.sql
-- Pre-29 privilege was the schema default: EXECUTE to PUBLIC, inherited by
-- anon and authenticated. Restoring PUBLIC is the exact prior state.
GRANT EXECUTE ON FUNCTION sacco.update_account_cached_balance() TO PUBLIC;

COMMIT;
