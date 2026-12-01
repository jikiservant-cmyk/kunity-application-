-- ============================================================================
-- LIVE APPLY PACK — opening balances + safe reconciliation (replaces 08)
--
-- WHY THIS FILE WAS REWRITTEN
--
-- File 08 shipped reconcile_money_balances(), which corrected cached_balance to
-- equal the journal. Probing live before running it showed that would have been
-- DESTRUCTIVE, not corrective:
--
--   account      created      cached    journal   first entry
--   WAL-1519     2026-06-28   12,000        0     2026-07-08
--   SAV-922026   2026-06-27    4,000   -2,000     2026-07-08
--   WAL-3908     2026-06-28    2,000        0     (never)
--   WAL-8253     2026-06-27    1,000    2,000     2026-07-08
--
--   The members' holdings PREDATE the journal, which only begins on
--   2026-07-08. Those balances were opened without an opening entry, so the
--   journal's zero is not evidence that the money is not owed. Forcing
--   cached_balance to the journal would have set WAL-1519 12,000 -> 0 and
--   driven SAV-922026 to -2,000: real member savings wiped to make a report
--   look clean.
--
--   That is the failure mode this file exists to prevent. The journal cannot
--   distinguish "this money was never recorded" from "this money was never
--   owed", so the reconciliation must not be allowed to guess. It now refuses
--   to touch an account whose journal history is younger than the account
--   itself until an opening balance has been recorded.
--
-- WHAT CHANGES
--
--   1. account_opening_balances — an explicit, dated, attributed record of what
--      was already in an account when the journal started. This is the missing
--      fact the reconciliation was guessing at.
--   2. post_opening_balance() — writes the balancing journal entry (asset /
--      liability accounts only; income and equity have no cash behind them) and
--      updates cached_balance in the same transaction.
--   3. v_balance_drift — now classifies every mismatch as one of:
--        opening_balance_missing  the journal is younger than the account
--        credit_opening_missing   journal nets negative on a liability
--        cached_balance_missing   debits in the journal, nothing in the cache
--        stale_journal_only       cache agrees with zero, journal is negative
--      so a human can tell a data-entry gap from a real discrepancy.
--   4. reconcile_money_balances() — REFUSES to touch an account that has no
--      opening balance recorded and whose journal does not cover its life.
--      Read-only by default; every applied correction is audited.
--
-- DEPENDS ON: 01, 03 (_money_audit), 06, 07, 08's predecessor objects.
-- ROLLBACK: rollback-08.sql
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 0. Remove the old, unsafe reconciliation objects.
--    v_float_position is kept: it is observational and never writes.
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS kunity.reconcile_money_balances(UUID, BOOLEAN, UUID);
DROP VIEW IF EXISTS kunity.v_balance_drift;
DROP VIEW IF EXISTS kunity.v_account_ledger_balance;

-- ----------------------------------------------------------------------------
-- 1. Opening balances: the fact the journal was missing.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS kunity.account_opening_balances (
  id                uuid        NOT NULL DEFAULT gen_random_uuid(),
  organization_id   uuid        NOT NULL,
  account_id        uuid        NOT NULL,
  amount            numeric     NOT NULL,
  effective_date    date        NOT NULL,
  journal_entry_id  uuid,
  note              text,
  created_by        uuid,
  actor_raw         uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT account_opening_balances_pkey PRIMARY KEY (id),
  CONSTRAINT account_opening_balances_org_fkey
    FOREIGN KEY (organization_id) REFERENCES kunity.organizations (id),
  CONSTRAINT account_opening_balances_account_fkey
    FOREIGN KEY (account_id) REFERENCES kunity.accounts (id),
  CONSTRAINT account_opening_balances_entry_fkey
    FOREIGN KEY (journal_entry_id) REFERENCES kunity.journal_entries (id),
  CONSTRAINT account_opening_balances_actor_fkey
    FOREIGN KEY (created_by) REFERENCES kunity.profiles (id),
  -- One opening balance per account, ever. A second one is not an "adjustment",
  -- it is a correction, and corrections belong in the journal as real entries.
  CONSTRAINT account_opening_balances_account_uniq UNIQUE (account_id),
  CONSTRAINT account_opening_balances_amount_chk CHECK (amount <> 0)
);

COMMENT ON TABLE kunity.account_opening_balances IS
  'Explicit record of the balance an account held before the journal began. Without this, a reconciliation cannot tell an unrecorded deposit from money that was never owed. Written only by kunity.post_opening_balance().';

CREATE INDEX IF NOT EXISTS idx_account_opening_balances_org
  ON kunity.account_opening_balances (organization_id, effective_date DESC);

