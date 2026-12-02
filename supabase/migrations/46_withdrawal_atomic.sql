-- ============================================================================
-- 46_withdrawal_atomic.sql
--
-- Round 10, Task 1. Replaces kunity.member_withdraw_atomic (21:143).
-- Depends on 43 (columns + idempotency table), 44 (enum labels), 45 (helpers).
--
-- WHAT CHANGED AND WHY
--
--   OLD behaviour (21:143), carried forward:
--     * locked member, required status='active'                        (kept)
--     * locked account by id+member+org, required is_active            (kept)
--     * refused cached_balance < amount                                (kept)
--     * Dr member wallet / Cr org cash, balanced                       (kept)
--     * decremented sacco_wallets float                                (kept)
--
--   NEW, because the old one was unsafe or could not run:
--
--     a. Idempotency key. A double-submit withdrew twice. Now the caller
--        supplies p_idempotency_key and a repeat returns the first result
--        without moving money. This is the single most important change here:
--        a financial endpoint that can double-charge on a network timeout is
--        not usable with real money.
--
--     b. Server-side limits, read from kunity.org_settings. Previously there
--        was NO limit of any kind — a member could empty their wallet in one
--        request, any hour of the day. Limits are:
--           key                        default     meaning
--           withdraw.max_per_txn       500000      UGX per single withdrawal
--           withdraw.max_per_day       2000000     UGX per member per day
--           withdraw.max_per_day_count 5           withdrawals per member/day
--        The daily total is computed from journal_lines inside this
--        transaction, under the account row lock, so two concurrent requests
--        cannot both see "under the limit".
--
--        OPEN QUESTION Q4 in ROUND10_AUDIT.md: these numbers are a
--        CONSERVATIVE PLACEHOLDER, not a business decision. They are settings,
--        not code, precisely so an operator can change them without a deploy.
--
--     c. Audit row in the same transaction (kunity.audit_events), including
--        actor, amount, account, resulting balance, ip and user agent. Before
--        this, a withdrawal left no trace outside the ledger.
--
--     d. Explicit non-negative guard on the resulting balance. The old code
--        relied on the pre-check alone; the CHECK below makes an overdraft
--        impossible even if the pre-check is ever edited wrongly.
--
--     e. Amount sanity: NULL, <= 0, NaN, Infinity rejected (the old code
--        only checked the caller's TypeScript, which is not a security
--        boundary), and a numeric precision cap so a rejected amount cannot
--        be silently rounded.
--
--   NOT changed: money still leaves through the SACCO float (sacco_wallets),
--   the journal still Dr member / Cr org cash, and no external mobile-money
--   payout is initiated here. This function records an approved withdrawal; the
--   actual transfer to the member's handset is a separate operational step.
--   See Q5 in the audit. Do not tell a member "money sent" on the strength of
--   this function alone.
--
-- SAFETY
--
--   * CREATE OR REPLACE — does not drop the function, so grants are preserved;
--     grants are re-asserted below anyway.
--   * SERVICE ROLE ONLY. The client role cannot call this directly; the member
--     route resolves the member id from the session and calls with service role.
--     That is intentional: a member must never be able to name another member.
--   * Lock order: idempotency key -> members -> accounts. Same as 47.
--
-- ROLLBACK: supabase/rollbacks/46_withdrawal_atomic.down.sql
-- Idempotent. Transactional. Reviewed, NOT applied.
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
SET search_path = pg_catalog, public, kunity, pg_temp
AS $$
DECLARE
  v_replay              JSONB;
  v_member              RECORD;
  v_account             RECORD;
  v_entry_id            UUID;
  v_cash_account_id     UUID;
  v_max_per_txn         NUMERIC;
  v_max_per_day         NUMERIC;
  v_max_count           INTEGER;
  v_today_total         NUMERIC;
  v_today_count         INTEGER;
  v_new_balance         NUMERIC;
  v_actor               UUID;
  v_result              JSONB;
  v_currency            TEXT;
