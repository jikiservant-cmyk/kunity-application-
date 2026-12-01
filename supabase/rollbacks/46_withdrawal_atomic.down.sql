-- ============================================================================
-- ROLLBACK for 46_withdrawal_atomic.sql
--
-- Restores the migration-21 body of kunity.member_withdraw_atomic, which is
-- 4-argument and has no idempotency, limits, or audit. It is a rollback to a
-- known-defective function (it cannot even run against this schema, because it
-- writes columns that 43 added — so after rolling back 43 as well it will fail
-- at runtime exactly as it did before this round).
--
-- WHAT THIS ROLLBACK DOES NOT REVERT, stated explicitly:
--
--   * It does not restore the previous 4-argument BODY. It drops the new
--     function; re-running 21_financial_integrity.sql is what restores the old
--     one (see below).
--   * It does not reverse a withdrawal that already happened, and it does not
--     re-credit a member. Money that moved, moved.
--   * It does not delete the audit rows written by the withdrawn code. Audit
--     history is intentionally append-only.
--
-- The safest way to restore the old body verbatim is to re-run
-- supabase/migrations/21_financial_integrity.sql, which is idempotent.
-- That file also redefines several other functions; if you have already rolled
-- back 47 it will restore their old bodies too.
--
-- Transactional. Touches only kunity functions.
-- ============================================================================

BEGIN;

DROP FUNCTION IF EXISTS kunity.member_withdraw_atomic(UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT);

COMMIT;

-- After this, re-run 21_financial_integrity.sql to restore the legacy
-- 4-argument member_withdraw_atomic, then re-run
-- supabase/rollbacks/45_money_engine_rpc_rebuild.down.sql if you are reverting
-- the whole round.
