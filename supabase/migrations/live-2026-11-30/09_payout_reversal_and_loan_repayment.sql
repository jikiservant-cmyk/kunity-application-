-- ============================================================================
-- LIVE APPLY PACK — file 09 of 09
--
-- THREE THINGS, all about money NaJiki and Kunity must agree on.
--
-- ── 1. reverse_failed_payout ────────────────────────────────────────────────
--
-- lib/payments/payout-dispatcher.ts calls this when NaJiki refuses a withdrawal.
-- It did not exist. Without it a refused payout leaves the member debited for
-- cash they never received, and kunity.withdrawal_payouts_status_chk requires
-- reversal_entry_id on a 'failed' row — so there was no way to record the
-- failure either. This is that missing half of the withdrawal state machine.
--
-- It posts a real reversing journal entry (the two lines of the withdrawal,
-- negated) and credits the member's account and the SACCO float back. Idempotent
-- on the payout id: a dispatcher that retries cannot credit twice.
--
-- ── 2. loan_repayment through NaJiki ────────────────────────────────────────
--
-- NaJiki has an active `loan_repayment` payment type for the `sacco` application
-- (verified live in public.payment_types). Kunity's webhook RPC, however, refuses
-- it outright:
--
--     IF NOT v_is_activation AND v_type NOT IN ('deposit', 'buy_sms') THEN
--       RETURN ... 'Unrecognized payment type - held for review'
--
-- so a member who paid their loan through NaJiki was debited by the provider,
-- Kunity's webhook answered 409, NaJiki treated the 4xx as permanent and did not
-- retry, and no journal entry was ever written. The money was collected and
-- never recorded. `process_najiki_webhook` is redefined here to accept
-- loan_repayment and post it against the loan.
--
-- DESIGN DECISIONS, stated because a money path should not be silent:
--
--   * A loan repayment collected by the provider is CASH IN. It is posted like a
--     deposit — debit cash, credit the member's wallet — and then the loan is
--     allocated from that credited balance. It is NOT posted by calling
--     member_repay_loan_atomic, because that RPC debits the member's wallet, and
--     the wallet has not been credited yet. Doing it the other way round would
--     silently require the member to have the money sitting in savings already,
--     which is not what "I paid my loan by mobile money" means.
--
--   * Allocation logic is the same rule as member_repay_loan_atomic: oldest
--     instalment first, interest before principal within each instalment. It is
--     deliberately duplicated rather than shared, because extracting a helper
--     would mean changing the RPC that is already live and already tested.
--
--   * If allocation is impossible (no target loan, loan not repayable, amount
--     exceeds the balance) the CREDIT STILL STANDS and the overpayment is
--     recorded as exactly that. Refusing would mean rejecting a payment the
--     provider has already taken, which is how money disappears.
--
-- ROLLBACK: rollback-09.sql
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 0. The loan a payment_requests row is for.
--
-- There is no column to record it. Without one, the webhook cannot tell WHICH
-- loan a `loan_repayment` collection is against when a member has more than one,
-- and guessing (oldest? newest?) is how a repayment lands on the wrong loan.
-- The intent route writes it when the member names a loan; the webhook falls
-- back to the member's most recent repayable loan only when there is exactly
-- one candidate, and otherwise holds the credit rather than guessing.
-- ----------------------------------------------------------------------------
ALTER TABLE kunity.payment_requests
  ADD COLUMN IF NOT EXISTS loan_id UUID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'payment_requests_loan_fkey'
      AND conrelid = 'kunity.payment_requests'::regclass
  ) THEN
    ALTER TABLE kunity.payment_requests
      ADD CONSTRAINT payment_requests_loan_fkey
      FOREIGN KEY (loan_id) REFERENCES kunity.loans (id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_payment_requests_loan
  ON kunity.payment_requests (loan_id)
  WHERE loan_id IS NOT NULL;

COMMENT ON COLUMN kunity.payment_requests.loan_id IS
  'For payment_type = loan_repayment: which loan the collection is against. Written by /api/payments/intent.';

-- ----------------------------------------------------------------------------
-- 1. Reverse a failed payout.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION kunity.reverse_failed_payout(
  p_payout_id    UUID,
  p_reason       TEXT,
  p_provider     TEXT DEFAULT 'najiki',
  p_provider_ref TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  v_payout     kunity.withdrawal_payouts%ROWTYPE;
  v_original   RECORD;
  v_entry_id   UUID;
  v_cash_id    UUID;
  v_currency   TEXT;
  v_actor      UUID;
  v_result     JSONB;
BEGIN
  IF p_payout_id IS NULL THEN
    RAISE EXCEPTION 'A payout id is required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_payout
  FROM kunity.withdrawal_payouts
  WHERE id = p_payout_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payout not found' USING ERRCODE = '42501';
  END IF;

  -- Idempotent: a dispatcher retry, or a second worker, must not credit twice.
  IF v_payout.status = 'failed' AND v_payout.reversal_entry_id IS NOT NULL THEN
    RETURN jsonb_build_object(
      'success', true, 'reversed', true, 'already_reversed', true,
      'payout_id', v_payout.id, 'reversal_entry_id', v_payout.reversal_entry_id
    );
  END IF;

  IF v_payout.status = 'sent' THEN
    RAISE EXCEPTION 'Payout % has already been SENT; it cannot be reversed. A sent payout means the member was paid.',
      v_payout.id USING ERRCODE = '22023';
  END IF;

  -- IN FLIGHT. 'sending' means a dispatcher claimed this payout and its send
  -- outcome is not known: the money MAY already have left. Reversing now credits
  -- the member's wallet while the mobile-money transfer is still pending, and if
  -- it then lands the member is paid twice with no way to claw it back.
  --
  -- This was reachable: the guard above only covered 'sent'. The dispatcher and
  -- the notification route both avoid it by construction, but reverse_failed_payout
  -- is a SECURITY DEFINER money function and must enforce its own invariant
  -- rather than trusting every caller to be careful.
  --
  -- 'cancelled' is deliberately still allowed below: nothing was ever sent.
  IF v_payout.status = 'sending' THEN
    RAISE EXCEPTION 'Payout % is still in flight (sending); it cannot be reversed until its outcome is known. Reconcile it against the provider first.',
      v_payout.id USING ERRCODE = '22023';
  END IF;

  IF v_payout.status = 'cancelled' THEN
    -- Cancelled means nothing was ever sent, but the ledger debit still has to
    -- come back. Fall through and reverse it.
    NULL;
  END IF;

  -- The withdrawal's own lines: member wallet debited, cash credited.
  SELECT jl.account_id, jl.member_id, jl.debit, jl.credit
  INTO v_original
  FROM kunity.journal_lines jl
  WHERE jl.journal_entry_id = v_payout.journal_entry_id
    AND jl.member_id = v_payout.member_id
  ORDER BY jl.debit DESC NULLS LAST
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payout % references journal entry % which has no member line; cannot reverse',
      v_payout.id, v_payout.journal_entry_id;
  END IF;

  -- Cash account: exact code only, same rule as the withdrawal that created it.
  SELECT a.id INTO v_cash_id
  FROM kunity.accounts a
  WHERE a.organization_id = v_payout.organization_id
    AND a.member_id IS NULL
    AND a.code = 'SYS-WALLET-01'
    AND a.deleted_at IS NULL
    AND a.is_active IS TRUE
  ORDER BY a.is_system DESC, a.created_at ASC
  LIMIT 1;

  IF v_cash_id IS NULL THEN
    RAISE EXCEPTION 'Missing organizational cash account SYS-WALLET-01 for organization %',
      v_payout.organization_id USING ERRCODE = '22023';
  END IF;

  v_currency := COALESCE(v_payout.currency, 'UGX');
  v_actor := kunity._profile_or_null(NULL);

  INSERT INTO kunity.journal_entries (
    organization_id, reference, description, source_module, created_by, created_at, updated_at
  ) VALUES (
    v_payout.organization_id,
    'RV-' || upper(replace(gen_random_uuid()::text, '-', '')),
    'Payout reversal (payout ' || left(v_payout.id::text, 8) || '): ' ||
      COALESCE(left(p_reason, 120), 'provider refused'),
    'payout_reversal', v_actor, NOW(), NOW()
  )
  RETURNING id INTO v_entry_id;

  -- Mirror image of the withdrawal: the member is made whole, the cash the
  -- withdrawal credited is taken back.
  INSERT INTO kunity.journal_lines (
    journal_entry_id, account_id, member_id, line_type, debit, credit, description, created_at, updated_at
  ) VALUES (
    v_entry_id, v_payout.account_id, v_payout.member_id, 'reversal',
    0, v_payout.amount, 'Reversal: failed withdrawal returned to member', NOW(), NOW()
  );

  INSERT INTO kunity.journal_lines (
    journal_entry_id, account_id, member_id, line_type, debit, credit, description, created_at, updated_at
  ) VALUES (
    v_entry_id, v_cash_id, NULL, 'reversal',
    v_payout.amount, 0, 'Reversal: cash not paid out', NOW(), NOW()
  );

  -- Add in the statement, never write an absolute value read earlier.
  UPDATE kunity.accounts
  SET cached_balance = COALESCE(cached_balance, 0) + v_payout.amount, updated_at = NOW()
  WHERE id = v_payout.account_id;

  UPDATE kunity.sacco_wallets
  SET balance = COALESCE(balance, 0) + v_payout.amount, last_updated = NOW()
  WHERE organization_id = v_payout.organization_id AND deleted_at IS NULL;

  UPDATE kunity.withdrawal_payouts
  SET status = 'failed',
      provider = COALESCE(p_provider, provider),
      provider_ref = COALESCE(p_provider_ref, provider_ref),
      failed_at = NOW(),
      failure_reason = left(COALESCE(NULLIF(btrim(p_reason), ''), 'provider refused the payout'), 200),
      reversal_entry_id = v_entry_id,
      updated_at = NOW()
  WHERE id = v_payout.id;

  v_result := jsonb_build_object(
    'success', true, 'reversed', true, 'already_reversed', false,
    'payout_id', v_payout.id, 'reversal_entry_id', v_entry_id,
    'account_id', v_payout.account_id, 'amount', v_payout.amount, 'currency', v_currency
  );

  PERFORM kunity._money_audit(
    v_payout.organization_id, v_actor, 'money.payout_reversed', 'withdrawal_payout', v_payout.id,
    'Failed payout reversed: ' || v_payout.amount::text || ' ' || v_currency ||
      ' returned to member ' || left(v_payout.member_id::text, 8),
    v_result, NULL, NULL
  );

  RETURN v_result;
END;
$fn$;

REVOKE ALL ON FUNCTION kunity.reverse_failed_payout(UUID, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.reverse_failed_payout(UUID, TEXT, TEXT, TEXT) TO service_role;

COMMENT ON FUNCTION kunity.reverse_failed_payout(UUID, TEXT, TEXT, TEXT) IS
  'Reverses the ledger debit of a withdrawal whose payout could not be sent. Idempotent on the payout id. Refuses to reverse a payout already marked sent.';

COMMIT;

-- ----------------------------------------------------------------------------
-- 2. Loan repayment via NaJiki.
--
-- NOT inside the block above: it replaces a large function and PostgreSQL will
-- not resolve a column added in the same transaction on every path. The column
-- is committed by the time this runs.
-- ----------------------------------------------------------------------------
BEGIN;

CREATE OR REPLACE FUNCTION kunity.process_najiki_webhook(
  p_reference          TEXT,
  p_status             TEXT,
  p_amount             NUMERIC DEFAULT NULL,
  p_external_entity_id TEXT DEFAULT NULL,
  p_payment_type       TEXT DEFAULT NULL,
  p_payload            JSONB DEFAULT NULL,
  p_fee                NUMERIC DEFAULT 0
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  v_pr            kunity.payment_requests%ROWTYPE;
  v_is_success    BOOLEAN;
  v_is_failure    BOOLEAN;
  v_fee           NUMERIC;
  v_net           NUMERIC;
  v_type          TEXT;
  v_is_activation BOOLEAN;
  v_currency      TEXT;
  v_payload_cur   TEXT;
  v_cash_id       UUID;
  v_member_acct   UUID;
  v_income_id     UUID;
  v_fee_income_id UUID;
  v_entry_id      UUID;
  v_payload       JSONB;
  v_loan_id       UUID;
  v_loan          kunity.loans%ROWTYPE;
  v_receivable    UUID;
  v_interest_acc  UUID;
  v_inst          RECORD;
  v_remaining     NUMERIC := 0;
  v_to_principal  NUMERIC := 0;
  v_to_interest   NUMERIC := 0;
  v_pay_interest  NUMERIC;
  v_pay_principal NUMERIC;
  v_outstanding   NUMERIC;
  v_all_paid      BOOLEAN;
  v_loan_cands    INTEGER;
  v_excess        NUMERIC := 0;
  v_loan_note     TEXT := NULL;
BEGIN
  v_is_success := lower(btrim(COALESCE(p_status, ''))) IN ('success', 'successful');
  v_is_failure := lower(btrim(COALESCE(p_status, ''))) IN ('failed', 'failure', 'cancelled', 'canceled', 'expired', 'rejected');

  IF p_amount IS NOT NULL AND p_amount <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid amount');
  END IF;
  IF p_fee IS NOT NULL AND (p_fee < 0 OR (p_amount IS NOT NULL AND p_fee > p_amount)) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid fee');
  END IF;

  SELECT * INTO v_pr
  FROM kunity.payment_requests
  WHERE internal_reference = p_reference
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unknown payment reference');
  END IF;

  IF v_pr.provider::text <> 'najiki' OR v_pr.direction <> 'inbound' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payment request is not an inbound Najiki request', 'payment_request_id', v_pr.id);
  END IF;

  IF v_pr.status::text IN ('success', 'failed') OR v_pr.journal_entry_id IS NOT NULL THEN
    RETURN jsonb_build_object(
      'message', 'Already processed',
      'payment_request_id', v_pr.id,
      'status', v_pr.status::text,
      'journal_entry_id', v_pr.journal_entry_id
    );
  END IF;

  v_payload := COALESCE(p_payload, v_pr.payload, '{}'::jsonb);
  IF p_external_entity_id IS NOT NULL AND jsonb_typeof(v_payload) = 'object' THEN
    v_payload := v_payload || jsonb_build_object('_external_entity_id', p_external_entity_id);
  END IF;

  IF NOT v_is_success AND NOT v_is_failure THEN
    UPDATE kunity.payment_requests SET payload = v_payload WHERE id = v_pr.id;
    RETURN jsonb_build_object('message', 'Intermediate status recorded; awaiting final status', 'payment_request_id', v_pr.id);
  END IF;

  IF NOT v_is_success THEN
    UPDATE kunity.payment_requests
    SET status = 'failed', payload = v_payload, completed_at = CURRENT_TIMESTAMP
    WHERE id = v_pr.id;
    RETURN jsonb_build_object('message', 'Payment failed, updated status', 'payment_request_id', v_pr.id);
  END IF;

  IF p_amount IS NULL OR ABS(COALESCE(v_pr.amount, 0) - p_amount) > 0.01 THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Amount mismatch: collected amount differs from the payment intent',
      'stored_amount', v_pr.amount,
      'webhook_amount', p_amount
    );
  END IF;

  v_currency := UPPER(COALESCE(NULLIF(BTRIM(v_pr.currency), ''), 'UGX'));
  v_payload_cur := NULLIF(UPPER(BTRIM(COALESCE(p_payload->>'currency', ''))), '');
  IF v_payload_cur IS NULL AND jsonb_typeof(p_payload->'data') = 'object' THEN
    v_payload_cur := NULLIF(UPPER(BTRIM(COALESCE(p_payload->'data'->>'currency', ''))), '');
  END IF;
  IF v_payload_cur IS NOT NULL AND v_payload_cur <> v_currency THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Currency mismatch: collected currency differs from the payment intent',
      'stored_currency', v_currency,
      'webhook_currency', v_payload_cur
    );
  END IF;

  IF v_currency <> 'UGX' THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Currency mismatch: this ledger only posts UGX payments',
      'stored_currency', v_currency
    );
  END IF;

  v_type := COALESCE(NULLIF(LOWER(BTRIM(v_pr.payment_type)), ''), 'deposit');
  IF NULLIF(BTRIM(COALESCE(p_payment_type, '')), '') IS NOT NULL
     AND LOWER(BTRIM(p_payment_type)) <> v_type
     AND NOT (v_pr.internal_reference LIKE 'PAY-ACT-%' AND LOWER(BTRIM(p_payment_type)) = 'account_activation') THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Payment type mismatch: webhook type differs from the stored intent',
      'stored_type', v_type,
      'webhook_type', p_payment_type
    );
  END IF;

  v_is_activation := (v_type = 'account_activation' OR v_pr.internal_reference LIKE 'PAY-ACT-%');
  IF v_is_activation AND v_currency <> 'UGX' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Activation payments must be in UGX', 'currency', v_currency);
  END IF;

  IF NOT v_is_activation AND v_type NOT IN ('deposit', 'buy_sms', 'loan_repayment') THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Unrecognized payment type - held for review',
      'payment_type', v_type,
      'payment_request_id', v_pr.id
    );
  END IF;

  IF (v_is_activation OR v_type = 'loan_repayment') AND v_pr.member_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payment request has no member_id', 'payment_request_id', v_pr.id);
  END IF;

  v_fee := COALESCE(p_fee, 0);
  v_net := p_amount - v_fee;

  IF v_is_activation AND p_amount < kunity.activation_fee_minimum() THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Activation payment is below the activation fee minimum',
      'amount', p_amount,
      'minimum', kunity.activation_fee_minimum()
    );
  END IF;

  UPDATE kunity.payment_requests
  SET status = 'success',
      payload = v_payload,
      amount = p_amount,
      fee = v_fee,
      completed_at = CURRENT_TIMESTAMP
  WHERE id = v_pr.id;

  IF v_type = 'buy_sms' THEN
    RETURN jsonb_build_object('message', 'SMS top-up recorded', 'payment_request_id', v_pr.id);
  END IF;

  v_cash_id := kunity._org_cash_account(v_pr.organization_id);
  IF v_cash_id IS NULL THEN
    RAISE EXCEPTION 'Missing active system cash/wallet asset account for organization %', v_pr.organization_id;
  END IF;

  IF v_fee > 0 THEN
    v_fee_income_id := kunity._org_income_account(
      v_pr.organization_id, 'FEE-INC', 'Processing Fee Income'
    );
    IF v_fee_income_id IS NULL THEN
      RAISE EXCEPTION 'Missing processing-fee income account for organization % (fee % cannot be posted)',
        v_pr.organization_id, v_fee;
    END IF;
  END IF;

  -- ---- activation --------------------------------------------------------
  IF v_is_activation THEN
    v_income_id := kunity._org_income_account(
      v_pr.organization_id, 'ACT_FEE', 'Activation Fee Income'
    );
    IF v_income_id IS NULL THEN
      RAISE EXCEPTION 'Missing activation fee income account (code ACT_FEE) for organization %', v_pr.organization_id;
    END IF;

    INSERT INTO kunity.journal_entries (organization_id, reference, description, entry_date, source_module)
    VALUES (v_pr.organization_id, v_pr.internal_reference, 'Account activation fee', CURRENT_DATE, 'najiki_webhook')
    RETURNING id INTO v_entry_id;

    INSERT INTO kunity.journal_lines (journal_entry_id, account_id, member_id, line_type, debit, credit, description)
    VALUES (v_entry_id, v_cash_id, NULL, 'other', p_amount, 0, 'Activation payment received');
    INSERT INTO kunity.journal_lines (journal_entry_id, account_id, member_id, line_type, debit, credit, description)
    VALUES (v_entry_id, v_income_id, v_pr.member_id, 'other', 0, v_net, 'Activation fee income');
    IF v_fee > 0 THEN
      INSERT INTO kunity.journal_lines (journal_entry_id, account_id, member_id, line_type, debit, credit, description)
      VALUES (v_entry_id, v_fee_income_id, NULL, 'fee', 0, v_fee, 'Processing fee income');
    END IF;

    UPDATE kunity.payment_requests SET journal_entry_id = v_entry_id WHERE id = v_pr.id;

    IF NOT EXISTS (
      SELECT 1 FROM kunity.members m
      WHERE m.id = v_pr.member_id
        AND m.organization_id = v_pr.organization_id
        AND m.deleted_at IS NULL
        AND m.status IN ('suspended', 'closed', 'rejected')
    ) THEN
      UPDATE kunity.member_savings ms
      SET status = 'active'
      WHERE ms.id IN (
        SELECT DISTINCT ON (ms2.savings_product_id) ms2.id
        FROM kunity.member_savings ms2
        WHERE ms2.organization_id = v_pr.organization_id
          AND ms2.member_id = v_pr.member_id
          AND ms2.deleted_at IS NULL
          AND ms2.status IS DISTINCT FROM 'active'
          AND NOT EXISTS (
            SELECT 1 FROM kunity.member_savings a3
            WHERE a3.organization_id = ms2.organization_id
              AND a3.member_id = ms2.member_id
              AND a3.savings_product_id IS NOT DISTINCT FROM ms2.savings_product_id
              AND a3.status = 'active'
              AND a3.deleted_at IS NULL
          )
        ORDER BY ms2.savings_product_id, ms2.created_at, ms2.id
      );

      UPDATE kunity.accounts a
      SET is_active = true
      WHERE a.organization_id = v_pr.organization_id
        AND a.member_id = v_pr.member_id
        AND a.account_category = 'liability'
        AND a.deleted_at IS NULL
        AND a.is_active IS DISTINCT FROM true
        AND a.id IN (
          SELECT ms.account_id FROM kunity.member_savings ms
          WHERE ms.organization_id = v_pr.organization_id
            AND ms.member_id = v_pr.member_id
            AND ms.deleted_at IS NULL
            AND ms.status = 'active'
            AND ms.account_id IS NOT NULL
        );
    END IF;

    RETURN jsonb_build_object(
      'message', 'Account activation successful',
      'payment_request_id', v_pr.id,
      'member_id', v_pr.member_id,
      'journal_entry_id', v_entry_id,
      'gross_amount', p_amount,
      'fee', v_fee,
      'net_amount', v_net
    );
  END IF;

  -- ---- deposit -----------------------------------------------------------
  IF v_type = 'deposit' THEN
    SELECT a.id INTO v_member_acct
    FROM kunity.member_savings ms
    JOIN kunity.accounts a ON a.id = ms.account_id
    WHERE ms.organization_id = v_pr.organization_id
      AND ms.member_id = v_pr.member_id
      AND ms.deleted_at IS NULL
      AND a.organization_id = v_pr.organization_id
      AND a.member_id = v_pr.member_id
      AND a.account_category IN ('liability', 'asset', 'equity')
      AND a.deleted_at IS NULL
    ORDER BY a.is_active DESC, ms.created_at
    LIMIT 1;

    IF v_member_acct IS NULL THEN
      SELECT id INTO v_member_acct
      FROM kunity.accounts
      WHERE organization_id = v_pr.organization_id
        AND member_id = v_pr.member_id
        AND deleted_at IS NULL
        AND account_category = 'liability'
      ORDER BY is_active DESC, created_at
      LIMIT 1;
    END IF;
    IF v_member_acct IS NULL THEN
      RAISE EXCEPTION 'Missing active member liability account for member %', v_pr.member_id;
    END IF;

    INSERT INTO kunity.journal_entries (organization_id, reference, description, entry_date, source_module)
    VALUES (v_pr.organization_id, v_pr.internal_reference, 'Najiki webhook deposit', CURRENT_DATE, 'najiki_webhook')
    RETURNING id INTO v_entry_id;

    INSERT INTO kunity.journal_lines (journal_entry_id, account_id, member_id, line_type, debit, credit, description)
    VALUES (v_entry_id, v_cash_id, NULL, 'deposit', p_amount, 0, 'Gross deposit received');
    INSERT INTO kunity.journal_lines (journal_entry_id, account_id, member_id, line_type, debit, credit, description)
    VALUES (v_entry_id, v_member_acct, v_pr.member_id, 'deposit', 0, v_net, 'Member net deposit');
    IF v_fee > 0 THEN
      INSERT INTO kunity.journal_lines (journal_entry_id, account_id, member_id, line_type, debit, credit, description)
      VALUES (v_entry_id, v_fee_income_id, NULL, 'fee', 0, v_fee, 'Processing fee income');
    END IF;

    UPDATE kunity.payment_requests SET journal_entry_id = v_entry_id WHERE id = v_pr.id;
    UPDATE kunity.accounts
    SET cached_balance = COALESCE(cached_balance, 0) + v_net
    WHERE id = v_member_acct;

    RETURN jsonb_build_object(
      'message', 'Success recorded. Journal entries created.',
      'payment_request_id', v_pr.id,
      'journal_entry_id', v_entry_id,
      'member_account_id', v_member_acct,
      'gross_amount', p_amount,
      'fee', v_fee,
      'net_amount', v_net
    );
  END IF;

  -- ---- loan repayment ----------------------------------------------------
  IF v_type = 'loan_repayment' THEN
    v_loan_id := v_pr.loan_id;

    IF v_loan_id IS NULL THEN
      SELECT count(*) INTO v_loan_cands
      FROM kunity.loans l
      WHERE l.organization_id = v_pr.organization_id
        AND l.member_id = v_pr.member_id
        AND l.deleted_at IS NULL
        AND l.status IN ('disbursed', 'active');

      IF v_loan_cands = 1 THEN
        SELECT l.id INTO v_loan_id
        FROM kunity.loans l
        WHERE l.organization_id = v_pr.organization_id
          AND l.member_id = v_pr.member_id
          AND l.deleted_at IS NULL
          AND l.status IN ('disbursed', 'active');
      ELSIF v_loan_cands = 0 THEN
        v_loan_note := 'No repayable loan found; the repayment was credited to savings instead.';
      ELSE
        v_loan_note := v_loan_cands::text || ' repayable loans found and none identified; the repayment was credited to savings instead. Allocate it manually.';
      END IF;
    END IF;

    IF v_loan_id IS NOT NULL THEN
      SELECT * INTO v_loan
      FROM kunity.loans
      WHERE id = v_loan_id
        AND organization_id = v_pr.organization_id
        AND member_id = v_pr.member_id
        AND deleted_at IS NULL
      FOR UPDATE;

      IF NOT FOUND THEN
        v_loan_note := 'Requested loan not found for this member; the repayment was credited to savings instead.';
        v_loan_id := NULL;
      ELSIF v_loan.status NOT IN ('disbursed', 'active') THEN
        v_loan_note := 'Loan is not in a repayable state (' || v_loan.status::text || '); the repayment was credited to savings instead.';
        v_loan_id := NULL;
      END IF;
    END IF;

    IF v_loan_id IS NOT NULL THEN
      SELECT COALESCE(SUM(GREATEST(pi.principal_due - COALESCE(pi.paid_principal, 0), 0)
                        + GREATEST(pi.interest_due  - COALESCE(pi.paid_interest,  0), 0)), 0)
      INTO v_outstanding
      FROM kunity.loan_installments pi
      WHERE pi.loan_id = v_loan_id;

      IF v_outstanding <= 0 THEN
        v_loan_note := 'Loan has nothing outstanding; the repayment was credited to savings instead.';
        v_loan_id := NULL;
      ELSIF v_net > v_outstanding + 0.000001 THEN
        -- Overpaid. Allocate what is owed and SAY SO: silently capping at the
        -- outstanding balance would leave the excess sitting in cash with no
        -- record of why, which is a support ticket nobody can reconstruct.
        v_loan_note := 'Repayment of ' || round(v_net, 2)::text ||
          ' exceeds the outstanding balance of ' || round(v_outstanding, 2)::text ||
          '; ' || round(v_outstanding, 2)::text || ' was applied to the loan and the rest must be refunded or allocated.';
      END IF;
    END IF;

    -- No loan to allocate against: the member still paid, so keep the money.
    IF v_loan_id IS NULL THEN
      SELECT a.id INTO v_member_acct
      FROM kunity.member_savings ms
      JOIN kunity.accounts a ON a.id = ms.account_id
      WHERE ms.organization_id = v_pr.organization_id
        AND ms.member_id = v_pr.member_id
        AND ms.deleted_at IS NULL
        AND a.organization_id = v_pr.organization_id
        AND a.member_id = v_pr.member_id
        AND a.account_category IN ('liability', 'asset', 'equity')
        AND a.deleted_at IS NULL
      ORDER BY a.is_active DESC, ms.created_at
      LIMIT 1;

      IF v_member_acct IS NULL THEN
        SELECT id INTO v_member_acct FROM kunity.accounts
        WHERE organization_id = v_pr.organization_id AND member_id = v_pr.member_id
          AND deleted_at IS NULL AND account_category = 'liability'
        ORDER BY is_active DESC, created_at LIMIT 1;
      END IF;
      IF v_member_acct IS NULL THEN
        RAISE EXCEPTION 'Missing active member liability account for member %', v_pr.member_id;
      END IF;

      INSERT INTO kunity.journal_entries (organization_id, reference, description, entry_date, source_module)
      VALUES (v_pr.organization_id, v_pr.internal_reference, 'Najiki loan repayment (held in savings)', CURRENT_DATE, 'najiki_webhook')
      RETURNING id INTO v_entry_id;

      INSERT INTO kunity.journal_lines (journal_entry_id, account_id, member_id, line_type, debit, credit, description)
      VALUES (v_entry_id, v_cash_id, NULL, 'deposit', p_amount, 0, 'Loan repayment received');
      INSERT INTO kunity.journal_lines (journal_entry_id, account_id, member_id, line_type, debit, credit, description)
      VALUES (v_entry_id, v_member_acct, v_pr.member_id, 'deposit', 0, v_net, 'Loan repayment credited to savings');
      IF v_fee > 0 THEN
        INSERT INTO kunity.journal_lines (journal_entry_id, account_id, member_id, line_type, debit, credit, description)
        VALUES (v_entry_id, v_fee_income_id, NULL, 'fee', 0, v_fee, 'Processing fee income');
      END IF;

      UPDATE kunity.payment_requests SET journal_entry_id = v_entry_id WHERE id = v_pr.id;
      UPDATE kunity.accounts SET cached_balance = COALESCE(cached_balance, 0) + v_net WHERE id = v_member_acct;

      RETURN jsonb_build_object(
        'message', 'Success recorded. Journal entries created.',
        'payment_type', v_type,
        'payment_request_id', v_pr.id,
        'journal_entry_id', v_entry_id,
        'member_account_id', v_member_acct,
        'loan_id', NULL,
        'loan_note', v_loan_note,
        'gross_amount', p_amount, 'fee', v_fee, 'net_amount', v_net
      );
    END IF;

    -- ---- allocate -------------------------------------------------------
    v_remaining := LEAST(v_net, v_outstanding);

    FOR v_inst IN
      SELECT * FROM kunity.loan_installments
      WHERE loan_id = v_loan_id AND status <> 'paid'
      ORDER BY due_date ASC, created_at ASC
      FOR UPDATE
    LOOP
      EXIT WHEN v_remaining <= 0;

      v_pay_interest := LEAST(v_remaining, GREATEST(v_inst.interest_due - COALESCE(v_inst.paid_interest, 0), 0));
      v_remaining := v_remaining - v_pay_interest;

      v_pay_principal := LEAST(v_remaining, GREATEST(v_inst.principal_due - COALESCE(v_inst.paid_principal, 0), 0));
      v_remaining := v_remaining - v_pay_principal;

      v_to_interest  := v_to_interest  + v_pay_interest;
      v_to_principal := v_to_principal + v_pay_principal;

      UPDATE kunity.loan_installments
      SET paid_interest  = COALESCE(paid_interest, 0) + v_pay_interest,
          paid_principal = COALESCE(paid_principal, 0) + v_pay_principal,
          status = CASE
                     WHEN COALESCE(paid_principal, 0) + v_pay_principal >= principal_due
                      AND COALESCE(paid_interest, 0) + v_pay_interest >= interest_due
                     THEN 'paid' ELSE 'partially_paid'
                   END,
          paid_at = CASE
                      WHEN COALESCE(paid_principal, 0) + v_pay_principal >= principal_due
                       AND COALESCE(paid_interest, 0) + v_pay_interest >= interest_due
                      THEN NOW() ELSE paid_at
                    END
      WHERE id = v_inst.id;
    END LOOP;

    v_receivable := kunity._org_system_account(
      v_pr.organization_id, 'SYS-LOANS', 'Loan Receivable', 'asset',
      p_deprecated_pattern => NULL, p_allow_provision => true, p_allow_fuzzy => false
    );
    IF v_receivable IS NULL THEN
      RAISE EXCEPTION 'Missing loan receivable account SYS-LOANS for organization %', v_pr.organization_id;
    END IF;

    -- Anything not applied to the loan still arrived as CASH, so it must land
    -- somewhere real. Leaving it uncredited makes the entry unbalanced (money in
    -- with no counterpart) — the exact class of defect that silently corrupts a
    -- balance sheet. Cash debited is p_amount, so the credits must sum to it.
    v_excess := p_amount - v_to_principal - v_to_interest - v_fee;
    IF v_excess < 0 THEN
      RAISE EXCEPTION 'Loan allocation (%) exceeded the collected amount (%)',
        v_to_principal + v_to_interest + v_fee, p_amount USING ERRCODE = '22023';
    END IF;

    INSERT INTO kunity.journal_entries (organization_id, reference, description, entry_date, source_module)
    VALUES (
      v_pr.organization_id, v_pr.internal_reference,
      'Najiki loan repayment (loan ' || left(v_loan_id::text, 8) || ')',
      CURRENT_DATE, 'najiki_webhook'
    )
    RETURNING id INTO v_entry_id;

    INSERT INTO kunity.journal_lines (journal_entry_id, account_id, member_id, line_type, debit, credit, loan_id, description)
    VALUES (v_entry_id, v_cash_id, NULL, 'repayment_principal', p_amount, 0, v_loan_id, 'Loan repayment received');

    IF v_to_principal > 0 THEN
      INSERT INTO kunity.journal_lines (
        journal_entry_id, account_id, member_id, line_type, debit, credit, loan_id, description
      ) VALUES (
        v_entry_id, v_receivable, NULL, 'repayment_principal',
        0, v_to_principal, v_loan_id, 'Loan receivable settled'
      );
    END IF;

    IF v_to_interest > 0 THEN
      v_interest_acc := kunity._org_system_account(
        v_pr.organization_id, 'SYS-INTEREST', 'Interest Income', 'income',
        p_deprecated_pattern => NULL, p_allow_provision => false, p_allow_fuzzy => false
      );
      IF v_interest_acc IS NULL THEN
        RAISE EXCEPTION
          'Missing interest income account SYS-INTEREST for organization %; create it before taking repayments with an interest component',
          v_pr.organization_id USING ERRCODE = '22023';
      END IF;

      INSERT INTO kunity.journal_lines (
        journal_entry_id, account_id, member_id, line_type, debit, credit, loan_id, description
      ) VALUES (
        v_entry_id, v_interest_acc, NULL, 'repayment_interest',
        0, v_to_interest, v_loan_id, 'Loan interest earned'
      );
    END IF;

    IF v_fee > 0 THEN
      INSERT INTO kunity.journal_lines (
        journal_entry_id, account_id, member_id, line_type, debit, credit, loan_id, description
      ) VALUES (
        v_entry_id, v_fee_income_id, NULL, 'fee', 0, v_fee, v_loan_id, 'Processing fee income'
      );
    END IF;

    IF v_excess > 0 THEN
      -- The overpaid part is the member's money. Credit it to their savings and
      -- say so in loan_note; it is neither dropped nor held in cash.
      SELECT a.id INTO v_member_acct
      FROM kunity.member_savings ms
      JOIN kunity.accounts a ON a.id = ms.account_id
      WHERE ms.organization_id = v_pr.organization_id AND ms.member_id = v_pr.member_id
        AND ms.deleted_at IS NULL AND a.organization_id = v_pr.organization_id
        AND a.member_id = v_pr.member_id
        AND a.account_category IN ('liability', 'asset', 'equity') AND a.deleted_at IS NULL
      ORDER BY a.is_active DESC, ms.created_at LIMIT 1;

      IF v_member_acct IS NULL THEN
        SELECT id INTO v_member_acct FROM kunity.accounts
        WHERE organization_id = v_pr.organization_id AND member_id = v_pr.member_id
          AND deleted_at IS NULL AND account_category = 'liability'
        ORDER BY is_active DESC, created_at LIMIT 1;
      END IF;
      IF v_member_acct IS NULL THEN
        RAISE EXCEPTION 'Missing active member liability account to hold the overpayment for member %', v_pr.member_id;
      END IF;

      INSERT INTO kunity.journal_lines (
        journal_entry_id, account_id, member_id, line_type, debit, credit, loan_id, description
      ) VALUES (
        v_entry_id, v_member_acct, v_pr.member_id, 'deposit', 0, v_excess, v_loan_id,
        'Loan repayment excess credited to savings (needs refund or allocation)'
      );

      UPDATE kunity.accounts SET cached_balance = COALESCE(cached_balance, 0) + v_excess
      WHERE id = v_member_acct;
    END IF;

    UPDATE kunity.payment_requests SET journal_entry_id = v_entry_id, loan_id = v_loan_id WHERE id = v_pr.id;

    INSERT INTO kunity.loan_repayments (
      organization_id, loan_id, journal_entry_id, member_id,
      principal_paid, interest_paid, penalty_paid,
      repayment_date, created_by, created_at
    ) VALUES (
      v_pr.organization_id, v_loan_id, v_entry_id, v_pr.member_id,
      v_to_principal, v_to_interest, 0,
      CURRENT_DATE, NULL, NOW()
    );

    SELECT NOT EXISTS (
      SELECT 1 FROM kunity.loan_installments WHERE loan_id = v_loan_id AND status <> 'paid'
    ) INTO v_all_paid;

    IF v_all_paid THEN
      UPDATE kunity.loans
      SET status = 'completed', actual_end_date = CURRENT_DATE, updated_at = NOW()
      WHERE id = v_loan_id;
    ELSE
      UPDATE kunity.loans
      SET status = 'active', updated_at = NOW()
      WHERE id = v_loan_id AND status = 'disbursed';
    END IF;

    RETURN jsonb_build_object(
      'message', 'Success recorded. Journal entries created.',
      'payment_type', v_type,
      'payment_request_id', v_pr.id,
      'journal_entry_id', v_entry_id,
      'loan_id', v_loan_id,
      'principal_paid', v_to_principal,
      'interest_paid', v_to_interest,
      'loan_completed', COALESCE(v_all_paid, false),
      'loan_note', v_loan_note,
      'gross_amount', p_amount, 'fee', v_fee, 'net_amount', v_net
    );
  END IF;

  RETURN jsonb_build_object('success', false, 'error', 'Unsupported payment type', 'payment_request_id', v_pr.id);
