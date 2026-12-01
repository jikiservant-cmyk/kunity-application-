-- ============================================================================
-- LIVE APPLY PACK — file 08 of 08
--
-- Making the ledger the source of truth for balances.
--
-- WHY THIS FILE EXISTS
--
--   There are three places a balance is written:
--     1. kunity.accounts.cached_balance      (member wallets, and system accounts)
--     2. kunity.sacco_wallets.balance        (the SACCO's float)
--     3. the journal                          (kunity.journal_lines)
--
--   Nothing keeps them in step. There is no trigger on journal_lines, on
--   accounts, or on sacco_wallets — verified against pg_trigger, not assumed.
--   Each money RPC therefore has to remember to update the balance itself, and
--   the deposit webhook (process_livepay_webhook) does NOT: it debits
--   SYS-WALLET-01 in the journal and then only bumps sacco_wallets.balance, so
--   the member is credited in the ledger and their cached_balance never moves.
--
-- WHAT THIS FILE DOES
--
--   reconcile_money_balances() recomputes the ledger balance of every account
--   and reports the drift. It is READ-ONLY by default. Correcting needs an
--   explicit p_apply := true, and even then every correction is journalled in
--   audit_events, so a balance never changes silently.
--
--   That split is deliberate. A reconciliation routine that silently "fixes"
--   balances is how a real discrepancy gets buried: at the moment you most need
--   to see what happened, the evidence is gone. This one first tells you what
--   is wrong, by account, and only writes when asked.
--
-- SIGN CONVENTION
--
--   Debit-normal categories: asset, expense     -> balance = SUM(debit - credit)
--   Credit-normal categories: liability, income, equity
--                                              -> balance = SUM(credit - debit)
--
--   A member wallet is a liability. A withdrawal debits it, which lowers the
--   balance under this convention. That is the same arithmetic
--   member_withdraw_atomic and process_livepay_webhook already use.
--
-- THE FLOAT IS NOT DERIVED FROM THE LEDGER
--
--   sacco_wallets.balance is an operational cash position: how much the SACCO
--   can actually pay out right now. It is NOT the sum of the member savings
--   ledger, and reconciling it to SYS-WALLET-01 would be wrong — SYS-WALLET-01
--   is an accounting asset that can legitimately hold cash the float does not.
--   It is reported separately, as an observation only, and never rewritten.
--
-- ROLLBACK: rollback-08.sql
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. The ledger balance, as a view. One definition, used by everything else.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW kunity.v_account_ledger_balance
WITH (security_invoker = true) AS
SELECT
  a.id                    AS account_id,
  a.organization_id,
  a.member_id,
  a.code,
  a.account_category,
  a.cached_balance,
  COALESCE(SUM(
    CASE
      WHEN a.account_category IN ('asset', 'expense')
        THEN COALESCE(jl.debit, 0) - COALESCE(jl.credit, 0)
      ELSE
        COALESCE(jl.credit, 0) - COALESCE(jl.debit, 0)
    END
  ), 0) AS ledger_balance
FROM kunity.accounts a
LEFT JOIN kunity.journal_lines jl
  ON jl.account_id = a.id
GROUP BY a.id, a.organization_id, a.member_id, a.code,
         a.account_category, a.cached_balance;

REVOKE ALL ON TABLE kunity.v_account_ledger_balance FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE kunity.v_account_ledger_balance TO service_role;

COMMENT ON VIEW kunity.v_account_ledger_balance IS
  'Ledger-derived balance per account. cache_drift = cached_balance - ledger_balance. Debit-normal for asset/expense, credit-normal otherwise.';

-- ----------------------------------------------------------------------------
-- 2. The drift report. This is what a nightly job should run and alert on.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW kunity.v_balance_drift
WITH (security_invoker = true) AS
SELECT
  v.account_id,
  v.organization_id,
  v.member_id,
  v.code,
  v.account_category,
  v.cached_balance,
  v.ledger_balance,
  v.cached_balance - v.ledger_balance AS drift
FROM kunity.v_account_ledger_balance v
WHERE v.cached_balance IS DISTINCT FROM v.ledger_balance;

REVOKE ALL ON TABLE kunity.v_balance_drift FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE kunity.v_balance_drift TO service_role;

COMMENT ON VIEW kunity.v_balance_drift IS
  'Accounts whose cached_balance disagrees with the journal. Empty is the only healthy state.';

-- ----------------------------------------------------------------------------
-- 3. reconcile_money_balances()
--
--    p_apply := false (default)  report only
--    p_apply := true             set cached_balance := ledger_balance, and
--                                write one audit row per corrected account
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION kunity.reconcile_money_balances(
  p_organization_id UUID    DEFAULT NULL,
  p_apply           BOOLEAN DEFAULT false,
  p_actor_id        UUID    DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
DECLARE
  v_rows     JSONB;
  v_count    INTEGER;
  v_total    NUMERIC;
  v_actor    UUID;
BEGIN
  v_actor := kunity._profile_or_null(p_actor_id);

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'account_id', d.account_id,
           'code',       d.code,
           'category',   d.account_category,
           'cached',     d.cached_balance,
           'ledger',     d.ledger_balance,
           'drift',      d.drift
         ) ORDER BY abs(d.drift) DESC), '[]'::jsonb),
         count(*),
         COALESCE(SUM(abs(d.drift)), 0)
  INTO v_rows, v_count, v_total
  FROM kunity.v_balance_drift d
  WHERE p_organization_id IS NULL OR d.organization_id = p_organization_id;

  IF NOT p_apply THEN
    RETURN jsonb_build_object(
      'applied', false,
      'accounts_out_of_balance', v_count,
      'total_absolute_drift', v_total,
      'accounts', v_rows
    );
  END IF;

  -- Correct, and journal the correction BEFORE the value moves. If the update
  -- succeeds and the audit insert fails, the whole statement rolls back: a
  -- balance never changes without a record of it.
  PERFORM kunity._money_audit(
    d.organization_id, v_actor, 'money.reconciliation', 'account', d.account_id,
    'Reconciled cached_balance to ledger: ' || d.cached_balance::text
      || ' -> ' || d.ledger_balance::text,
    jsonb_build_object(
      'before', d.cached_balance,
      'after',  d.ledger_balance,
      'drift',  d.drift,
      'code',   d.code,
      'actor_raw', p_actor_id
    ),
    NULL, 'reconcile_money_balances'
  )
  FROM kunity.v_balance_drift d
  WHERE p_organization_id IS NULL OR d.organization_id = p_organization_id;

  UPDATE kunity.accounts a
  SET cached_balance = d.ledger_balance,
      updated_at     = NOW()
  FROM kunity.v_balance_drift d
  WHERE a.id = d.account_id
    AND (p_organization_id IS NULL OR d.organization_id = p_organization_id);

  RETURN jsonb_build_object(
    'applied', true,
    'accounts_corrected', v_count,
    'total_absolute_drift_corrected', v_total,
    'accounts', v_rows
  );
