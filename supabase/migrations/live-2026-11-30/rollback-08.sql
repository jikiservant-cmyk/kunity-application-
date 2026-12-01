-- ============================================================================
-- Rollback for 08_balance_reconciliation.sql (opening balances + safe reconcile)
--
-- Removes the reconciliation function, the three views, and the opening-balance
-- table.
--
-- WARNING: dropping kunity.account_opening_balances destroys the record of which
-- balances were brought forward. The journal entries it created are NOT touched
-- by this file (they live in journal_entries / journal_lines against
-- SYS-OPENING-BALANCE), so the money side survives -- but the provenance --
-- who declared the opening balance, when, and why -- does not. Export the table
-- first:
--
--   SELECT * FROM kunity.account_opening_balances;
--
-- Nothing else in the pack depends on these objects; the withdrawal path stays
-- up if this is run on its own.
-- ============================================================================

BEGIN;

DROP FUNCTION IF EXISTS kunity.reconcile_money_balances(UUID, BOOLEAN, UUID);
DROP FUNCTION IF EXISTS kunity.post_opening_balance(UUID, NUMERIC, DATE, TEXT, UUID);

DROP VIEW IF EXISTS kunity.v_balance_drift;
DROP VIEW IF EXISTS kunity.v_account_ledger_balance;
DROP VIEW IF EXISTS kunity.v_float_position;

DROP TABLE IF EXISTS kunity.account_opening_balances;

COMMIT;
