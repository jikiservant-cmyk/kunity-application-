-- 29_revoke_sacco_balance_helper.sql
--
-- Apply AFTER 28. Independent of it.
--
-- sacco.update_account_cached_balance() is a SECURITY INVOKER trigger function
-- wired to the AFTER INSERT trigger on sacco.journal_lines
-- (trg_update_balance_on_line). It runs as whoever inserted the journal line.
--
-- Two facts matter:
--   * It has no client caller: it is not referenced by any SQL in this
--     repository, and no function calls it by name (0 matches in pg_proc).
--   * It is SECURITY INVOKER, so a client that can call it directly executes
--     its UPDATE under the caller's own privileges. Combined with 28 it is
--     harmless, but it is a balance-writing primitive that should never be
--     reachable from a browser.
--
-- The trigger itself keeps working: a trigger fires as the invoking role and
-- does not require EXECUTE on the function for the trigger path. Every
-- legitimate write to sacco.journal_lines comes from SECURITY DEFINER code
-- (e.g. sacco.create_journal_entry), which runs as the owner anyway.
--
-- Rollback: docs/rollback/2026-11-30-inherited-schema-escalation.sql
--
-- Verification after apply (must be false):
--   select has_function_privilege('authenticated',
--     'sacco.update_account_cached_balance()', 'EXECUTE');

BEGIN;

REVOKE EXECUTE ON FUNCTION sacco.update_account_cached_balance()
  FROM PUBLIC, anon, authenticated;

COMMIT;
