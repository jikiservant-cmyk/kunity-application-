-- ============================================================================
-- LIVE APPLY PACK — file 06 of 05 (addendum)
--
-- Fixes the four defects found by self-challenge, and adds per-SACCO control of
-- withdrawals:
--
--   1. The daily AMOUNT limit was dead code. It summed SUM(jl.credit) over
--      line_type='withdrawal', but the member's withdrawal line is the DEBIT
--      side, so the sum was always 0. Proven live on 2026-12-01: three
--      withdrawals of 1 000 UGX produced SUM(credit)=0, COUNT=3. Now sums
--      debit minus credit, so a reversal that posts a credit cannot inflate the
--      headroom.
--
--   2. "Daily" meant UTC midnight, i.e. 03:00 in Kampala. The window now
--      resets at the SACCO's local midnight, configurable per organisation
--      (withdraw.timezone, default Africa/Kampala).
--
--   3. Silent negative wallet: when no sacco_wallets row existed the function
--      INSERTed one with a negative balance. Now it raises instead, because a
--      negative float is an operations decision, not something a member
--      withdrawal should create.
--
--   4. No way to disable withdrawals. Now three levels, checked in this order:
--
--        a) withdraw.enabled          per SACCO master switch (default false)
--        b) savings_products.allows_withdrawals   per product opt-in
--        c) withdraw.max_per_txn / max_per_day / max_per_day_count
--
--      A SACCO that does not want withdrawals simply never turns (a) on. That
--      is the safe default: a SACCO that has not configured withdrawals cannot
--      accidentally allow them.
--
-- SETTINGS ARE READ FROM kunity.org_settings, one row per (organization_id, key):
--
--   key                      | type    | default when absent
--   -------------------------+---------+---------------------
--   withdraw.enabled         | boolean | false
--   withdraw.max_per_txn     | numeric | 500000
--   withdraw.max_per_day     | numeric | 2000000
--   withdraw.max_per_day_count | integer | 5
--   withdraw.timezone        | text    | Africa/Kampala
--
-- Values are validated on read: a non-numeric limit, a negative limit or an
-- unknown timezone falls back to the default instead of silently disabling the
-- control or breaking the withdrawal. Malformed config must never be able to
-- remove a limit.
--
-- ROLLBACK: rollback-06.sql
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Setting reader. Typed, validated, falls back to the default.
--
--    Deliberately NOT a single generic function: each typed reader owns its own
--    validation, so an org cannot set 'withdraw.max_per_txn' = 'abc' and end up
--    with no limit.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION kunity._setting_num(
  p_organization_id UUID,
  p_key             TEXT,
  p_default         NUMERIC
)
RETURNS NUMERIC
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
DECLARE
  v_raw TEXT;
  v_out NUMERIC;
BEGIN
  SELECT s.value INTO v_raw
  FROM kunity.org_settings s
  WHERE s.organization_id = p_organization_id AND s.key = p_key;

  IF v_raw IS NULL OR btrim(v_raw) = '' THEN
    RETURN p_default;
  END IF;

  BEGIN
    v_out := btrim(v_raw)::NUMERIC;
  EXCEPTION WHEN others THEN
    RETURN p_default;      -- unparseable -> the safe, documented default
  END;

  IF v_out IS NULL OR v_out < 0 OR v_out::text IN ('NaN', 'Infinity', '-Infinity') THEN
    RETURN p_default;
  END IF;

  RETURN v_out;
END;
$fn$;

CREATE OR REPLACE FUNCTION kunity._setting_int(
  p_organization_id UUID,
  p_key             TEXT,
  p_default         INTEGER
)
RETURNS INTEGER
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
DECLARE
  v_num NUMERIC;
BEGIN
  v_num := kunity._setting_num(p_organization_id, p_key, p_default::NUMERIC);
  IF v_num < 0 OR v_num > 2147483647 THEN
    RETURN p_default;
  END IF;
  RETURN trunc(v_num)::INTEGER;
END;
$fn$;

