-- ============================================================================
-- ROLLBACK for live-2026-11-30/02_enum_labels.sql
--
-- This rollback performs NO DDL, and that is deliberate.
--
-- PostgreSQL cannot remove a value from an enum type. Doing it means creating a
-- replacement type, dropping every dependent default and cast, rewriting every
-- dependent column (a full rewrite of kunity.journal_lines under ACCESS
-- EXCLUSIVE), and dropping the old type — on a live ledger shared with other
-- applications. That risk is far larger than the benefit.
--
-- Leaving 'repayment' and 'interest' in the enum is harmless: no row uses them
-- unless a function writes them, and rolling back 04/05 removes every writer.
--
-- This file exists so that running the rollback scripts in sequence does not
-- fail with "file not found".
-- ============================================================================

DO $$
BEGIN
  RAISE NOTICE 'Rollback 02: enum labels are intentionally retained; PostgreSQL cannot drop an enum value safely. Roll back 05 then 04 to remove all writers.';
END $$;
