-- ============================================================================
-- ROLLBACK for live-2026-11-30/04_withdrawal.sql
--
-- Drops kunity.member_withdraw_atomic. It did not exist before this pack, so
-- dropping it returns the database to its prior state for this function.
--
-- DOES NOT REVERT: withdrawals already made, journal entries already posted,
-- audit rows already written, or SACCO float already decremented. A withdrawal
-- is a fact; a rollback of code does not un-spend money.
--
-- Transactional. Drops no table, deletes no row.
-- ============================================================================

BEGIN;

DROP FUNCTION IF EXISTS kunity.member_withdraw_atomic(UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT);

COMMIT;
