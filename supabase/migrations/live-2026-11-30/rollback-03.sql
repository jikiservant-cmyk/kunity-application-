-- ============================================================================
-- ROLLBACK for live-2026-11-30/03_account_helper_and_idempotency.sql
--
-- Drops the helpers this file created. None of them existed live before.
--
-- ORDER NOTE: run this only AFTER rollback-04 and rollback-05, because
-- member_withdraw_atomic / the loan functions call these helpers. Dropping them
-- first leaves those functions referencing missing objects (they would still
-- compile, since plpgsql resolves at run time, but they would fail on call).
--
-- DOES NOT REVERT: idempotency rows already recorded, audit rows already
-- written. Both are append-only history; deleting them would destroy the record
-- of what happened.
--
-- Transactional.
-- ============================================================================

BEGIN;

DROP FUNCTION IF EXISTS kunity._money_audit(UUID, UUID, TEXT, TEXT, UUID, TEXT, JSONB, INET, TEXT);
DROP FUNCTION IF EXISTS kunity._money_complete_idempotency(UUID, TEXT, TEXT, JSONB);
DROP FUNCTION IF EXISTS kunity._money_claim_idempotency(UUID, UUID, TEXT, TEXT, JSONB);
DROP FUNCTION IF EXISTS kunity._money_claim_idempotency(UUID, UUID, TEXT, TEXT);
DROP FUNCTION IF EXISTS kunity._org_system_account(UUID, TEXT, TEXT, kunity.account_category, TEXT);

-- Added during live apply (23503 guard). No live object referenced it before.
DROP FUNCTION IF EXISTS kunity._profile_or_null(UUID);

COMMIT;
