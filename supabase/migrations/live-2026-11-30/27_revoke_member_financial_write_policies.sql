-- ============================================================================
-- 27_revoke_member_financial_write_policies.sql
--
-- CRITICAL (found 2026-11-30 by penetration test, live project vzvtirgkjvhnnqwmpsbj).
--
-- WHAT WAS WRONG
--
--   `authenticated` held UPDATE and DELETE policies on the SACCO ledger tables,
--   scoped only by "this row is mine":
--
--     journal_lines_update_own / journal_lines_delete_own
--     accounts_update_own      / accounts_delete_own
--     loans_update_own         / loans_delete_own
--     loan_installments_update_own / _delete_own
--     loan_repayments_update_own   / _delete_own
--     loan_penalties_update_own    / _delete_own
--     member_savings_update_own    / _delete_own
--     audit_events_update_own      / _delete_own
--     org_settings_update_own      / _delete_own   (ANY member of the SACCO)
--     sacco_wallets_update_own     / _delete_own
--     generated_reports_*, reconciliation_sessions_*
--
--   PostgREST exposes every one of those to a plain member session. Executed
--   against a real Postgres, with RLS enforced and a member JWT, each of these
--   SUCCEEDED:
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
--   The money-carrying RPCs (`member_withdraw_atomic`, `member_repay_loan_atomic`,
--   `member_apply_loan_for_product`, the NaJiki ledger function) are SECURITY
--   DEFINER and write with the table owner's rights. They do NOT need a client
--   INSERT/UPDATE/DELETE policy, and nothing in `kunity` uses RLS for protection:
--   ownership is proven inside each RPC against server-resolved ids.
--
-- WHY THIS IS SAFE TO APPLY
--
--   * Application membership: every write to those tables in `app/` is issued by
--     a `supabaseAdmin` (service-role) client. Verified by grep over `app/` and
--     `lib/`: no member session writes them. The service role bypasses RLS, so
--     removing client policies cannot break a working flow.
--   * Reads are untouched. A member still sees only their own rows.
--   * `org_settings` writes come only from `app/api/admin/withdrawals` (service
--     role) and from `kunity._setting_*` inside SECURITY DEFINER functions.
--   * No table is dropped and no row is deleted. Only policies are removed.
--
-- IDEMPOTENT: DROP POLICY IF EXISTS, so a re-run is a no-op.
--
-- ROLLBACK: re-create the policies listed above with the same USING clauses
-- (see this file's header, and test/pentest-member-write-policies-tests.mjs for
-- the exact definitions). Doing so re-opens every attack above.
-- ============================================================================
BEGIN;

-- ---------------------------------------------------------------------------
-- kunity: financial history and money-control settings
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS journal_lines_update_own      ON kunity.journal_lines;
DROP POLICY IF EXISTS journal_lines_delete_own      ON kunity.journal_lines;
DROP POLICY IF EXISTS journal_lines_insert_own      ON kunity.journal_lines;

DROP POLICY IF EXISTS accounts_update_own           ON kunity.accounts;
DROP POLICY IF EXISTS accounts_delete_own           ON kunity.accounts;
DROP POLICY IF EXISTS accounts_insert_own           ON kunity.accounts;

DROP POLICY IF EXISTS loans_update_own              ON kunity.loans;
DROP POLICY IF EXISTS loans_delete_own              ON kunity.loans;
DROP POLICY IF EXISTS loans_insert_own              ON kunity.loans;

DROP POLICY IF EXISTS loan_installments_update_own  ON kunity.loan_installments;
DROP POLICY IF EXISTS loan_installments_delete_own  ON kunity.loan_installments;
DROP POLICY IF EXISTS loan_repayments_update_own    ON kunity.loan_repayments;
DROP POLICY IF EXISTS loan_repayments_delete_own    ON kunity.loan_repayments;
DROP POLICY IF EXISTS loan_penalties_update_own     ON kunity.loan_penalties;
DROP POLICY IF EXISTS loan_penalties_delete_own     ON kunity.loan_penalties;

DROP POLICY IF EXISTS member_savings_update_own     ON kunity.member_savings;
DROP POLICY IF EXISTS member_savings_delete_own     ON kunity.member_savings;

-- An audit trail a subject can edit is not an audit trail.
DROP POLICY IF EXISTS audit_events_update_own       ON kunity.audit_events;
DROP POLICY IF EXISTS audit_events_delete_own       ON kunity.audit_events;
DROP POLICY IF EXISTS audit_events_insert_own       ON kunity.audit_events;

-- Withdrawal limits are a control, not a preference.
DROP POLICY IF EXISTS org_settings_update_own       ON kunity.org_settings;
DROP POLICY IF EXISTS org_settings_delete_own       ON kunity.org_settings;
DROP POLICY IF EXISTS org_settings_insert_own       ON kunity.org_settings;

-- The SACCO float is the source of payout money.
DROP POLICY IF EXISTS sacco_wallets_update_own      ON kunity.sacco_wallets;
DROP POLICY IF EXISTS sacco_wallets_delete_own      ON kunity.sacco_wallets;
DROP POLICY IF EXISTS sacco_wallets_insert_own      ON kunity.sacco_wallets;

DROP POLICY IF EXISTS reconciliation_sessions_update_own ON kunity.reconciliation_sessions;
DROP POLICY IF EXISTS reconciliation_sessions_delete_own ON kunity.reconciliation_sessions;

-- ---------------------------------------------------------------------------
-- public: wallet rows (SMS balance) are owned by the SACCO, not by a member
-- session. The SMS RPCs are SECURITY DEFINER.
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS wallets_update_own ON public.wallets;
DROP POLICY IF EXISTS wallets_delete_own ON public.wallets;
DROP POLICY IF EXISTS wallets_insert_own ON public.wallets;

-- ---------------------------------------------------------------------------
-- Defence in depth: even if a policy is ever recreated, the GRANT must not be
-- there. Client roles keep SELECT only on the ledger tables.
--
-- `generated_reports` is intentionally not touched: it holds report artefacts a
-- user may legitimately delete, and deleting one moves no money.
-- ---------------------------------------------------------------------------
REVOKE INSERT, UPDATE, DELETE, TRUNCATE
  ON kunity.journal_lines, kunity.journal_entries,
     kunity.accounts, kunity.loans, kunity.loan_installments,
     kunity.loan_repayments, kunity.loan_penalties, kunity.member_savings,
     kunity.audit_events, kunity.org_settings, kunity.sacco_wallets
  FROM anon, authenticated;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE
  ON public.wallets
  FROM anon, authenticated;

COMMIT;