CREATE OR REPLACE FUNCTION kunity._setting_bool(
  p_organization_id UUID,
  p_key             TEXT,
  p_default         BOOLEAN
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
DECLARE
  v_raw TEXT;
BEGIN
  SELECT lower(btrim(s.value)) INTO v_raw
  FROM kunity.org_settings s
  WHERE s.organization_id = p_organization_id AND s.key = p_key;

  IF v_raw IS NULL OR v_raw = '' THEN
    RETURN p_default;
  END IF;

  IF v_raw IN ('true', 't', 'yes', 'y', 'on', '1')  THEN RETURN true;  END IF;
  IF v_raw IN ('false', 'f', 'no', 'n', 'off', '0') THEN RETURN false; END IF;

  RETURN p_default;        -- unrecognised -> default, never "enabled" by accident
END;
$fn$;

-- Resolve the org's local midnight. An invalid timezone name must not break
-- withdrawals, so we fall back to UTC and carry on.
CREATE OR REPLACE FUNCTION kunity._day_start_local(
  p_organization_id UUID,
  p_tz_override     TEXT DEFAULT NULL
)
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
DECLARE
  v_tz TEXT;
  v_start TIMESTAMPTZ;
BEGIN
  v_tz := COALESCE(
    NULLIF(btrim(p_tz_override), ''),
    (SELECT btrim(s.value) FROM kunity.org_settings s
      WHERE s.organization_id = p_organization_id AND s.key = 'withdraw.timezone'),
    'Africa/Kampala'
  );

  BEGIN
    v_start := date_trunc('day', clock_timestamp() AT TIME ZONE v_tz) AT TIME ZONE v_tz;
  EXCEPTION WHEN others THEN
    BEGIN
      v_start := date_trunc('day', clock_timestamp() AT TIME ZONE 'Africa/Kampala') AT TIME ZONE 'Africa/Kampala';
    EXCEPTION WHEN others THEN
      v_start := date_trunc('day', clock_timestamp());
    END;
  END;

  RETURN v_start;
END;
$fn$;

REVOKE ALL ON FUNCTION kunity._setting_num(UUID, TEXT, NUMERIC)  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION kunity._setting_int(UUID, TEXT, INTEGER)  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION kunity._setting_bool(UUID, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION kunity._day_start_local(UUID, TEXT)       FROM PUBLIC, anon, authenticated;

COMMIT;

-- ---------------------------------------------------------------------------
-- 2. member_withdraw_atomic, corrected.
--
--    Compared with file 04:
--      * daily amount now sums debit-credit (was SUM(credit), always 0)
--      * the day window resets at the SACCO's local midnight, not UTC
--      * withdraw.enabled is checked first (default FALSE)
--      * the member's savings product must have allows_withdrawals = true
--      * limits come from org_settings with validated defaults
--      * no more silent negative sacco_wallets row
--
--    Lock order is unchanged and still the documented one:
--      idempotency -> members -> accounts -> loans -> loan_installments
-- ---------------------------------------------------------------------------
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
  v_wallet      RECORD;
  v_cash_id     UUID;
  v_max_txn     NUMERIC;
  v_max_day     NUMERIC;
  v_max_count   INTEGER;
  v_day_start   TIMESTAMPTZ;
  v_today_total NUMERIC;
  v_today_count INTEGER;
  v_new_balance NUMERIC;
  v_actor       UUID;
  v_currency    TEXT;
  v_product     RECORD;
  v_result      JSONB;
BEGIN
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'An idempotency key is required for a withdrawal'
      USING ERRCODE = '22023';
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Withdrawal amount must be greater than zero' USING ERRCODE = '22023';
  END IF;

  IF p_amount <> round(p_amount, 2) THEN
    RAISE EXCEPTION 'Withdrawal amount may have at most 2 decimal places' USING ERRCODE = '22023';
  END IF;

  IF p_amount >= 1e15 THEN
    RAISE EXCEPTION 'Withdrawal amount is out of range' USING ERRCODE = '22003';
  END IF;

  IF p_member_id IS NULL OR p_organization_id IS NULL OR p_account_id IS NULL THEN
    RAISE EXCEPTION 'Member, organization and account are required' USING ERRCODE = '22023';
  END IF;

  -- ---- member ------------------------------------------------------------
  -- Identity is established BEFORE the idempotency claim and BEFORE any
  -- per-SACCO policy is read, so an invalid member or organization cannot learn
  -- whether withdrawals are enabled for that SACCO.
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

  v_replay := kunity._money_claim_idempotency(
    p_organization_id, p_member_id, 'withdraw', p_idempotency_key
  );
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;

  -- ---- SACCO master switch ------------------------------------------------
  -- Default is FALSE: a SACCO that has not deliberately enabled withdrawals
  -- does not offer them.
  IF NOT kunity._setting_bool(p_organization_id, 'withdraw.enabled', false) THEN
    RAISE EXCEPTION 'Withdrawals are not enabled for this SACCO'
      USING ERRCODE = '22023';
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

  -- ---- product opt-in ----------------------------------------------------
  -- savings_products.allows_withdrawals already existed live. If the member has
  -- exactly one active savings link we honour it. If they have none, or several
  -- with conflicting settings, we fall back to the SACCO switch alone and let
  -- the limits below decide, rather than guessing which product governs.
  -- A FROZEN savings link must not be usable to withdraw. Live data has
  -- member_savings.status in ('active','frozen'), so filtering on 'active'
  -- alone would quietly skip a frozen link and let the withdrawal proceed.
  IF EXISTS (
    SELECT 1 FROM kunity.member_savings ms
    WHERE ms.account_id = p_account_id
      AND ms.member_id = p_member_id
      AND ms.organization_id = p_organization_id
      AND ms.deleted_at IS NULL
      AND ms.status = 'frozen'
  ) THEN
    RAISE EXCEPTION 'This savings account is frozen; withdrawals are not allowed'
      USING ERRCODE = '22023';
  END IF;

  -- Product opt-in. Checked for every live savings link on this account; a
  -- single product that forbids withdrawals blocks the withdrawal.
  FOR v_product IN
    SELECT sp.allows_withdrawals
    FROM kunity.member_savings ms
    JOIN kunity.savings_products sp ON sp.id = ms.savings_product_id
    WHERE ms.member_id = p_member_id
      AND ms.organization_id = p_organization_id
      AND ms.deleted_at IS NULL
      AND ms.status <> 'closed'
      AND sp.organization_id = p_organization_id
      AND sp.deleted_at IS NULL
  LOOP
    IF v_product.allows_withdrawals IS FALSE THEN
      RAISE EXCEPTION 'Withdrawals are not allowed on this savings product'
        USING ERRCODE = '22023';
    END IF;
  END LOOP;

  -- ---- limits ------------------------------------------------------------
  v_max_txn   := kunity._setting_num(p_organization_id, 'withdraw.max_per_txn',       500000);
  v_max_day   := kunity._setting_num(p_organization_id, 'withdraw.max_per_day',       2000000);
  v_max_count := kunity._setting_int(p_organization_id, 'withdraw.max_per_day_count', 5);
  v_day_start := kunity._day_start_local(p_organization_id, NULL);

  IF v_max_txn <= 0 THEN
    RAISE EXCEPTION 'Withdrawals are disabled for this SACCO (per-transaction limit is zero)'
      USING ERRCODE = '22023';
  END IF;

  IF p_amount > v_max_txn THEN
    RAISE EXCEPTION 'Withdrawal exceeds the per-transaction limit of %', v_max_txn
      USING ERRCODE = '22023';
  END IF;

  -- Daily accumulation. The member's own withdrawal line is a DEBIT, so the
  -- amount withdrawn today is SUM(debit) - SUM(credit). Summing credit alone
  -- (as file 04 did) always returned 0 and left the daily cap unenforced.
  SELECT COALESCE(SUM(COALESCE(jl.debit, 0) - COALESCE(jl.credit, 0)), 0),
         COUNT(*)
  INTO v_today_total, v_today_count
  FROM kunity.journal_lines jl
  WHERE jl.account_id = p_account_id
    AND jl.line_type = 'withdrawal'
    AND jl.created_at >= v_day_start;

  IF v_max_day > 0 AND v_today_total + p_amount > v_max_day THEN
    RAISE EXCEPTION 'Withdrawal would exceed the daily limit of %', v_max_day
      USING ERRCODE = '22023';
  END IF;

  IF v_max_count > 0 AND v_today_count + 1 > v_max_count THEN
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

  -- ---- double entry ------------------------------------------------------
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
  -- Lock the wallet, then move it. No silent INSERT with a negative balance:
  -- a SACCO without a float row is a provisioning problem that must be fixed
  -- by an operator, not papered over by a member withdrawal.
  SELECT w.id, w.balance INTO v_wallet
  FROM kunity.sacco_wallets w
  WHERE w.organization_id = p_organization_id AND w.deleted_at IS NULL
  ORDER BY w.created_at ASC
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'This SACCO has no float wallet configured; a withdrawal cannot be recorded'
      USING ERRCODE = '22023';
  END IF;

  UPDATE kunity.sacco_wallets
  SET balance = COALESCE(v_wallet.balance, 0) - p_amount, last_updated = NOW()
  WHERE id = v_wallet.id;

  v_result := jsonb_build_object(
    'success', true, 'action', 'withdraw', 'journal_entry_id', v_entry_id,
    'account_id', p_account_id, 'amount', p_amount, 'new_balance', v_new_balance,
    'currency', v_currency, 'idempotency_key', p_idempotency_key, 'member_id', p_member_id,
    'day_start', v_day_start, 'daily_total_after', v_today_total + p_amount,
    'daily_count_after', v_today_count + 1,
    'limits', jsonb_build_object(
      'max_per_txn', v_max_txn, 'max_per_day', v_max_day, 'max_per_day_count', v_max_count
    )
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