BEGIN
  -- Verify the caller before doing anything else. See 48_money_rpc_caller_guard.sql:
  -- a mistaken EXECUTE grant must not let one member act on another's money.
  PERFORM kunity._assert_caller_may_act_for(p_member_id);
  -- ---------------------------------------------------------------- amount --
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Withdrawal amount must be greater than zero'
      USING ERRCODE = '22023';
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'An idempotency key is required for a withdrawal'
      USING ERRCODE = '22023';
  END IF;

  -- NUMERIC has no NaN/Infinity in PostgreSQL, but a caller can pass a value
  -- that overflows downstream casts. Cap the precision and the magnitude.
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

  -- ---------------------------------------------------------- idempotency --
  v_replay := kunity._money_claim_idempotency(
    p_organization_id, p_member_id, 'withdraw', p_idempotency_key
  );
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;

  -- ------------------------------------------------------------- membership --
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

  -- Audit actor defaults to the member's own profile: a member withdrawing
  -- their own money is the actor. An admin acting for them passes p_actor_id.
  v_actor := COALESCE(p_actor_id, v_member.profile_id);

  -- ---------------------------------------------------------------- account --
  SELECT a.id, a.cached_balance, a.is_active, a.currency, a.account_category
  INTO v_account
  FROM kunity.accounts a
  WHERE a.id = p_account_id
    AND a.member_id = p_member_id
    AND a.organization_id = p_organization_id
    AND a.deleted_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    -- Deliberately the same message whether the account does not exist or
    -- belongs to someone else: a distinguishable message would let a member
    -- probe for other members' account ids.
    RAISE EXCEPTION 'Account not found' USING ERRCODE = '42501';
  END IF;

  IF v_account.is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'Account is not active' USING ERRCODE = '42501';
  END IF;

  v_currency := COALESCE(v_account.currency, 'UGX');

  -- ------------------------------------------------------------- limits --
  SELECT COALESCE(NULLIF(value, '')::NUMERIC, 500000)
  INTO v_max_per_txn
  FROM kunity.org_settings
  WHERE organization_id = p_organization_id AND key = 'withdraw.max_per_txn';

  IF v_max_per_txn IS NULL THEN
    v_max_per_txn := 500000;
  END IF;

  SELECT COALESCE(NULLIF(value, '')::NUMERIC, 2000000)
  INTO v_max_per_day
  FROM kunity.org_settings
  WHERE organization_id = p_organization_id AND key = 'withdraw.max_per_day';

  IF v_max_per_day IS NULL THEN
    v_max_per_day := 2000000;
  END IF;

  SELECT COALESCE(NULLIF(value, '')::INTEGER, 5)
  INTO v_max_count
  FROM kunity.org_settings
  WHERE organization_id = p_organization_id AND key = 'withdraw.max_per_day_count';

  IF v_max_count IS NULL THEN
    v_max_count := 5;
  END IF;

  IF p_amount > v_max_per_txn THEN
    RAISE EXCEPTION 'Withdrawal exceeds the per-transaction limit of %', v_max_per_txn
      USING ERRCODE = '22023';
  END IF;

  -- Today's withdrawals for THIS account, from the ledger rather than from a
  -- counter, so the limit is derived from what actually happened.
  SELECT COALESCE(SUM(jl.credit), 0), COUNT(*)
  INTO v_today_total, v_today_count
  FROM kunity.journal_lines jl
  WHERE jl.account_id = p_account_id
    AND jl.line_type = 'withdrawal'
    AND jl.created_at >= date_trunc('day', clock_timestamp());

  IF v_today_total + p_amount > v_max_per_day THEN
    RAISE EXCEPTION 'Withdrawal would exceed the daily limit of %', v_max_per_day
      USING ERRCODE = '22023';
  END IF;

  IF v_today_count + 1 > v_max_count THEN
    RAISE EXCEPTION 'Withdrawal count would exceed the daily limit of %', v_max_count
      USING ERRCODE = '22023';
  END IF;

  -- --------------------------------------------------------------- balance --
  IF COALESCE(v_account.cached_balance, 0) < p_amount THEN
    RAISE EXCEPTION 'Insufficient funds' USING ERRCODE = '22023';
  END IF;

  -- ---------------------------------------------------------------- ledger --
  v_cash_account_id := kunity._org_system_account(
    p_organization_id, 'SYS-WALLET-01', 'Organizational Mobile Money Wallet',
    'asset', '%WALLET%'
  );

  IF v_cash_account_id IS NULL THEN
    RAISE EXCEPTION 'Missing organizational cash account for organization %', p_organization_id;
  END IF;

  v_new_balance := COALESCE(v_account.cached_balance, 0) - p_amount;

  -- Belt and braces: the pre-check above already guarantees this, but an
  -- overdraft must be impossible even if that check is edited later.
  IF v_new_balance < 0 THEN
    RAISE EXCEPTION 'Withdrawal would overdraw the account' USING ERRCODE = '22023';
  END IF;

  UPDATE kunity.accounts
  SET cached_balance = v_new_balance,
      updated_at     = NOW()
  WHERE id = p_account_id;

  INSERT INTO kunity.journal_entries (
    organization_id, reference, description, source_module, created_by, created_at, updated_at
  ) VALUES (
    p_organization_id,
    'WD-' || left(gen_random_uuid()::text, 8),
    'Member withdrawal (account ' || left(p_account_id::text, 8) || ')',
    'member_withdrawal',
    v_actor,
    NOW(), NOW()
  )
  RETURNING id INTO v_entry_id;

  -- Member wallet: money leaves the member, so the wallet is debited.
  INSERT INTO kunity.journal_lines (
    journal_entry_id, account_id, member_id, line_type, debit, credit, description, created_at, updated_at
  ) VALUES (
    v_entry_id, p_account_id, p_member_id, 'withdrawal', p_amount, 0,
    'Member withdrawal', NOW(), NOW()
  );

  -- Organizational cash: cash leaves the SACCO, so the asset account is
  -- credited.
  INSERT INTO kunity.journal_lines (
    journal_entry_id, account_id, member_id, line_type, debit, credit, description, created_at, updated_at
  ) VALUES (
    v_entry_id, v_cash_account_id, NULL, 'withdrawal', 0, p_amount,
    'Cash paid out for member withdrawal', NOW(), NOW()
  );

  -- ------------------------------------------------------------- SACCO float --
  -- The float tracks cash actually held by the payment provider. It may go
  -- negative if the provider has not settled yet; that is a real condition the
  -- operator must see, not something to hide by refusing the withdrawal.
  UPDATE kunity.sacco_wallets
  SET balance = COALESCE(balance, 0) - p_amount,
      last_updated = NOW()
  WHERE organization_id = p_organization_id
    AND deleted_at IS NULL;

  IF NOT FOUND THEN
    INSERT INTO kunity.sacco_wallets (organization_id, balance, last_updated, app_type)
    VALUES (p_organization_id, -p_amount, NOW(), 'sacco');
  END IF;

  -- ----------------------------------------------------------------- audit --
  v_result := jsonb_build_object(
    'success',        true,
    'action',         'withdraw',
    'journal_entry_id', v_entry_id,
    'account_id',     p_account_id,
    'amount',         p_amount,
    'new_balance',    v_new_balance,
    'currency',       v_currency,
    'idempotency_key', p_idempotency_key,
    -- Attribution does not depend on the member having a linked profile: the
    -- member id is always recorded, so a movement is always traceable to a
    -- person even when actor_id (which FKs to profiles) has to be NULL.
    'member_id',      p_member_id
  );

  PERFORM kunity._money_audit(
    p_organization_id,
    v_actor,
    'money.withdrawal',
    'account',
    p_account_id,
    'Member withdrawal of ' || p_amount::text || ' ' || v_currency,
    v_result,
    p_ip_address,
    p_user_agent
  );

  PERFORM kunity._money_complete_idempotency(
    p_organization_id, 'withdraw', p_idempotency_key, v_result
  );

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION kunity.member_withdraw_atomic(UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.member_withdraw_atomic(UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT)
  TO service_role;

-- FINDING (this round, by the attack suite): the 4-argument function from
-- migration 21 was still present after CREATE OR REPLACE created the 8-argument
-- version above. PostgreSQL keeps both as overloads, so a caller using the old
-- 4-argument call signature — which is exactly what the previous version of
-- app/api/member/transactions/route.ts did — would have silently kept using the
-- OLD body: no idempotency, no limits, no audit. The whole point of this round
-- would have been bypassable by not changing the client.
--
-- It is dropped here. The test suite asserts that exactly ONE
-- member_withdraw_atomic exists.
DROP FUNCTION IF EXISTS kunity.member_withdraw_atomic(UUID, UUID, UUID, NUMERIC);

COMMENT ON FUNCTION kunity.member_withdraw_atomic(UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT) IS
  'Round 10: atomic, idempotent, limited, audited member withdrawal. Debits the member wallet, credits the organizational cash account, decrements the SACCO float. Does not initiate an external payout.';

COMMIT;
