-- ============================================================================
-- ROLLBACK for 45_money_engine_rpc_rebuild.sql
--
-- Order: 47, then 46, then 45, then 44, then 43.
-- Rolling this back while 46/47 are still in place will break them, because
-- they call the helpers this file creates.
--
-- This rollback restores _org_system_account to its migration-21 form (TEXT
-- category) ONLY IF no function still depends on the enum form. In practice
-- you should roll back 47 and 46 first, which removes those dependencies.
--
-- WHAT THIS ROLLBACK DOES NOT REVERT, stated explicitly:
--
--   * It does not restore the previous function BODIES. It only removes the new
--     helpers this file added. To get the old bodies back you must re-run the
--     original migration files (see the tail of this file).
--   * It does not revert any money that has already moved.
--   * It does not remove the enum labels added by file 44 (PostgreSQL cannot).
--
-- Note: restoring the TEXT form reintroduces defect #8 (42883 on every call).
-- It is a rollback to a known-broken state, which is what a rollback is.
-- ============================================================================

BEGIN;

DROP FUNCTION IF EXISTS kunity._money_audit(UUID, UUID, TEXT, TEXT, UUID, TEXT, JSONB, INET, TEXT);
DROP FUNCTION IF EXISTS kunity._money_complete_idempotency(UUID, TEXT, TEXT, JSONB);
DROP FUNCTION IF EXISTS kunity._money_claim_idempotency(UUID, UUID, TEXT, TEXT);

-- Only restore the legacy helper if nothing else references the new signature.
DO $$
DECLARE
  v_dependents integer;
BEGIN
  SELECT COUNT(*) INTO v_dependents
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'kunity'
    AND p.proname IN ('member_withdraw_atomic','member_repay_loan_atomic',
                      'disburse_loan_atomic','_loan_build_schedule')
    AND pg_get_functiondef(p.oid) ILIKE '%_org_system_account(uuid, text, text, kunity.account_category%';

  IF v_dependents > 0 THEN
    RAISE NOTICE 'Skipping _org_system_account revert: % dependent function(s) still use the enum form. Roll back 47 and 46 first.', v_dependents;
  ELSE
    DROP FUNCTION IF EXISTS kunity._org_system_account(UUID, TEXT, TEXT, kunity.account_category, TEXT);
    -- The migration-21 TEXT version is restored by re-running 21_financial_integrity.sql.
    RAISE NOTICE 'Enum _org_system_account dropped. Re-run 21_financial_integrity.sql to restore the legacy TEXT version.';
  END IF;
END $$;

COMMIT;