END;
$fn$;

REVOKE ALL ON FUNCTION kunity.reconcile_money_balances(UUID, BOOLEAN, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.reconcile_money_balances(UUID, BOOLEAN, UUID)
  TO service_role;

COMMENT ON FUNCTION kunity.reconcile_money_balances(UUID, BOOLEAN, UUID) IS
  'Recomputes cached_balance from the journal. Read-only unless p_apply = true; every correction is audited. Does not touch sacco_wallets.';

-- ----------------------------------------------------------------------------
-- 4. The float, for observation. Never rewritten.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW kunity.v_float_position
WITH (security_invoker = true) AS
SELECT
  w.organization_id,
  w.balance                        AS float_balance,
  COALESCE(SUM(jl.debit) - SUM(jl.credit), 0) AS asset_ledger_balance,
  COUNT(*) FILTER (WHERE p.status IN ('pending', 'sending')) AS payouts_in_flight,
  COALESCE(SUM(p.amount) FILTER (WHERE p.status IN ('pending', 'sending')), 0)
                                   AS payouts_in_flight_amount
FROM kunity.sacco_wallets w
LEFT JOIN kunity.accounts a
  ON a.organization_id = w.organization_id
 AND a.code = 'SYS-WALLET-01'
 AND a.member_id IS NULL
LEFT JOIN kunity.journal_lines jl ON jl.account_id = a.id
LEFT JOIN kunity.withdrawal_payouts p ON p.organization_id = w.organization_id
WHERE w.deleted_at IS NULL
GROUP BY w.organization_id, w.balance;

REVOKE ALL ON TABLE kunity.v_float_position FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE kunity.v_float_position TO service_role;

COMMENT ON VIEW kunity.v_float_position IS
  'SACCO float next to the SYS-WALLET-01 ledger and the payouts still owed. Observational: the float is a cash position, not a ledger balance, so a mismatch here is information, not an error to auto-fix.';

COMMIT;
