-- ============================================================================
-- ROLLBACK for 43_money_engine_prerequisites.sql
--
-- Read this before running it.
--
-- This rollback DROPS the idempotency table. That table is the only durable
-- record of "which request key produced which movement". Once it is dropped,
-- a client retrying an old request can no longer be recognised, and could
-- withdraw twice. Only roll back if you are also reverting the application code
-- in the same deploy, and only if you accept that.
--
-- The column drops are safe only because NOTHING in production read these
-- columns before this round: they existed in the repository's RPCs but those
-- RPCs could not run. If you have since shipped file 45/46, roll those back
-- FIRST (46, then 45), or the functions will reference removed columns.
--
-- Order: roll back 46, then 45, then 44, then this.
--
-- Transactional. Does not touch any table outside schema `kunity`.
-- ============================================================================

BEGIN;

-- 1. Reminder tracking on installments.
DROP INDEX IF EXISTS kunity.idx_loan_installments_reminder_due;

ALTER TABLE kunity.loan_installments
  DROP COLUMN IF EXISTS last_reminded_at,
  DROP COLUMN IF EXISTS reminder_count,
  DROP COLUMN IF EXISTS overdue_notified_at;

-- 2. Loan actor columns.
ALTER TABLE kunity.loans
  DROP CONSTRAINT IF EXISTS loans_approved_by_fkey,
  DROP CONSTRAINT IF EXISTS loans_disbursed_by_fkey;

ALTER TABLE kunity.loans
  DROP COLUMN IF EXISTS approved_by,
  DROP COLUMN IF EXISTS disbursed_by;

-- 3. Idempotency table. See the warning at the top of this file.
DROP TABLE IF EXISTS kunity.money_idempotency_keys;

-- 4. Journal line loan linkage.
ALTER TABLE kunity.journal_lines
  DROP CONSTRAINT IF EXISTS journal_lines_loan_id_fkey;

DROP INDEX IF EXISTS kunity.idx_journal_lines_loan_id;

ALTER TABLE kunity.journal_lines
  DROP COLUMN IF EXISTS loan_id,
  DROP COLUMN IF EXISTS updated_at;

-- 5. The three updated_at columns.
ALTER TABLE kunity.journal_entries
  DROP COLUMN IF EXISTS updated_at;

ALTER TABLE kunity.accounts
  DROP COLUMN IF EXISTS updated_at;

COMMIT;

-- ============================================================================
-- NOTE: this rollback intentionally does NOT reverse the journal_line_type
-- labels added by file 44. PostgreSQL cannot remove a value from an enum, and
-- removing one would require recreating the type and rewriting every dependent
-- column — on a live, shared ledger that is a far bigger risk than leaving
-- three unused labels in place. Leaving them is harmless: no code is required
-- to use them. This is stated here so nobody discovers it by surprise.
-- ============================================================================