END;
$fn$;

REVOKE ALL ON FUNCTION kunity.process_najiki_webhook(TEXT, TEXT, NUMERIC, TEXT, TEXT, JSONB, NUMERIC)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.process_najiki_webhook(TEXT, TEXT, NUMERIC, TEXT, TEXT, JSONB, NUMERIC)
  TO service_role;

COMMENT ON FUNCTION kunity.process_najiki_webhook(TEXT, TEXT, NUMERIC, TEXT, TEXT, JSONB, NUMERIC) IS
  'Records a NaJiki payment notification. Handles deposit, account_activation, buy_sms and loan_repayment. A loan repayment is credited to the member wallet and then allocated against the loan, oldest instalment first.';

COMMIT;

-- ----------------------------------------------------------------------------
-- 3. Record the tenant mapping explicitly.
--
-- NaJiki's `sacco` application requires a tenantCode on every deposit and every
-- payout, and it is NOT the same string as Kunity's organization code:
--
--   kunity.organizations.code   k-unity-sac   lun-sac
--   public.tenants.code         kun-sac       lun-sac      <-- what NaJiki wants
--
-- public.tenants already holds the correct value, and lib/payments/tenant-code.ts
-- reads it. Writing it into kunity.org_settings as well makes the mapping
-- visible and editable by an operator without a deploy, and means a future
-- rename on either side is a settings change rather than a code change.
--
-- ON CONFLICT DO NOTHING: an operator who has already set a value keeps it.
-- ----------------------------------------------------------------------------
BEGIN;

INSERT INTO kunity.org_settings (organization_id, key, value, updated_at)
SELECT o.id, 'najiki.tenant_code', t.code, NOW()
FROM kunity.organizations o
JOIN public.tenants t ON t.id = o.id::text
WHERE o.deleted_at IS NULL
  AND t.code IS NOT NULL
  AND btrim(t.code) <> ''
ON CONFLICT (organization_id, key) DO NOTHING;

COMMIT;
