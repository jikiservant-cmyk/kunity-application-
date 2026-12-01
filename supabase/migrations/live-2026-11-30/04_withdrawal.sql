-- ============================================================================
-- LIVE APPLY PACK — file 04 of 05
--
-- kunity.member_withdraw_atomic — does not exist live, so this CREATES it.
--
-- CORRECTNESS NOTES AGAINST LIVE:
--   * accounts has no updated_at until file 01 — this file depends on 01.
--   * journal_lines has no loan_id until file 01; withdrawal does not set it.
--   * 'withdrawal' IS a valid journal_line_type label live. No enum change needed.
--   * sacco_wallets exists with organization_id/balance/last_updated/app_type.
--   * org_settings exists (organization_id, key, value) and is currently EMPTY,
--     so every limit below falls back to its default.
--   * loan_repayments.total_paid is GENERATED live — not touched by this file.
--
-- ROLLBACK: rollback-04.sql
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION kunity.member_withdraw_atomic(
  p_member_id       UUID,
  p_organization_id UUID,
  p_account_id      UUID,
  p_amount          NUMERIC,
  p_idempotency_key TEXT DEFAULT NULL,
  p_actor_id        UUID DEFAULT NULL,
  p_ip_address      INET DEFAULT NULL,
  p_user_agent      TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
DECLARE
  v_replay      JSONB;
  v_member      RECORD;
  v_account     RECORD;
  v_entry_id    UUID;
  v_cash_id     UUID;
  v_max_txn     NUMERIC;
  v_max_day     NUMERIC;
  v_max_count   INTEGER;
  v_today_total NUMERIC;
  v_today_count INTEGER;
  v_new_balance NUMERIC;
  v_actor       UUID;
  v_currency    TEXT;
  v_result      JSONB;
BEGIN
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'An idempotency key is required for a withdrawal'
      USING ERRCODE = '22023';
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Withdrawal amount must be greater than zero'
      USING ERRCODE = '22023';
  END IF;

  IF p_amount <> round(p_amount, 2) THEN
    RAISE EXCEPTION 'Withdrawal amount may have at most 2 decimal places'
      USING ERRCODE = '22023';
  END IF;

  IF p_amount >= 1e15 THEN
    RAISE EXCEPTION 'Withdrawal amount is out of range'
      USING ERRCODE = '22003';
  END IF;

  IF p_member_id IS NULL OR p_organization_id IS NULL OR p_account_id IS NULL THEN
    RAISE EXCEPTION 'Member, organization and account are required'
      USING ERRCODE = '22023';
  END IF;

  -- ---- idempotency (lock order: key -> member -> account) ----------------
  v_replay := kunity._money_claim_idempotency(
    p_organization_id, p_member_id, 'withdraw', p_idempotency_key,
    jsonb_build_object('amount', p_amount, 'account_id', p_account_id)
  );
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;

  -- ---- membership --------------------------------------------------------
  SELECT m.id, m.status, m.profile_id
  INTO v_member
  FROM kunity.members m
  WHERE m.id = p_member_id
    AND m.organization_id = p_organization_id
    AND m.deleted_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Member not found in this organization' USING ERRCODE = '42501';
  END IF;

  IF v_member.status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'Membership is not active (status: %)', v_member.status
      USING ERRCODE = '42501';
  END IF;

  -- FK-safe: journal_entries.created_by references kunity.profiles, which is
  -- empty live. _profile_or_null() yields NULL instead of a dangling id.
  v_actor := kunity._profile_or_null(COALESCE(p_actor_id, v_member.profile_id));

  -- ---- account -----------------------------------------------------------
  SELECT a.id, a.cached_balance, a.is_active, a.currency
  INTO v_account
  FROM kunity.accounts a
  WHERE a.id = p_account_id
    AND a.member_id = p_member_id
    AND a.organization_id = p_organization_id
    AND a.deleted_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    -- Same message whether it does not exist or belongs to someone else.
    RAISE EXCEPTION 'Account not found' USING ERRCODE = '42501';
  END IF;

  IF v_account.is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'Account is not active' USING ERRCODE = '42501';
  END IF;

  v_currency := COALESCE(v_account.currency, 'UGX');

  -- ---- limits (org_settings is empty live, so defaults apply) ------------
  SELECT COALESCE(NULLIF(value, '')::NUMERIC, 500000)
  INTO v_max_txn
  FROM kunity.org_settings
  WHERE organization_id = p_organization_id AND key = 'withdraw.max_per_txn';
  v_max_txn := COALESCE(v_max_txn, 500000);

  SELECT COALESCE(NULLIF(value, '')::NUMERIC, 2000000)
  INTO v_max_day
  FROM kunity.org_settings
  WHERE organization_id = p_organization_id AND key = 'withdraw.max_per_day';
  v_max_day := COALESCE(v_max_day, 2000000);

  SELECT COALESCE(NULLIF(value, '')::INTEGER, 5)
  INTO v_max_count
  FROM kunity.org_settings
  WHERE organization_id = p_organization_id AND key = 'withdraw.max_per_day_count';
  v_max_count := COALESCE(v_max_count, 5);

  IF p_amount > v_max_txn THEN
    RAISE EXCEPTION 'Withdrawal exceeds the per-transaction limit of %', v_max_txn
      USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(SUM(jl.credit), 0), COUNT(*)
  INTO v_today_total, v_today_count
  FROM kunity.journal_lines jl
  WHERE jl.account_id = p_account_id
    AND jl.line_type = 'withdrawal'
    AND jl.created_at >= date_trunc('day', clock_timestamp());

  IF v_today_total + p_amount > v_max_day THEN
    RAISE EXCEPTION 'Withdrawal would exceed the daily limit of %', v_max_day
      USING ERRCODE = '22023';
  END IF;

  IF v_today_count + 1 > v_max_count THEN
    RAISE EXCEPTION 'Withdrawal count would exceed the daily limit of %', v_max_count
      USING ERRCODE = '22023';
  END IF;

  -- ---- balance -----------------------------------------------------------
  IF COALESCE(v_account.cached_balance, 0) < p_amount THEN
    RAISE EXCEPTION 'Insufficient funds' USING ERRCODE = '22023';
  END IF;

  v_new_balance := COALESCE(v_account.cached_balance, 0) - p_amount;
  IF v_new_balance < 0 THEN
    RAISE EXCEPTION 'Withdrawal would overdraw the account' USING ERRCODE = '22023';
  END IF;

  -- ---- ledger ------------------------------------------------------------
  v_cash_id := kunity._org_system_account(
    p_organization_id, 'SYS-WALLET-01', 'Organizational Mobile Money Wallet',
    'asset', '%WALLET%'
  );

  IF v_cash_id IS NULL THEN
    RAISE EXCEPTION 'Missing organizational cash account for organization %', p_organization_id;
  END IF;

  UPDATE kunity.accounts
  SET cached_balance = v_new_balance, updated_at = NOW()
  WHERE id = p_account_id;

  INSERT INTO kunity.journal_entries (
    organization_id, reference, description, source_module, created_by, created_at, updated_at
  ) VALUES (
    p_organization_id,
    'WD-' || left(gen_random_uuid()::text, 8),
    'Member withdrawal (account ' || left(p_account_id::text, 8) || ')',
    'member_withdrawal', v_actor, NOW(), NOW()
  )
  RETURNING id INTO v_entry_id;

  INSERT INTO kunity.journal_lines (
    journal_entry_id, account_id, member_id, line_type, debit, credit, description, created_at, updated_at
  ) VALUES (
    v_entry_id, p_account_id, p_member_id, 'withdrawal', p_amount, 0,
    'Member withdrawal', NOW(), NOW()
  );

  INSERT INTO kunity.journal_lines (
    journal_entry_id, account_id, member_id, line_type, debit, credit, description, created_at, updated_at
  ) VALUES (
    v_entry_id, v_cash_id, NULL, 'withdrawal', 0, p_amount,
    'Cash paid out for member withdrawal', NOW(), NOW()
  );

  -- ---- SACCO float -------------------------------------------------------
  UPDATE kunity.sacco_wallets
  SET balance = COALESCE(balance, 0) - p_amount, last_updated = NOW()
  WHERE organization_id = p_organization_id AND deleted_at IS NULL;

  IF NOT FOUND THEN
    INSERT INTO kunity.sacco_wallets (organization_id, balance, last_updated, app_type)
    VALUES (p_organization_id, -p_amount, NOW(), 'sacco');
  END IF;

  -- ---- audit + completion ------------------------------------------------
  v_result := jsonb_build_object(
    'success', true,
    'action', 'withdraw',
    'journal_entry_id', v_entry_id,
    'account_id', p_account_id,
    'amount', p_amount,
    'new_balance', v_new_balance,
    'currency', v_currency,
    'idempotency_key', p_idempotency_key,
    'member_id', p_member_id
  );

  PERFORM kunity._money_audit(
    p_organization_id, v_actor, 'money.withdrawal', 'account', p_account_id,
    'Member withdrawal of ' || p_amount::text || ' ' || v_currency,
    v_result, p_ip_address, p_user_agent
  );

  PERFORM kunity._money_complete_idempotency(
    p_organization_id, 'withdraw', p_idempotency_key, v_result
  );

  RETURN v_result;
END;
$fn$;

REVOKE ALL ON FUNCTION kunity.member_withdraw_atomic(UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.member_withdraw_atomic(UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT)
  TO service_role;

COMMENT ON FUNCTION kunity.member_withdraw_atomic(UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT) IS
  'Atomic, idempotent, limited, audited member withdrawal. Debits the member wallet, credits the organizational cash account, decrements the SACCO float. Does NOT initiate an external payout.';

COMMIT;
