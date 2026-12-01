-- ============================================================================
-- Rollback for 08_balance_reconciliation.sql
--
-- Drops the reconciliation function and the three views. It does NOT undo any
-- balance that reconcile_money_balances(p_apply => true) already corrected:
-- those corrections were audited individually in kunity.audit_events
-- (event_type = 'money.reconciliation', metadata.before / metadata.after), and
-- that audit trail is what you restore from if a correction was wrong.
--
-- Nothing else in the pack depends on these objects, so this file can be run on
-- its own without taking the withdrawal path down.
-- ============================================================================

BEGIN;

DROP FUNCTION IF EXISTS kunity.reconcile_money_balances(UUID, BOOLEAN, UUID);

DROP VIEW IF EXISTS kunity.v_float_position;
DROP VIEW IF EXISTS kunity.v_balance_drift;
DROP VIEW IF EXISTS kunity.v_account_ledger_balance;

COMMIT;
