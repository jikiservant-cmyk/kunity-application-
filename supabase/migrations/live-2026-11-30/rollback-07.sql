-- ============================================================================
-- ROLLBACK for file 07 (withdrawal_payouts).
--
-- Dropping the table loses the payout queue. If any row is not 'sent' or
-- 'cancelled', money has been debited without a recorded payout — export first.
-- ============================================================================

BEGIN;

DROP INDEX IF EXISTS kunity.idx_withdrawal_payouts_member;
DROP INDEX IF EXISTS kunity.idx_withdrawal_payouts_pending;
DROP TABLE IF EXISTS kunity.withdrawal_payouts;

COMMIT;