ALTER TABLE kunity.account_opening_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE kunity.account_opening_balances FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE kunity.account_opening_balances FROM PUBLIC, anon, authenticated;
REVOKE REFERENCES, TRIGGER, MAINTAIN, DELETE, TRUNCATE
  ON TABLE kunity.account_opening_balances FROM service_role;
GRANT SELECT, INSERT ON TABLE kunity.account_opening_balances TO service_role;

-- ----------------------------------------------------------------------------
-- 2. The ledger view, redefined to include opening balances where they exist.
--
--    An account WITH an opening balance has a complete history: opening +
--    journal. An account WITHOUT one has only the journal, which may simply be
--    younger than the account. The view reports both and labels which is which,
--    instead of silently treating "no journal" as "no money".
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW kunity.v_account_ledger_balance
WITH (security_invoker = true) AS
WITH journal AS (
  SELECT
    jl.account_id,
    SUM(
      CASE
        WHEN a.account_category IN ('asset', 'expense')
          THEN COALESCE(jl.debit, 0) - COALESCE(jl.credit, 0)
        ELSE
          COALESCE(jl.credit, 0) - COALESCE(jl.debit, 0)
      END
    ) AS journal_balance,
    MIN(je.created_at) AS first_journal_at,
    COUNT(*)           AS line_count
  FROM kunity.journal_lines jl
  JOIN kunity.accounts a ON a.id = jl.account_id
  LEFT JOIN kunity.journal_entries je ON je.id = jl.journal_entry_id
  GROUP BY jl.account_id
)
SELECT
  a.id                    AS account_id,
  a.organization_id,
  a.member_id,
  a.code,
  a.account_category,
  a.cached_balance,
  a.created_at            AS account_created_at,
  COALESCE(j.journal_balance, 0)          AS journal_balance,
  ob.amount                               AS opening_balance,
  (ob.id IS NOT NULL)                     AS has_opening_balance,
  j.first_journal_at,
  COALESCE(j.line_count, 0)               AS journal_line_count,
  -- A complete history is one where the journal starts no later than the
  -- account itself, or where an opening balance has been recorded.
  (
    ob.id IS NOT NULL
    OR (j.first_journal_at IS NOT NULL AND j.first_journal_at <= a.created_at)
  )                                       AS history_is_complete,
  COALESCE(ob.amount, 0) + COALESCE(j.journal_balance, 0) AS ledger_balance
FROM kunity.accounts a
LEFT JOIN journal j ON j.account_id = a.id
LEFT JOIN kunity.account_opening_balances ob ON ob.account_id = a.id;

REVOKE ALL ON TABLE kunity.v_account_ledger_balance FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE kunity.v_account_ledger_balance TO service_role;

COMMENT ON VIEW kunity.v_account_ledger_balance IS
  'cached_balance next to opening_balance + journal_balance. history_is_complete is false when the journal begins after the account was opened and no opening balance was recorded -- in that state a mismatch is NOT evidence of an error.';

-- ----------------------------------------------------------------------------
-- 3. The drift view, now diagnostic rather than accusatory.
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
  v.journal_balance,
  v.opening_balance,
  v.account_created_at,
  v.first_journal_at,
  v.cached_balance - v.ledger_balance AS drift,
  CASE
    WHEN NOT v.history_is_complete                             THEN 'opening_balance_missing'
    WHEN v.journal_balance < 0 AND v.opening_balance IS NULL    THEN 'credit_opening_missing'
    WHEN v.journal_balance > 0 AND COALESCE(v.cached_balance, 0) = 0
                                                                THEN 'cached_balance_missing'
    WHEN v.journal_balance < 0                                 THEN 'stale_journal_only'
    WHEN v.cached_balance IS NULL                              THEN 'null_cached_balance'
    ELSE 'unexplained'
  END AS diagnosis
FROM kunity.v_account_ledger_balance v
WHERE v.cached_balance IS DISTINCT FROM v.ledger_balance;

REVOKE ALL ON TABLE kunity.v_balance_drift FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE kunity.v_balance_drift TO service_role;

COMMENT ON VIEW kunity.v_balance_drift IS
  'Every account whose cached_balance disagrees with opening + journal, with a diagnosis. empty is the only healthy state; opening_balance_missing is a data-entry gap, NOT a reason to zero a balance.';

