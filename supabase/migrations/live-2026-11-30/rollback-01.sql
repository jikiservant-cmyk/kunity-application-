-- ============================================================================
-- ROLLBACK for live-2026-11-30/01_prerequisites.sql
--
-- RUN LAST. After rollback-04 and rollback-05, or the functions that write these
-- columns will break.
--
-- DESTRUCTIVE WARNING — this one genuinely loses data:
--   Dropping kunity.money_idempotency_keys deletes the only durable record of
--   which request key produced which movement. Once it is gone, an old client
--   retry can no longer be recognised and could withdraw twice. Only run this if
--   the application code has also been reverted in the same window.
--
--   Dropping the updated_at columns loses nothing of value: they were added by
--   this pack and were never populated before it. Dropping journal_lines.loan_id
--   DOES lose the loan linkage on any journal line written after the pack was
--   applied — those rows will no longer be attributable to a loan.
--
-- Transactional. Drops only objects this pack created.
-- ============================================================================

BEGIN;

DROP INDEX IF EXISTS kunity.idx_loan_installments_reminder_due;

ALTER TABLE kunity.loan_installments
  DROP COLUMN IF EXISTS last_reminded_at,
  DROP COLUMN IF EXISTS reminder_count,
  DROP COLUMN IF EXISTS overdue_notified_at;

ALTER TABLE kunity.loans
  DROP COLUMN IF EXISTS approved_by,
  DROP COLUMN IF EXISTS disbursed_by;

DROP TABLE IF EXISTS kunity.money_idempotency_keys;

ALTER TABLE kunity.journal_lines
  DROP CONSTRAINT IF EXISTS journal_lines_loan_id_fkey;

DROP INDEX IF EXISTS kunity.idx_journal_lines_loan_id;

ALTER TABLE kunity.journal_lines
  DROP COLUMN IF EXISTS loan_id,
  DROP COLUMN IF EXISTS updated_at;

ALTER TABLE kunity.journal_entries
  DROP COLUMN IF EXISTS updated_at;

ALTER TABLE kunity.accounts
  DROP COLUMN IF EXISTS updated_at;

COMMIT;
