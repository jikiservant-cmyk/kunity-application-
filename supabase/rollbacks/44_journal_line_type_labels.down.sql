-- ============================================================================
-- ROLLBACK for 44_journal_line_type_labels.sql
--
-- THIS ROLLBACK CANNOT REMOVE THE LABELS, AND THAT IS INTENTIONAL.
--
-- PostgreSQL has no `ALTER TYPE ... DROP VALUE`. Removing an enum label means
-- creating a replacement type, dropping every dependent default and cast,
-- rewriting every column that uses it (a full table rewrite of
-- kunity.journal_lines, under an ACCESS EXCLUSIVE lock), and dropping the old
-- type. On a live ledger that is a far larger risk than leaving two unused
-- labels in place.
--
-- Leaving 'repayment' and 'interest' present is harmless:
--   * no row uses them unless a function writes them;
--   * no constraint, index or default depends on their absence;
--   * rolling back files 45 and 46 removes every writer of them.
--
-- So the correct rollback ORDER for this round is: 46, then 45. Labels stay.
--
-- This file exists (rather than being absent) so that anyone running the
-- rollback scripts in a loop does not get a confusing "file not found".
--
-- It performs no DDL.
-- ============================================================================

DO $$
BEGIN
  RAISE NOTICE 'Rollback of 44: enum labels are intentionally retained (PostgreSQL cannot drop an enum value safely). Roll back 46 then 45 to remove all writers of ''repayment'' and ''interest''.';
END $$;
