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
--    Compared with the previous revision of THIS file (round 12 review):
--      * SACCO float is reserved and checked BEFORE any money moves, and can
--        no longer go negative. 9,000 of float used to cover a 500,000 payout.
--      * the product check is tied to the account being debited. It used to
--        loop over the member's OTHER savings links, which blocked a member
--        with a fixed-deposit product and ignored the debited account's own
--        product.
--      * savings_products.min_balance is enforced (it existed live, unused).
--      * an account with no savings link is refused unless the SACCO opts in
--        via withdraw.allow_unspecified_accounts.
--      * the daily cap counts every account the member holds, not just one.
--      * the cash account is resolved by exact code; no ILIKE, no
--        self-provisioning inside a money path.
--      * journal reference is 32 hex chars + key, not 8.
--      * NaN is rejected explicitly instead of relying on NaN >= 1e15.
--      * lock_timeout 5s so a queued retry fails instead of hanging.
--
--    Lock order is unchanged and still the documented one:
--      members -> accounts -> sacco_wallets
--    (the idempotency row is inserted, not locked, before the member row)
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
#variable_conflict use_column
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
  v_savings_rows INTEGER;
  v_blocking     INTEGER;
  v_min_balance NUMERIC;
  v_result      JSONB;
BEGIN
  -- A retry that is queued behind the first attempt on the same member row
  -- must not hang forever. 5s is far above a normal commit.
  PERFORM set_config('lock_timeout', '5s', true);

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'An idempotency key is required for a withdrawal'
      USING ERRCODE = '22023';
  END IF;

  IF p_amount IS NULL OR p_amount <> p_amount THEN
    RAISE EXCEPTION 'Withdrawal amount must be a finite number greater than zero'
      USING ERRCODE = '22023';
  END IF;

  IF p_amount <= 0 THEN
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
  -- LOCK ORDER (documented, every money RPC must follow it):
  --   members -> accounts -> sacco_wallets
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
    p_organization_id, p_member_id, 'withdraw', p_idempotency_key,
    jsonb_build_object('amount', p_amount, 'account_id', p_account_id)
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

  -- ---- savings link ------------------------------------------------------
  -- This used to loop over every savings link the MEMBER held and ignore the
  -- account being debited. Two consequences, both real:
  --   * a member with a fixed-deposit product (allows_withdrawals = false) was
  --     blocked from withdrawing their ordinary savings;
  --   * the reverse — an account with a permissive product let the member's
  --     whole balance out of an account whose own product forbids it.
  -- The check is now tied to the account being debited.
  SELECT count(*), count(*) FILTER (WHERE ms.status <> 'active')
  INTO v_savings_rows, v_blocking
  FROM kunity.member_savings ms
  WHERE ms.account_id = p_account_id
    AND ms.member_id = p_member_id
    AND ms.organization_id = p_organization_id
    AND ms.deleted_at IS NULL;

  IF v_savings_rows > 0 THEN
    -- Live carries a CHECK allowing only ('active','closed','frozen'), so this
    -- allowlist and the frozen check below agree.
    IF v_blocking > 0 THEN
      RAISE EXCEPTION 'This savings account is frozen or closed; withdrawals are not allowed'
        USING ERRCODE = '22023';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM kunity.member_savings ms
      JOIN kunity.savings_products sp ON sp.id = ms.savings_product_id
      WHERE ms.account_id = p_account_id
        AND ms.member_id = p_member_id
        AND ms.organization_id = p_organization_id
        AND ms.deleted_at IS NULL
        AND sp.organization_id = p_organization_id
        AND sp.deleted_at IS NULL
        AND sp.allows_withdrawals IS FALSE
    ) THEN
      RAISE EXCEPTION 'Withdrawals are not allowed on this savings product'
        USING ERRCODE = '22023';
    END IF;

    -- savings_products.min_balance existed live and was never enforced: a
    -- product with a 20,000 floor could be drained to zero by withdrawals.
    SELECT MAX(COALESCE(sp.min_balance, 0))
    INTO v_min_balance
    FROM kunity.member_savings ms
    JOIN kunity.savings_products sp ON sp.id = ms.savings_product_id
    WHERE ms.account_id = p_account_id
      AND ms.member_id = p_member_id
      AND ms.organization_id = p_organization_id
      AND ms.deleted_at IS NULL
      AND sp.organization_id = p_organization_id
      AND sp.deleted_at IS NULL;

    IF COALESCE(v_min_balance, 0) > 0
       AND COALESCE(v_account.cached_balance, 0) - p_amount < v_min_balance THEN
      RAISE EXCEPTION 'Withdrawal would leave less than the minimum balance of %', v_min_balance
        USING ERRCODE = '22023';
    END IF;
  ELSE
    -- No savings link on this account. Live has no share/loan accounts yet, but
    -- when they arrive they must not be withdrawable through this RPC. Opt in
    -- per account category in org_settings instead of assuming.
    IF NOT kunity._setting_bool(
      p_organization_id,
      'withdraw.allow_unspecified_accounts',
      false
    ) THEN
      RAISE EXCEPTION 'This account is not a savings account, so it cannot be withdrawn from'
        USING ERRCODE = '22023';
    END IF;
  END IF;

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

  -- Daily accumulation runs across ALL of the member's accounts, not just this
  -- one. Counting per account let a member with two accounts withdraw twice the
  -- SACCO's daily cap. The member's own withdrawal line is a DEBIT, so the
  -- amount taken is SUM(debit) - SUM(credit); summing credit alone (as file 04
  -- did) always returned 0 and left the daily cap unenforced.
  SELECT COALESCE(SUM(COALESCE(jl.debit, 0) - COALESCE(jl.credit, 0)), 0),
         COUNT(*)
  INTO v_today_total, v_today_count
  FROM kunity.journal_lines jl
  WHERE jl.member_id = p_member_id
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

  -- ---- SACCO float, BEFORE any money moves -------------------------------
  -- The float is the cash that actually leaves the SACCO. It used to be checked
  -- only after the member's balance had already been debited and the ledger
  -- written, so a float of 9,000 against a 500,000 withdrawal produced a
  -- -491,000 wallet and a "successful" withdrawal with no cash behind it. It is
  -- now reserved first, and it can never go negative.
  SELECT w.id, w.balance INTO v_wallet
  FROM kunity.sacco_wallets w
  WHERE w.organization_id = p_organization_id AND w.deleted_at IS NULL
  ORDER BY w.created_at ASC
  LIMIT 1
  FOR UPDATE;
  -- NOTE: this serialises every withdrawal in an org on one row, which is the
  -- right thing for a single shared float but will be the first throughput
  -- ceiling. process_livepay_webhook updates the same row with
  -- `balance = balance + n`, and it is the ONLY other writer. It does not use
  -- FOR UPDATE and keeps its lock inside a single statement, so it cannot
  -- deadlock against this ordering; adding a lock to it would. If deposits ever
  -- come from a second function, revisit this together.

  IF NOT FOUND THEN
    RAISE EXCEPTION 'This SACCO has no float wallet configured; a withdrawal cannot be recorded'
      USING ERRCODE = '22023';
  END IF;

  IF COALESCE(v_wallet.balance, 0) < p_amount THEN
    RAISE EXCEPTION 'SACCO float is insufficient for this withdrawal'
      USING ERRCODE = '22023';
  END IF;

  -- ---- system accounts ---------------------------------------------------
  -- Resolved by EXACT code only. The old call also pattern-matched on
  -- '%WALLET%' and self-provisioned a new asset account, which in a money path
  -- means cash can silently post to a freshly invented account. A missing
  -- system account is now an operator problem, surfaced as an error.
  SELECT a.id INTO v_cash_id
  FROM kunity.accounts a
  WHERE a.organization_id = p_organization_id
    AND a.member_id IS NULL
    AND a.code = 'SYS-WALLET-01'
  ORDER BY a.is_system DESC, a.created_at ASC
  LIMIT 1;

  IF v_cash_id IS NULL THEN
    RAISE EXCEPTION 'Missing organizational cash account SYS-WALLET-01 for organization %',
      p_organization_id USING ERRCODE = '22023';
  END IF;

  -- ---- double entry ------------------------------------------------------
  UPDATE kunity.accounts
  SET cached_balance = v_new_balance, updated_at = NOW()
  WHERE id = p_account_id;

  -- reference is NOT unique live and nothing parses it, but 8 hex characters
  -- collide (birthday bound: ~10% by 80k entries) and ambiguous references are
  -- a support nightmare, so use the full 32 hex characters and the key.
  INSERT INTO kunity.journal_entries (
    organization_id, reference, description, source_module, created_by, created_at, updated_at
  ) VALUES (
    p_organization_id,
    'WD-' || upper(replace(gen_random_uuid()::text, '-', '')) || '-' || left(p_idempotency_key, 24),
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

  UPDATE kunity.sacco_wallets
  SET balance = COALESCE(v_wallet.balance, 0) - p_amount, last_updated = NOW()
  WHERE id = v_wallet.id;

  v_result := jsonb_build_object(
    'success', true, 'action', 'withdraw', 'journal_entry_id', v_entry_id,
    'account_id', p_account_id, 'amount', p_amount, 'new_balance', v_new_balance,
    'currency', v_currency, 'idempotency_key', p_idempotency_key, 'member_id', p_member_id,
    'day_start', v_day_start, 'daily_total_after', v_today_total + p_amount,
    'daily_count_after', v_today_count + 1,
    'float_after', COALESCE(v_wallet.balance, 0) - p_amount,
    'min_balance', COALESCE(v_min_balance, 0),
    -- The ledger records the payout now; the provider leg is NOT done here.
    -- The API must set this to 'recorded' only after it confirms the mobile-money
    -- payout, and reverse the entry (line_type 'reversal') if that fails.
    'payout_status', 'pending',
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
