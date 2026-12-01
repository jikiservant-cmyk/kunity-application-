-- ============================================================================
-- ROLLBACK for 47_loan_lifecycle.sql
--
-- Removes the round-10 loan functions and restores the legacy ones.
--
-- IMPORTANT: loans created or moved by this round are NOT reverted. Rolling
-- back the code does not un-disburse a loan. Any loan left in status
-- 'disbursed' or 'active' will be unreadable by the restored legacy code,
-- which only understands 'pending'/'approved'/'completed'. Before rolling this
-- back, reconcile by hand:
--
--   SELECT id, status, principal, disbursement_date
--   FROM kunity.loans
--   WHERE status IN ('disbursed','active');
--
-- Rolling back the FUNCTIONS is safe; rolling back the DATA is not, so this
-- file never touches rows.
--
-- Transactional.
-- ============================================================================

BEGIN;

DROP FUNCTION IF EXISTS kunity.run_loan_overdue_sweep(UUID, TIMESTAMPTZ, INTEGER, INTEGER);
DROP FUNCTION IF EXISTS kunity.member_repay_loan_atomic(UUID, UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT);
DROP FUNCTION IF EXISTS kunity.disburse_loan_atomic(UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT);
DROP FUNCTION IF EXISTS kunity._loan_build_schedule(UUID, NUMERIC, NUMERIC, INTEGER, TEXT, DATE);
DROP FUNCTION IF EXISTS kunity.admin_approve_loan(UUID, UUID, UUID, INET, TEXT);
DROP FUNCTION IF EXISTS kunity.member_apply_loan_for_product(UUID, UUID, UUID, NUMERIC, TEXT);

COMMIT;

-- Then re-run, in order, to restore the legacy bodies:
--   supabase/migrations/22_repayment_paid_to_date_fix.sql   (member_repay_loan_atomic)
--   supabase/migrations/21_financial_integrity.sql          (disburse_loan_atomic)
--   supabase/migrations/29_product_access_and_loan_terms.sql (member_apply_loan_for_product)
--
-- Each is idempotent (CREATE OR REPLACE).
