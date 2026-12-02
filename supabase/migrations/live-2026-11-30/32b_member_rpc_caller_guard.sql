-- 32b — member-facing money RPCs now verify the caller.
--
-- Each function below is the LIVE body from pg_get_functiondef with exactly
-- one line added, immediately after the opening BEGIN:
--
--     PERFORM kunity._assert_caller_may_act_for(p_member_id);
--
-- No other statement, argument, default, return shape or error message is
-- altered, so a service-role caller sees byte-identical behaviour.
--
-- The live digests before this migration (for the record, and to prove the
-- bodies were taken from the database rather than retyped from memory):
--   member_withdraw_atomic             (uuid,uuid,uuid,numeric,text,uuid,inet,text,text)
--   member_repay_loan_atomic           (uuid,uuid,uuid,uuid,numeric,text,uuid,inet,text)
--   member_apply_loan_for_product      (uuid,uuid,uuid,numeric,text)  md5 64392303004fceb81d6939ac59f2b0a9
--
-- Rollback: docs/rollback/2026-12-02-money-rpc-caller-guard.sql (restores the
-- exact bodies without the guard).

CREATE OR REPLACE FUNCTION kunity.member_withdraw_atomic(
  p_member_id uuid,
  p_organization_id uuid,
  p_account_id uuid,
  p_amount numeric,
  p_idempotency_key text DEFAULT NULL::text,
  p_actor_id uuid DEFAULT NULL::uuid,
  p_ip_address inet DEFAULT NULL::inet,
  p_user_agent text DEFAULT NULL::text,
  p_destination_phone text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'kunity', 'pg_temp'
AS $function$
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
  v_no_withdraw   INTEGER;
  v_min_balance NUMERIC;
  v_phone       TEXT;
  v_payout_id   UUID;
  v_result      JSONB;
BEGIN
  PERFORM kunity._assert_caller_may_act_for(p_member_id);

  PERFORM set_config('lock_timeout', '5s', true);

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'An idempotency key is required for a withdrawal' USING ERRCODE = '22023';
  END IF;

  IF p_amount IS NULL OR p_amount = 'NaN'::numeric THEN
    RAISE EXCEPTION 'Withdrawal amount must be a finite number greater than zero' USING ERRCODE = '22023';
  END IF;

  IF p_amount IN ('Infinity'::numeric, '-Infinity'::numeric) THEN
    RAISE EXCEPTION 'Withdrawal amount must be a finite number greater than zero' USING ERRCODE = '22023';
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

  SELECT m.id, m.status, m.profile_id, m.phone
  INTO v_member
  FROM kunity.members m
  WHERE m.id = p_member_id
    AND m.organization_id = p_organization_id
    AND m.deleted_at IS NULL
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Member not found in this organization' USING ERRCODE = '42501';
  END IF;

  IF v_member.status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'Membership is not active (status: %)', v_member.status USING ERRCODE = '42501';
  END IF;

  v_replay := kunity._money_claim_idempotency(
    p_organization_id, p_member_id, 'withdraw', p_idempotency_key,
    jsonb_build_object('amount', p_amount, 'account_id', p_account_id)
  );
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;

  IF NOT kunity._setting_bool(p_organization_id, 'withdraw.enabled', false) THEN
    RAISE EXCEPTION 'Withdrawals are not enabled for this SACCO' USING ERRCODE = '22023';
  END IF;

  v_actor := kunity._profile_or_null(COALESCE(p_actor_id, v_member.profile_id));

  SELECT a.id, a.cached_balance, a.is_active, a.currency
  INTO v_account
  FROM kunity.accounts a
  WHERE a.id = p_account_id
    AND a.member_id = p_member_id
    AND a.organization_id = p_organization_id
    AND a.deleted_at IS NULL
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Account not found' USING ERRCODE = '42501';
  END IF;

  IF v_account.is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'Account is not active' USING ERRCODE = '42501';
  END IF;

  v_currency := COALESCE(v_account.currency, 'UGX');

  v_phone := NULLIF(btrim(COALESCE(NULLIF(btrim(COALESCE(p_destination_phone, '')), ''), v_member.phone, '')), '');
  IF v_phone IS NULL THEN
    RAISE EXCEPTION 'No mobile money number is registered for this member, and no payout number was given. A withdrawal cannot be paid without a destination' USING ERRCODE = '22023';
  END IF;

  SELECT count(*),
         count(*) FILTER (WHERE ms.status IS DISTINCT FROM 'active'),
         count(*) FILTER (WHERE sp.id IS NULL OR sp.allows_withdrawals IS NOT TRUE),
         MAX(COALESCE(sp.min_balance, 0))
  INTO v_savings_rows, v_blocking, v_no_withdraw, v_min_balance
  FROM kunity.member_savings ms
  LEFT JOIN kunity.savings_products sp
    ON sp.id = ms.savings_product_id
   AND sp.organization_id = p_organization_id
   AND sp.deleted_at IS NULL
  WHERE ms.account_id = p_account_id
    AND ms.member_id = p_member_id
    AND ms.organization_id = p_organization_id
    AND ms.deleted_at IS NULL;

  IF v_savings_rows > 0 THEN
    IF v_blocking > 0 THEN
      RAISE EXCEPTION 'This savings account is frozen or closed; withdrawals are not allowed' USING ERRCODE = '22023';
    END IF;
    IF v_no_withdraw > 0 THEN
      RAISE EXCEPTION 'Withdrawals are not allowed on this savings product' USING ERRCODE = '22023';
    END IF;
    IF COALESCE(v_min_balance, 0) > 0 AND COALESCE(v_account.cached_balance, 0) - p_amount < v_min_balance THEN
      RAISE EXCEPTION 'Withdrawal would leave less than the minimum balance of %', v_min_balance USING ERRCODE = '22023';
    END IF;
  ELSE
    IF NOT kunity._setting_bool(p_organization_id, 'withdraw.allow_unspecified_accounts', false) THEN
      RAISE EXCEPTION 'This account is not a savings account, so it cannot be withdrawn from' USING ERRCODE = '22023';
    END IF;
  END IF;

  v_max_txn   := kunity._setting_limit_num(p_organization_id, 'withdraw.max_per_txn',       500000);
  v_max_day   := kunity._setting_limit_num(p_organization_id, 'withdraw.max_per_day',       2000000);
  v_max_count := kunity._setting_limit_int(p_organization_id, 'withdraw.max_per_day_count', 5);
  v_day_start := kunity._day_start_local(p_organization_id, NULL);

  IF v_max_txn <= 0 OR v_max_day <= 0 OR v_max_count <= 0 THEN
    RAISE EXCEPTION 'Withdrawals are disabled for this SACCO (a limit is set to zero)' USING ERRCODE = '22023';
  END IF;

  IF p_amount > v_max_txn THEN
    RAISE EXCEPTION 'Withdrawal exceeds the per-transaction limit of %', v_max_txn USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(SUM(COALESCE(jl.debit, 0) - COALESCE(jl.credit, 0)), 0), COUNT(*)
  INTO v_today_total, v_today_count
  FROM kunity.journal_lines jl
  WHERE jl.member_id = p_member_id
    AND jl.line_type = 'withdrawal'
    AND jl.created_at >= v_day_start;

  IF v_today_total + p_amount > v_max_day THEN
    RAISE EXCEPTION 'Withdrawal would exceed the daily limit of %', v_max_day USING ERRCODE = '22023';
  END IF;

  IF v_today_count + 1 > v_max_count THEN
    RAISE EXCEPTION 'Withdrawal count would exceed the daily limit of %', v_max_count USING ERRCODE = '22023';
  END IF;

  IF COALESCE(v_account.cached_balance, 0) < p_amount THEN
    RAISE EXCEPTION 'Insufficient funds' USING ERRCODE = '22023';
  END IF;

  v_new_balance := COALESCE(v_account.cached_balance, 0) - p_amount;
  IF v_new_balance < 0 THEN
    RAISE EXCEPTION 'Withdrawal would overdraw the account' USING ERRCODE = '22023';
  END IF;

  SELECT w.id, w.balance INTO v_wallet
  FROM kunity.sacco_wallets w
  WHERE w.organization_id = p_organization_id AND w.deleted_at IS NULL
  ORDER BY w.created_at ASC
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'This SACCO has no float wallet configured; a withdrawal cannot be recorded' USING ERRCODE = '22023';
  END IF;

  IF COALESCE(v_wallet.balance, 0) < p_amount THEN
    RAISE EXCEPTION 'SACCO float is insufficient for this withdrawal' USING ERRCODE = '22023';
  END IF;

  SELECT a.id INTO v_cash_id
  FROM kunity.accounts a
  WHERE a.organization_id = p_organization_id
    AND a.member_id IS NULL
    AND a.code = 'SYS-WALLET-01'
    AND a.deleted_at IS NULL
    AND a.is_active IS TRUE
  ORDER BY a.is_system DESC, a.created_at ASC
  LIMIT 1;

  IF v_cash_id IS NULL THEN
    RAISE EXCEPTION 'Missing organizational cash account SYS-WALLET-01 for organization %', p_organization_id USING ERRCODE = '22023';
  END IF;

  UPDATE kunity.accounts
  SET cached_balance = v_new_balance, updated_at = NOW()
  WHERE id = p_account_id;

  INSERT INTO kunity.journal_entries (
    organization_id, reference, description, source_module, created_by, created_at, updated_at
  ) VALUES (
    p_organization_id,
    'WD-' || upper(replace(gen_random_uuid()::text, '-', '')),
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
  SET balance = balance - p_amount, last_updated = NOW()
  WHERE id = v_wallet.id AND balance >= p_amount;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SACCO float is insufficient for this withdrawal' USING ERRCODE = '22023';
  END IF;

  INSERT INTO kunity.withdrawal_payouts (
    organization_id, member_id, account_id, journal_entry_id,
    idempotency_key, amount, currency, destination_phone, status
  ) VALUES (
    p_organization_id, p_member_id, p_account_id, v_entry_id,
    p_idempotency_key, p_amount, v_currency, v_phone, 'pending'
  )
  RETURNING id INTO v_payout_id;

  v_result := jsonb_build_object(
    'success', true, 'action', 'withdraw', 'journal_entry_id', v_entry_id,
    'payout_id', v_payout_id,
    'account_id', p_account_id, 'amount', p_amount, 'new_balance', v_new_balance,
    'currency', v_currency, 'idempotency_key', p_idempotency_key, 'member_id', p_member_id,
    'day_start', v_day_start, 'daily_total_after', v_today_total + p_amount,
    'daily_count_after', v_today_count + 1,
    'min_balance', COALESCE(v_min_balance, 0),
    'payout_status', 'pending',
    'limits', jsonb_build_object(
      'max_per_txn', v_max_txn, 'max_per_day', v_max_day, 'max_per_day_count', v_max_count
    )
  );

  PERFORM kunity._money_audit(
    p_organization_id, v_actor, 'money.withdrawal', 'account', p_account_id,
    'Member withdrawal of ' || p_amount::text || ' ' || v_currency,
    v_result || jsonb_build_object(
      'float_after', (SELECT w.balance FROM kunity.sacco_wallets w WHERE w.id = v_wallet.id),
      'actor_raw', COALESCE(p_actor_id, v_member.profile_id)
    ),
    p_ip_address, p_user_agent
  );

  PERFORM kunity._money_complete_idempotency(
    p_organization_id, 'withdraw', p_idempotency_key, v_result
  );

  RETURN v_result;
END;
$function$;


CREATE OR REPLACE FUNCTION kunity.member_repay_loan_atomic(
  p_member_id uuid,
  p_organization_id uuid,
  p_account_id uuid,
  p_loan_id uuid,
  p_amount numeric,
  p_idempotency_key text DEFAULT NULL::text,
  p_actor_id uuid DEFAULT NULL::uuid,
  p_ip_address inet DEFAULT NULL::inet,
  p_user_agent text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'kunity', 'pg_temp'
AS $function$
DECLARE
  v_replay JSONB; v_member RECORD; v_account RECORD; v_loan kunity.loans%ROWTYPE;
  v_entry_id UUID; v_inst RECORD; v_remaining NUMERIC := 0;
  v_to_principal NUMERIC := 0; v_to_interest NUMERIC := 0;
  v_pay_interest NUMERIC; v_pay_principal NUMERIC; v_new_balance NUMERIC;
  v_receivable UUID; v_interest_acc UUID; v_outstanding NUMERIC;
  v_all_paid BOOLEAN; v_actor UUID; v_result JSONB;
BEGIN
  PERFORM kunity._assert_caller_may_act_for(p_member_id);

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'An idempotency key is required for a loan repayment' USING ERRCODE = '22023';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Repayment amount must be greater than zero' USING ERRCODE = '22023';
  END IF;
  IF p_amount <> round(p_amount, 2) THEN
    RAISE EXCEPTION 'Repayment amount may have at most 2 decimal places' USING ERRCODE = '22023';
  END IF;
  v_replay := kunity._money_claim_idempotency(p_organization_id, p_member_id, 'repay', p_idempotency_key,
    jsonb_build_object('amount', p_amount, 'account_id', p_account_id, 'loan_id', p_loan_id));
  IF v_replay IS NOT NULL THEN RETURN v_replay; END IF;

  SELECT m.id, m.status, m.profile_id INTO v_member FROM kunity.members m
  WHERE m.id = p_member_id AND m.organization_id = p_organization_id AND m.deleted_at IS NULL
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Member not found in this organization' USING ERRCODE = '42501'; END IF;
  IF v_member.status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'Membership is not active (status: %)', v_member.status USING ERRCODE = '42501';
  END IF;
  v_actor := kunity._profile_or_null(COALESCE(p_actor_id, v_member.profile_id));

  SELECT a.id, a.cached_balance, a.is_active INTO v_account FROM kunity.accounts a
  WHERE a.id = p_account_id AND a.member_id = p_member_id AND a.organization_id = p_organization_id
    AND a.deleted_at IS NULL
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Account not found' USING ERRCODE = '42501'; END IF;
  IF v_account.is_active IS NOT TRUE THEN RAISE EXCEPTION 'Account is not active' USING ERRCODE = '42501'; END IF;

  SELECT * INTO v_loan FROM kunity.loans
  WHERE id = p_loan_id AND member_id = p_member_id AND organization_id = p_organization_id AND deleted_at IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Loan not found' USING ERRCODE = '42501'; END IF;
  IF v_loan.status NOT IN ('disbursed','active') THEN
    RAISE EXCEPTION 'Loan is not in a repayable state (status: %)', v_loan.status USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(SUM(GREATEST(principal_due - COALESCE(paid_principal,0), 0)
                    + GREATEST(interest_due - COALESCE(paid_interest,0), 0)), 0)
  INTO v_outstanding FROM kunity.loan_installments WHERE loan_id = p_loan_id;
  IF p_amount > v_outstanding + 0.000001 THEN
    RAISE EXCEPTION 'Amount exceeds the remaining loan balance of %', round(v_outstanding, 2) USING ERRCODE = '22023';
  END IF;
  IF COALESCE(v_account.cached_balance, 0) < p_amount THEN
    RAISE EXCEPTION 'Insufficient funds' USING ERRCODE = '22023';
  END IF;

  v_remaining := p_amount;
  FOR v_inst IN SELECT * FROM kunity.loan_installments
    WHERE loan_id = p_loan_id AND status <> 'paid'
    ORDER BY due_date ASC, created_at ASC
    FOR UPDATE
  LOOP
    EXIT WHEN v_remaining <= 0;
    v_pay_interest := LEAST(v_remaining, GREATEST(v_inst.interest_due - COALESCE(v_inst.paid_interest,0), 0));
    v_remaining := v_remaining - v_pay_interest;
    v_pay_principal := LEAST(v_remaining, GREATEST(v_inst.principal_due - COALESCE(v_inst.paid_principal,0), 0));
    v_remaining := v_remaining - v_pay_principal;
    v_to_interest := v_to_interest + v_pay_interest;
    v_to_principal := v_to_principal + v_pay_principal;
    UPDATE kunity.loan_installments
    SET paid_interest = COALESCE(paid_interest,0) + v_pay_interest,
        paid_principal = COALESCE(paid_principal,0) + v_pay_principal,
        status = CASE WHEN COALESCE(paid_principal,0) + v_pay_principal >= principal_due
                       AND COALESCE(paid_interest,0) + v_pay_interest >= interest_due
                      THEN 'paid' ELSE 'partially_paid' END,
        paid_at = CASE WHEN COALESCE(paid_principal,0) + v_pay_principal >= principal_due
                        AND COALESCE(paid_interest,0) + v_pay_interest >= interest_due
                       THEN NOW() ELSE paid_at END
    WHERE id = v_inst.id;
  END LOOP;

  v_receivable := kunity._org_system_account(
    p_organization_id, 'SYS-LOANS', 'Loan Receivable', 'asset',
    p_deprecated_pattern => NULL, p_allow_provision => true, p_allow_fuzzy => false);
  IF v_receivable IS NULL THEN
    RAISE EXCEPTION 'Missing loan receivable account SYS-LOANS for organization %', p_organization_id;
  END IF;

  v_new_balance := COALESCE(v_account.cached_balance, 0) - p_amount;
  UPDATE kunity.accounts SET cached_balance = cached_balance - p_amount, updated_at = NOW()
  WHERE id = p_account_id AND cached_balance >= p_amount;
  IF NOT FOUND THEN RAISE EXCEPTION 'Insufficient funds' USING ERRCODE = '22023'; END IF;

  INSERT INTO kunity.journal_entries (organization_id, reference, description, source_module, created_by, created_at, updated_at)
  VALUES (p_organization_id, 'RP-' || left(gen_random_uuid()::text, 8),
    'Loan repayment (loan ' || left(p_loan_id::text, 8) || ')', 'loan_repayment', v_actor, NOW(), NOW())
  RETURNING id INTO v_entry_id;

  INSERT INTO kunity.journal_lines (journal_entry_id, account_id, member_id, line_type, debit, credit, loan_id, description, created_at, updated_at)
  VALUES (v_entry_id, p_account_id, p_member_id, 'repayment_principal', p_amount, 0, p_loan_id, 'Member loan repayment', NOW(), NOW());

  IF v_to_principal > 0 THEN
    INSERT INTO kunity.journal_lines (journal_entry_id, account_id, member_id, line_type, debit, credit, loan_id, description, created_at, updated_at)
    VALUES (v_entry_id, v_receivable, NULL, 'repayment_principal', 0, v_to_principal, p_loan_id, 'Loan receivable settled', NOW(), NOW());
  END IF;

  IF v_to_interest > 0 THEN
    v_interest_acc := kunity._org_system_account(
      p_organization_id, 'SYS-INTEREST', 'Interest Income', 'income',
      p_deprecated_pattern => NULL, p_allow_provision => false, p_allow_fuzzy => false);
    IF v_interest_acc IS NULL THEN
      RAISE EXCEPTION 'Missing interest income account SYS-INTEREST for organization %; create it in the chart of accounts before taking repayments with an interest component', p_organization_id USING ERRCODE = '22023';
    END IF;
    INSERT INTO kunity.journal_lines (journal_entry_id, account_id, member_id, line_type, debit, credit, loan_id, description, created_at, updated_at)
    VALUES (v_entry_id, v_interest_acc, NULL, 'repayment_interest', 0, v_to_interest, p_loan_id, 'Loan interest earned', NOW(), NOW());
  END IF;

  INSERT INTO kunity.loan_repayments (organization_id, loan_id, journal_entry_id, member_id,
    principal_paid, interest_paid, penalty_paid, repayment_date, created_by, created_at)
  VALUES (p_organization_id, p_loan_id, v_entry_id, p_member_id,
    v_to_principal, v_to_interest, 0, CURRENT_DATE, v_actor, NOW());

  SELECT NOT EXISTS (SELECT 1 FROM kunity.loan_installments WHERE loan_id = p_loan_id AND status <> 'paid') INTO v_all_paid;
  IF v_all_paid THEN
    UPDATE kunity.loans SET status = 'completed', actual_end_date = CURRENT_DATE, updated_at = NOW() WHERE id = p_loan_id;
  ELSE
    UPDATE kunity.loans SET status = 'active', updated_at = NOW() WHERE id = p_loan_id AND status = 'disbursed';
  END IF;

  v_result := jsonb_build_object('success', true, 'action', 'repay', 'loan_id', p_loan_id,
    'account_id', p_account_id, 'amount', p_amount, 'principal_paid', v_to_principal,
    'interest_paid', v_to_interest, 'new_balance', v_new_balance, 'journal_entry_id', v_entry_id,
    'loan_completed', v_all_paid, 'idempotency_key', p_idempotency_key, 'member_id', p_member_id);

  PERFORM kunity._money_audit(p_organization_id, v_actor, 'money.loan_repayment', 'loan', p_loan_id,
    'Loan repayment of ' || p_amount::text || ' UGX (principal ' || v_to_principal::text || ', interest ' || v_to_interest::text || ')',
    v_result, p_ip_address, p_user_agent);
  PERFORM kunity._money_complete_idempotency(p_organization_id, 'repay', p_idempotency_key, v_result);
  RETURN v_result;
END;
$function$;


CREATE OR REPLACE FUNCTION kunity.member_apply_loan_for_product(
  p_member_id uuid,
  p_organization_id uuid,
  p_product_id uuid,
  p_amount numeric,
  p_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'kunity', 'pg_temp'
AS $function$
DECLARE
  v_replay        jsonb;
  v_member_status text;
  v_member_profile uuid;
  v_product       kunity.loan_products%ROWTYPE;
  v_loan_id       uuid;
  v_open_count    integer;
  v_result        jsonb;
  v_actor         uuid;
BEGIN
  PERFORM kunity._assert_caller_may_act_for(p_member_id);

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'An idempotency key is required for a loan application' USING ERRCODE = '22023';
  END IF;
  v_replay := kunity._money_claim_idempotency(
    p_organization_id, p_member_id, 'loan_apply', p_idempotency_key,
    jsonb_build_object('amount', p_amount, 'product_id', p_product_id));
  IF v_replay IS NOT NULL THEN RETURN v_replay; END IF;

  SELECT m.status, m.profile_id INTO v_member_status, v_member_profile
  FROM kunity.members m
  WHERE m.id = p_member_id AND m.organization_id = p_organization_id AND m.deleted_at IS NULL
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN RAISE EXCEPTION 'Member not found in this organization' USING ERRCODE = '42501'; END IF;
  IF v_member_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'Membership is not active (status: %)', v_member_status USING ERRCODE = '42501';
  END IF;
  v_actor := kunity._profile_or_null(v_member_profile);

  SELECT lp.* INTO v_product FROM kunity.loan_products lp
  WHERE lp.id = p_product_id AND lp.organization_id = p_organization_id
    AND lp.is_active IS TRUE AND lp.deleted_at IS NULL
  FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Loan product is not available in this organization'; END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Loan amount must be greater than zero' USING ERRCODE = '22023';
  END IF;
  IF p_amount < COALESCE(v_product.min_principal, 0) THEN
    RAISE EXCEPTION 'Amount is below the product minimum of %', v_product.min_principal USING ERRCODE = '22023';
  END IF;
  IF p_amount > COALESCE(v_product.max_principal, 1e15) THEN
    RAISE EXCEPTION 'Amount is above the product maximum of %', v_product.max_principal USING ERRCODE = '22023';
  END IF;

  SELECT count(*) INTO v_open_count FROM kunity.loans l
  WHERE l.member_id = p_member_id AND l.organization_id = p_organization_id
    AND l.status IN ('pending','approved','disbursed','active') AND l.deleted_at IS NULL;
  IF v_open_count > 0 THEN
    RAISE EXCEPTION 'This member already has an open loan' USING ERRCODE = '23505';
  END IF;

  INSERT INTO kunity.loans (
    organization_id, member_id, principal, interest_rate, term_months,
    status, created_by, loan_product_id, application_date
  ) VALUES (
    p_organization_id, p_member_id, p_amount, v_product.interest_rate, v_product.term_months,
    'pending', v_actor, v_product.id, CURRENT_DATE
  ) RETURNING id INTO v_loan_id;

  v_result := jsonb_build_object(
    'success', true, 'action', 'loan_apply', 'loan_id', v_loan_id,
    'loan_product_id', v_product.id, 'principal', p_amount,
    'interest_rate', v_product.interest_rate, 'term_months', v_product.term_months,
    'status', 'pending', 'idempotency_key', p_idempotency_key, 'member_id', p_member_id);

  PERFORM kunity._money_audit(p_organization_id, v_member_profile, 'loan.application', 'loan', v_loan_id,
    'Loan application for ' || p_amount::text || ' UGX', v_result);
  PERFORM kunity._money_complete_idempotency(p_organization_id, 'loan_apply', p_idempotency_key, v_result);
  RETURN v_result;
END;
$function$;