-- ----------------------------------------------------------------------------
-- 4. post_opening_balance()
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION kunity.post_opening_balance(
  p_account_id     UUID,
  p_amount         NUMERIC,
  p_effective_date DATE    DEFAULT NULL,
  p_note           TEXT    DEFAULT NULL,
  p_actor_id       UUID    DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
DECLARE
  v_account RECORD;
  v_actor   UUID;
  v_entry   UUID;
  v_equity  UUID;
  v_date    DATE := COALESCE(p_effective_date, CURRENT_DATE);
  v_result  JSONB;
BEGIN
  IF p_account_id IS NULL THEN
    RAISE EXCEPTION 'An account is required' USING ERRCODE = '22023';
  END IF;

  IF p_amount IS NULL OR p_amount = 0 OR p_amount = 'NaN'::numeric THEN
    RAISE EXCEPTION 'An opening balance must be a non-zero, finite amount'
      USING ERRCODE = '22023';
  END IF;

  IF p_amount IN ('Infinity'::numeric, '-Infinity'::numeric) THEN
    RAISE EXCEPTION 'An opening balance must be a finite amount' USING ERRCODE = '22023';
  END IF;

  IF p_amount >= 1e15 OR p_amount <= -1e15 THEN
    RAISE EXCEPTION 'Opening balance is out of range' USING ERRCODE = '22003';
  END IF;

  SELECT a.id, a.organization_id, a.member_id, a.code, a.account_category,
         a.cached_balance, a.deleted_at
  INTO v_account
  FROM kunity.accounts a
  WHERE a.id = p_account_id
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Account not found' USING ERRCODE = '42501';
  END IF;

  IF v_account.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Account is deleted' USING ERRCODE = '22023';
  END IF;

  -- Only balance-sheet accounts hold money that was physically there before the
  -- system existed. An income or equity "opening balance" is a bookkeeping
  -- invention with no cash behind it, and posting one would create revenue out
  -- of nothing.
  IF v_account.account_category NOT IN ('asset', 'liability') THEN
    RAISE EXCEPTION
      'Opening balances are only meaningful for asset or liability accounts; % is %',
      v_account.code, v_account.account_category
      USING ERRCODE = '22023';
  END IF;

  IF EXISTS (SELECT 1 FROM kunity.account_opening_balances ob WHERE ob.account_id = p_account_id) THEN
    RAISE EXCEPTION 'An opening balance is already recorded for account %; post a journal entry to correct it', v_account.code
      USING ERRCODE = '23505';
  END IF;

  v_actor := kunity._profile_or_null(p_actor_id);

  SELECT a.id INTO v_equity
  FROM kunity.accounts a
  WHERE a.organization_id = v_account.organization_id
    AND a.member_id IS NULL
    AND a.code = 'SYS-OPENING-BALANCE'
    AND a.deleted_at IS NULL
    AND a.is_active IS TRUE
  LIMIT 1;

  IF v_equity IS NULL THEN
    INSERT INTO kunity.accounts (
      organization_id, member_id, name, code, account_category,
      currency, cached_balance, is_active, is_system, created_at
    ) VALUES (
      v_account.organization_id, NULL, 'Opening Balance Equity', 'SYS-OPENING-BALANCE', 'equity',
      'UGX', 0, true, true, NOW()
    ) RETURNING id INTO v_equity;
  END IF;

  INSERT INTO kunity.journal_entries (
    organization_id, reference, description, source_module, created_by, created_at, updated_at
  ) VALUES (
    v_account.organization_id,
    'OB-' || upper(replace(gen_random_uuid()::text, '-', '')),
    'Opening balance for ' || v_account.code,
    'opening_balance', v_actor, NOW(), NOW()
  ) RETURNING id INTO v_entry;

  -- The member/asset leg. Positive means the account held money.
  --
  -- line_type is 'other': kunity.journal_line_type has no 'opening_balance'
  -- label, and ALTER TYPE ... ADD VALUE cannot run inside the transaction that
  -- uses the value. The opening-balance meaning is carried by source_module
  -- ('opening_balance') and by the account_opening_balances row itself, so no
  -- information is lost and this file stays applyable in one transaction.
  INSERT INTO kunity.journal_lines (
    journal_entry_id, account_id, member_id, line_type, debit, credit, description, created_at, updated_at
  ) VALUES (
    v_entry, v_account.id, v_account.member_id, 'other',
    CASE WHEN p_amount > 0 THEN p_amount ELSE 0 END,
    CASE WHEN p_amount < 0 THEN -p_amount ELSE 0 END,
    'Opening balance', NOW(), NOW()
  );

  -- The equity leg, exactly opposite. Income/equity is credit-normal.
  INSERT INTO kunity.journal_lines (
    journal_entry_id, account_id, member_id, line_type, debit, credit, description, created_at, updated_at
  ) VALUES (
    v_entry, v_equity, NULL, 'other',
    CASE WHEN p_amount < 0 THEN -p_amount ELSE 0 END,
    CASE WHEN p_amount > 0 THEN p_amount ELSE 0 END,
    'Opening balance equity', NOW(), NOW()
  );

  INSERT INTO kunity.account_opening_balances (
    organization_id, account_id, amount, effective_date, journal_entry_id,
    note, created_by, actor_raw
  ) VALUES (
    v_account.organization_id, p_account_id, p_amount, v_date, v_entry,
    p_note, v_actor, p_actor_id
  );

  -- In-statement, so it cannot be lost under concurrency.
  UPDATE kunity.accounts
  SET cached_balance = COALESCE(cached_balance, 0) + p_amount, updated_at = NOW()
  WHERE id = p_account_id;

  v_result := jsonb_build_object(
    'success', true, 'action', 'opening_balance',
    'account_id', p_account_id, 'code', v_account.code,
    'amount', p_amount, 'effective_date', v_date,
    'journal_entry_id', v_entry, 'equity_account_id', v_equity
  );

  PERFORM kunity._money_audit(
    v_account.organization_id, v_actor, 'money.opening_balance', 'account', p_account_id,
    'Opening balance of ' || p_amount::text || ' recorded for ' || v_account.code,
    v_result, NULL, 'post_opening_balance'
  );

  RETURN v_result;
END;
$fn$;

REVOKE ALL ON FUNCTION kunity.post_opening_balance(UUID, NUMERIC, DATE, TEXT, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.post_opening_balance(UUID, NUMERIC, DATE, TEXT, UUID)
  TO service_role;

COMMENT ON FUNCTION kunity.post_opening_balance(UUID, NUMERIC, DATE, TEXT, UUID) IS
  'Records what an account already held before the journal existed: a balanced journal entry against SYS-OPENING-BALANCE plus the cached_balance move. Asset/liability accounts only, once per account, audited.';

-- ----------------------------------------------------------------------------
-- 5. reconcile_money_balances() — now refuses to guess.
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
  v_rows      JSONB;
  v_count     INTEGER;
  v_total     NUMERIC;
  v_blocked   INTEGER;
  v_blocked_ids JSONB;
  v_actor     UUID;
BEGIN
  v_actor := kunity._profile_or_null(p_actor_id);

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'account_id', d.account_id, 'code', d.code, 'category', d.account_category,
           'cached', d.cached_balance, 'ledger', d.ledger_balance,
           'drift', d.drift, 'diagnosis', d.diagnosis
         ) ORDER BY abs(d.drift) DESC), '[]'::jsonb),
         count(*),
         COALESCE(SUM(abs(d.drift)), 0),
         count(*) FILTER (WHERE NOT EXISTS (
           SELECT 1 FROM kunity.v_account_ledger_balance v
           WHERE v.account_id = d.account_id AND v.history_is_complete
         )),
         COALESCE(jsonb_agg(d.account_id) FILTER (WHERE NOT EXISTS (
           SELECT 1 FROM kunity.v_account_ledger_balance v
           WHERE v.account_id = d.account_id AND v.history_is_complete
         )), '[]'::jsonb)
  INTO v_rows, v_count, v_total, v_blocked, v_blocked_ids
  FROM kunity.v_balance_drift d
  WHERE p_organization_id IS NULL OR d.organization_id = p_organization_id;

  IF NOT p_apply THEN
    RETURN jsonb_build_object(
      'applied', false,
      'accounts_out_of_balance', v_count,
      'total_absolute_drift', v_total,
      'accounts_blocked_missing_history', v_blocked,
      'accounts', v_rows,
      'note', CASE WHEN v_blocked > 0
                THEN 'Some accounts have no opening balance and a journal younger than the account. Correcting those would zero real member money; post an opening balance first.'
                ELSE 'Every mismatch here has a complete history, so it is a genuine discrepancy.' END
    );
  END IF;

  IF v_blocked > 0 THEN
    RAISE EXCEPTION
      'Refusing to reconcile: % account(s) have no opening balance and a journal that does not cover their life. Post an opening balance for each first, or this would erase real balances. Blocked: %',
      v_blocked, v_blocked_ids
      USING ERRCODE = '22023';
  END IF;

  PERFORM kunity._money_audit(
    d.organization_id, v_actor, 'money.reconciliation', 'account', d.account_id,
    'Reconciled cached_balance to ledger: ' || d.cached_balance::text
      || ' -> ' || d.ledger_balance::text || ' (' || d.diagnosis || ')',
    jsonb_build_object(
      'before', d.cached_balance, 'after', d.ledger_balance,
      'drift', d.drift, 'code', d.code, 'diagnosis', d.diagnosis,
      'actor_raw', p_actor_id
    ),
    NULL, 'reconcile_money_balances'
  )
  FROM kunity.v_balance_drift d
  WHERE (p_organization_id IS NULL OR d.organization_id = p_organization_id);

  UPDATE kunity.accounts a
  SET cached_balance = d.ledger_balance, updated_at = NOW()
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
  'Recomputes cached_balance from opening balance + journal. Read-only unless p_apply. REFUSES to apply while any account lacks the history to justify a correction. Does not touch sacco_wallets.';

COMMIT;
