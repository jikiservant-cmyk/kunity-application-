-- ============================================================================
-- 27_revoke_member_financial_write_policies.sql
--
-- CRITICAL (found 2026-11-30 by penetration test, live project vzvtirgkjvhnnqwmpsbj).
--
-- WHAT WAS WRONG
--
--   `authenticated` held UPDATE/DELETE/INSERT policies on the SACCO ledger tables,
--   scoped only by "this row is mine". PostgREST exposes them to any member
--   session. Executed against a real Postgres with RLS enforced and a member JWT,
--   each of these SUCCEEDED:
--
--     PATCH  accounts          {"cached_balance": 100000000}   -- free money
--     DELETE journal_lines                                     -- hiding a withdrawal
--     PATCH  loans             {"status":"completed"}          -- loan looks settled
--     PATCH  loan_installments {"paid_at": now()}
--     DELETE loan_repayments
--     PATCH  member_savings    {"status":"active","deleted_at":null}
--     DELETE audit_events                                      -- erase the evidence
--     PATCH  org_settings      {"value":"999999999"}           -- raise own limits
--     DELETE org_settings                                      -- delete the limit
--     PATCH  sacco_wallets     {"balance": 0}                  -- empty the float
--
-- SCOPE — WHY THESE EIGHT TABLES ONLY
--
--   This migration is deliberately narrower than the pen-test list. For each
--   table below, `app/` and `lib/` contain NO write from a member session
--   (verified by reading every call site): all writes come from a service-role
--   client or from a SECURITY DEFINER function, both of which bypass RLS.
--
--     journal_lines, journal_entries, accounts, audit_events, org_settings,
--     sacco_wallets, loan_applications, reconciliation_sessions
--     + public.wallets
--
--   Excluded on purpose, because app code still writes them through a member
--   session and revoking here would break a working flow:
--     member_savings  (app/api/member/open-account, setup, activation-sync)
--     profiles        (member privacy route)
--     generated_reports, loan_penalty_rules
--   Those need their callers migrated to the service role first. The gap is
--   recorded in SECURITY_PENTEST_REPORT.md and must not be forgotten.
--
-- WHY SAFE
--   * No table is dropped and no row is deleted; only policies are removed.
--   * Reads are untouched: a member still sees only their own rows, and the
--     member page (app/member/page.tsx) is select-only.
--   * SECURITY DEFINER money functions keep working — they run as the owner.
--   * REVOKE is defence in depth: even if a policy is recreated, the grant is
--     gone. service_role is untouched.
--
-- IDEMPOTENT: DROP POLICY IF EXISTS + REVOKE are both no-ops on re-run.
--
-- ROLLBACK: re-create the policies with their original USING clauses. The exact
-- definitions as they were on 2026-11-30 are in
-- docs/rollback/2026-11-30-member-write-policies.sql.
-- ============================================================================
BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Policy removal
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS journal_lines_delete_own          ON kunity.journal_lines;
DROP POLICY IF EXISTS journal_lines_insert_own          ON kunity.journal_lines;
DROP POLICY IF EXISTS journal_lines_update_own          ON kunity.journal_lines;

DROP POLICY IF EXISTS journal_entries_delete_member_org ON kunity.journal_entries;
DROP POLICY IF EXISTS journal_entries_insert_member_org ON kunity.journal_entries;
DROP POLICY IF EXISTS journal_entries_update_member_org ON kunity.journal_entries;

DROP POLICY IF EXISTS accounts_delete_own               ON kunity.accounts;
DROP POLICY IF EXISTS accounts_insert_own               ON kunity.accounts;
DROP POLICY IF EXISTS accounts_update_own               ON kunity.accounts;

-- An audit trail a subject can edit is not an audit trail.
DROP POLICY IF EXISTS audit_events_delete_own           ON kunity.audit_events;
DROP POLICY IF EXISTS audit_events_insert_own           ON kunity.audit_events;
DROP POLICY IF EXISTS audit_events_update_own           ON kunity.audit_events;

-- Withdrawal and money limits are a control, not a member preference.
DROP POLICY IF EXISTS org_settings_delete_own           ON kunity.org_settings;
DROP POLICY IF EXISTS org_settings_insert_own           ON kunity.org_settings;
DROP POLICY IF EXISTS org_settings_update_own           ON kunity.org_settings;

-- The SACCO float is the source of payout money.
DROP POLICY IF EXISTS sacco_wallets_delete_own          ON kunity.sacco_wallets;
DROP POLICY IF EXISTS sacco_wallets_insert_own          ON kunity.sacco_wallets;
DROP POLICY IF EXISTS sacco_wallets_update_own          ON kunity.sacco_wallets;

DROP POLICY IF EXISTS loan_applications_delete_own      ON kunity.loan_applications;
DROP POLICY IF EXISTS loan_applications_insert_own      ON kunity.loan_applications;
DROP POLICY IF EXISTS loan_applications_update_own      ON kunity.loan_applications;

DROP POLICY IF EXISTS reconciliation_sessions_delete_own ON kunity.reconciliation_sessions;
DROP POLICY IF EXISTS reconciliation_sessions_insert_own ON kunity.reconciliation_sessions;
DROP POLICY IF EXISTS reconciliation_sessions_update_own ON kunity.reconciliation_sessions;

-- SMS wallet: owned by the SACCO, moved only by SECURITY DEFINER RPCs.
DROP POLICY IF EXISTS wallets_delete_own ON public.wallets;
DROP POLICY IF EXISTS wallets_insert_own ON public.wallets;
DROP POLICY IF EXISTS wallets_update_own ON public.wallets;

-- ---------------------------------------------------------------------------
-- 2. Defence in depth — client roles keep SELECT only on these tables
-- ---------------------------------------------------------------------------
REVOKE INSERT, UPDATE, DELETE, TRUNCATE
  ON kunity.journal_lines, kunity.journal_entries,
     kunity.accounts, kunity.audit_events, kunity.org_settings,
     kunity.sacco_wallets, kunity.loan_applications,
     kunity.reconciliation_sessions
  FROM anon, authenticated;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE
  ON public.wallets
  FROM anon, authenticated;

COMMIT;
