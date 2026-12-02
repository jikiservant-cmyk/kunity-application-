-- ============================================================================
-- 47_loan_lifecycle.sql
--
-- Round 10, Task 1. The loan lifecycle, end to end:
--
--     apply  ->  approve  ->  disburse  ->  active  ->  completed
--                                          \-> defaulted (overdue job)
--
-- Depends on 43 (columns, idempotency table, installment reminder columns),
-- 44 (enum labels), 45 (helpers), 46 (nothing, but shared conventions).
--
-- Creates/replaces:
--   kunity.member_apply_loan_for_product      (was 29:157) - now idempotent
--   kunity.admin_approve_loan                 (NEW)        - pending -> approved
--   kunity.disburse_loan_atomic               (was 21:445) - approved -> disbursed
--   kunity._loan_build_schedule               (NEW)        - amortisation
--   kunity.member_repay_loan_atomic           (was 22:23)  - disbursed/active -> ...
--   kunity.run_loan_overdue_sweep             (NEW)        - overdue + reminders
--
-- WHY THE LIFECYCLE WAS SPLIT INTO APPROVE + DISBURSE
--
--   The old disburse_loan_atomic did both in one call and left the loan in
--   status 'approved' forever, which meant 'approved' ambiguously meant
--   "approved AND paid out". That makes it impossible to answer "has this
--   member received the money?" from the row, and impossible to have a second
--   person authorise the payout. The two steps are now separate rows in the
--   audit trail and two distinct states.
--
--   The "approved -> disbursed" transition is what creates the receivable and
--   credits the member wallet. Approval alone moves no money.
--
-- INTEREST MODEL — FLAT, AND THIS IS AN ASSUMPTION YOU MUST CONFIRM
--
--   Total repayable = principal + principal * interest_rate / 100, spread
--   evenly over term_months. This is the formula the old repayment function
--   enforced (22:117), so the schedule matches what members are actually
--   charged today. It is FLAT interest over the whole term, not
--   reducing-balance. If reducing-balance is intended, the schedule builder
--   and the repayment cap must change together — see Q6 in ROUND10_AUDIT.md.
--
--   term_months and repayment_frequency: 'monthly' is supported; 'weekly'
--   instalments are supported by dividing the term into weeks. Weekly is
--   derived as ceil(term_months * 4), which is an approximation. If exact
--   weekly scheduling matters, that is a business rule I do not have.
--
-- ROLLBACK: supabase/rollbacks/47_loan_lifecycle.down.sql
-- Idempotent. Transactional. Reviewed, NOT applied.
-- ============================================================================

BEGIN;

-- ===========================================================================
-- 1. Apply. Same rules as 29, plus idempotency and an open-loan check.
-- ===========================================================================
CREATE OR REPLACE FUNCTION kunity.member_apply_loan_for_product(
  p_member_id       uuid,
  p_organization_id uuid,
  p_product_id      uuid,
  p_amount          numeric,
  p_idempotency_key text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $function$
DECLARE
  v_replay          jsonb;
  v_member_status   text;
  v_member_profile  uuid;
  v_product         kunity.loan_products%ROWTYPE;
  v_loan_id         uuid;
  v_open_count      integer;
  v_result          jsonb;
BEGIN
  -- Verify the caller before doing anything else. See 48_money_rpc_caller_guard.sql:
  -- a mistaken EXECUTE grant must not let one member act on another's money.
  PERFORM kunity._assert_caller_may_act_for(p_member_id);
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'An idempotency key is required for a loan application'
      USING ERRCODE = '22023';
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 OR p_amount::text IN ('NaN', 'Infinity', '-Infinity') THEN
    RAISE EXCEPTION 'Loan amount must be a finite number greater than zero'
      USING ERRCODE = '22023';
  END IF;

  IF p_amount <> round(p_amount, 2) THEN
    RAISE EXCEPTION 'Loan amount may have at most 2 decimal places'
      USING ERRCODE = '22023';
  END IF;

  v_replay := kunity._money_claim_idempotency(
    p_organization_id, p_member_id, 'loan_apply', p_idempotency_key
  );
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;

  SELECT m.status, m.profile_id
  INTO v_member_status, v_member_profile
  FROM kunity.members m
  WHERE m.id = p_member_id
    AND m.organization_id = p_organization_id
    AND m.deleted_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Member not found in this organization' USING ERRCODE = '42501';
  END IF;

  IF v_member_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'Membership is not active (status: %)', v_member_status
      USING ERRCODE = '42501';
  END IF;

  SELECT lp.* INTO v_product
  FROM kunity.loan_products lp
  WHERE lp.id = p_product_id
    AND lp.organization_id = p_organization_id
    AND lp.is_active IS TRUE
    AND lp.deleted_at IS NULL
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Loan product is not available in this organization';
  END IF;

  IF p_amount < COALESCE(v_product.min_principal, 0) THEN
    RAISE EXCEPTION 'Loan amount must be at least % for this product', COALESCE(v_product.min_principal, 0)
      USING ERRCODE = '22023';
  END IF;

  IF v_product.max_principal IS NOT NULL AND p_amount > v_product.max_principal THEN
    RAISE EXCEPTION 'Loan amount must be at most % for this product', v_product.max_principal
      USING ERRCODE = '22023';
  END IF;

  -- NEW: one open loan per member per organization. Without this a member could
  -- stack applications until an officer noticed. The member row is locked above,
  -- so this count is stable for the duration of the transaction.
  SELECT COUNT(*) INTO v_open_count
  FROM kunity.loans l
  WHERE l.member_id = p_member_id
    AND l.organization_id = p_organization_id
    AND l.deleted_at IS NULL
    AND l.status IN ('pending', 'approved', 'disbursed', 'active');

  IF v_open_count > 0 THEN
    RAISE EXCEPTION 'You already have an open loan application or loan in progress'
      USING ERRCODE = '23505';
  END IF;

  INSERT INTO kunity.loans (
    organization_id, member_id, principal, interest_rate, term_months,
    status, created_by, loan_product_id, application_date
  ) VALUES (
    p_organization_id, p_member_id, p_amount, v_product.interest_rate, v_product.term_months,
    'pending', v_member_profile, v_product.id, CURRENT_DATE
  )
  RETURNING id INTO v_loan_id;

  v_result := jsonb_build_object(
    'success', true,
    'action', 'loan_apply',
    'loan_id', v_loan_id,
    'loan_product_id', v_product.id,
    'principal', p_amount,
    'interest_rate', v_product.interest_rate,
    'term_months', v_product.term_months,
    'status', 'pending',
    'idempotency_key', p_idempotency_key,
    'member_id',      p_member_id
  );

  PERFORM kunity._money_audit(
    p_organization_id, v_member_profile, 'loan.application', 'loan', v_loan_id,
    'Loan application for ' || p_amount::text || ' UGX', v_result
  );

  PERFORM kunity._money_complete_idempotency(
    p_organization_id, 'loan_apply', p_idempotency_key, v_result
  );

  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION kunity.member_apply_loan_for_product(uuid, uuid, uuid, numeric, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.member_apply_loan_for_product(uuid, uuid, uuid, numeric, text)
  TO service_role;

-- The 4-argument form from 28/29 is superseded. Keeping it would leave two
-- callable overloads, and a caller using named arguments could bind to either.
-- Every caller in app/ passes 4 named args; the app layer is updated in this
-- round to pass the key explicitly. Drop after the 5-arg form is in place.
DROP FUNCTION IF EXISTS kunity.member_apply_loan_for_product(uuid, uuid, uuid, numeric);

-- ===========================================================================
-- 2. Approve. Money does not move. Separate actor from disbursement.
-- ===========================================================================
CREATE OR REPLACE FUNCTION kunity.admin_approve_loan(
  p_loan_id         uuid,
  p_organization_id uuid,
  p_actor_id        uuid,
  p_ip_address      inet DEFAULT NULL,
  p_user_agent      text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $$
DECLARE
  v_loan   kunity.loans%ROWTYPE;
  v_result jsonb;
BEGIN
  SELECT * INTO v_loan
  FROM kunity.loans
  WHERE id = p_loan_id AND organization_id = p_organization_id AND deleted_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Loan not found' USING ERRCODE = '42501';
  END IF;

  IF v_loan.status <> 'pending' THEN
    RAISE EXCEPTION 'Cannot approve a loan in status: %', v_loan.status
      USING ERRCODE = '22023';
  END IF;

  UPDATE kunity.loans
  SET status = 'approved', approval_date = CURRENT_DATE,
      approved_by = p_actor_id, updated_at = NOW()
  WHERE id = p_loan_id;

  v_result := jsonb_build_object(
    'success', true, 'action', 'loan_approve', 'loan_id', p_loan_id, 'status', 'approved'
  );

  PERFORM kunity._money_audit(
    p_organization_id, p_actor_id, 'loan.approved', 'loan', p_loan_id,
    'Loan approved for ' || v_loan.principal::text || ' UGX', v_result, p_ip_address, p_user_agent
  );

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION kunity.admin_approve_loan(uuid, uuid, uuid, inet, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.admin_approve_loan(uuid, uuid, uuid, inet, text) TO service_role;

-- ===========================================================================
-- 3. Schedule builder (internal).
--
--    Flat interest, even principal split. Writes loan_installments, which
--    nothing in this codebase has ever written. Idempotent per loan: refuses
--    to build twice, so a retried disbursement cannot double the schedule.
-- ===========================================================================
CREATE OR REPLACE FUNCTION kunity._loan_build_schedule(
  p_loan_id      uuid,
  p_principal    numeric,
  p_interest_rate numeric,
  p_term_months  integer,
  p_frequency    text,
  p_start_date   date
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $$
DECLARE
  v_existing      integer;
  v_periods       integer;
  v_total_interest numeric;
  v_total         numeric;
  v_principal_each numeric;
  v_interest_each  numeric;
  v_i             integer;
  v_due           date;
  v_last_principal numeric;
  v_last_interest  numeric;
  v_principal_so_far numeric := 0;
  v_interest_so_far  numeric := 0;
BEGIN
  SELECT COUNT(*) INTO v_existing FROM kunity.loan_installments WHERE loan_id = p_loan_id;
  IF v_existing > 0 THEN
    RAISE EXCEPTION 'A repayment schedule already exists for loan %', p_loan_id
      USING ERRCODE = '23505';
  END IF;

  IF p_term_months IS NULL OR p_term_months <= 0 THEN
    -- No term means no schedule. A loan with no term cannot be reminded about
    -- or marked overdue, so make it visible rather than silently doing nothing.
    RAISE EXCEPTION 'Loan has no valid term_months; cannot build a repayment schedule';
  END IF;

  IF p_frequency = 'weekly' THEN
    v_periods := GREATEST(1, CEIL(p_term_months * 4)::integer);
  ELSE
    v_periods := p_term_months;   -- monthly
  END IF;

  v_total_interest := round(p_principal * COALESCE(p_interest_rate, 0) / 100, 2);
  v_total          := p_principal + v_total_interest;

  -- Round each instalment and let the final one absorb the rounding, so the
  -- schedule sums EXACTLY to the loan total. Without this, 1000.00 over 3
  -- periods leaves 0.01 unaccounted for and the loan never completes.
  v_principal_each := round(p_principal / v_periods, 2);
  v_interest_each  := round(v_total_interest / v_periods, 2);

  FOR v_i IN 1..v_periods LOOP
    IF p_frequency = 'weekly' THEN
      v_due := p_start_date + (v_i * 7);
    ELSE
      v_due := (p_start_date + (v_i || ' month')::interval)::date;
    END IF;

    IF v_i = v_periods THEN
      v_last_principal := p_principal - v_principal_so_far;
      v_last_interest  := v_total_interest - v_interest_so_far;
    ELSE
      v_last_principal := v_principal_each;
      v_last_interest  := v_interest_each;
    END IF;

    INSERT INTO kunity.loan_installments (
      loan_id, due_date, principal_due, interest_due, paid_principal, paid_interest, status
    ) VALUES (
      p_loan_id, v_due, v_last_principal, v_last_interest, 0, 0, 'pending'
    );

    v_principal_so_far := v_principal_so_far + v_last_principal;
    v_interest_so_far  := v_interest_so_far + v_last_interest;
  END LOOP;

  RETURN v_periods;
END;
$$;

REVOKE ALL ON FUNCTION kunity._loan_build_schedule(uuid, numeric, numeric, integer, text, date)
  FROM PUBLIC, anon, authenticated;

-- ===========================================================================
-- 4. Disburse. approved -> disbursed. This is where money moves.
-- ===========================================================================
CREATE OR REPLACE FUNCTION kunity.disburse_loan_atomic(
  p_loan_id             UUID,
  p_organization_id     UUID,
  p_member_id           UUID,
  p_disbursement_amount NUMERIC,
  p_idempotency_key     TEXT DEFAULT NULL,
  p_actor_id            UUID DEFAULT NULL,
  p_ip_address          INET DEFAULT NULL,
  p_user_agent          TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, kunity, pg_temp
AS $$
DECLARE
  v_replay           JSONB;
  v_loan             kunity.loans%ROWTYPE;
  v_account          RECORD;
  v_receivable_id    UUID;
  v_entry_id         UUID;
  v_new_balance      NUMERIC;
  v_periods          INTEGER;
  v_start_date       DATE;
  v_result           JSONB;
BEGIN
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'An idempotency key is required for a loan disbursement'
      USING ERRCODE = '22023';
  END IF;

  IF p_disbursement_amount IS NULL OR p_disbursement_amount <= 0 THEN
    RAISE EXCEPTION 'Disbursement amount must be greater than zero'
      USING ERRCODE = '22023';
  END IF;

  v_replay := kunity._money_claim_idempotency(
    p_organization_id, p_member_id, 'disburse', p_idempotency_key
  );
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;

  -- ---- loan (lock #2 in the fixed order; member is locked by the caller's
  --      own tenant check, and no member balance is touched here) ----------
  SELECT * INTO v_loan
  FROM kunity.loans
  WHERE id = p_loan_id
    AND organization_id = p_organization_id
    AND member_id = p_member_id
    AND deleted_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Loan not found' USING ERRCODE = '42501';
  END IF;

  -- Status guard. 'disbursed' is the ONLY acceptable entry state now.
  -- 'approved' means "an officer signed it off" and no money has moved.
  IF v_loan.status = 'disbursed' OR v_loan.status = 'active' OR v_loan.status = 'completed' THEN
    RAISE EXCEPTION 'Loan has already been disbursed (status: %)', v_loan.status
      USING ERRCODE = '23505';
  END IF;

  IF v_loan.status <> 'approved' THEN
    RAISE EXCEPTION 'Cannot disburse a loan in status: % (it must be approved first)', v_loan.status
      USING ERRCODE = '22023';
  END IF;

  IF v_loan.principal <> p_disbursement_amount THEN
    RAISE EXCEPTION 'Disbursement amount mismatch (loan principal is %)', v_loan.principal
      USING ERRCODE = '22023';
  END IF;

  -- ---- member wallet -----------------------------------------------------
  SELECT a.id, a.cached_balance, a.is_active, a.currency
  INTO v_account
  FROM kunity.accounts a
  WHERE a.id = COALESCE(
      (SELECT ms.account_id
         FROM kunity.member_savings ms
        WHERE ms.member_id = p_member_id
          AND ms.organization_id = p_organization_id
          AND ms.deleted_at IS NULL
          AND ms.account_id IS NOT NULL
          AND ms.status = 'active'
        ORDER BY ms.created_at ASC
        LIMIT 1),
      (SELECT a2.id
         FROM kunity.accounts a2
        WHERE a2.member_id = p_member_id
          AND a2.organization_id = p_organization_id
          AND a2.deleted_at IS NULL
        ORDER BY a2.is_active DESC, a2.created_at ASC
        LIMIT 1))
    AND a.member_id = p_member_id
    AND a.organization_id = p_organization_id
    AND a.deleted_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Member wallet account not found in this organization';
  END IF;

  IF v_account.is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'Member wallet account is not active';
  END IF;

  -- ---- receivable --------------------------------------------------------
  v_receivable_id := kunity._org_system_account(
    p_organization_id, 'SYS-LOANS', 'Loan Receivable', 'asset', '%LOAN%'
  );

  IF v_receivable_id IS NULL THEN
    RAISE EXCEPTION 'Missing loan receivable account for organization %', p_organization_id;
  END IF;

  -- ---- schedule (before status flips, so a failure leaves the loan approved)
  v_start_date := CURRENT_DATE;
  v_periods := kunity._loan_build_schedule(
    p_loan_id, v_loan.principal, v_loan.interest_rate, v_loan.term_months,
    COALESCE(v_loan.repayment_frequency, 'monthly'), v_start_date
  );

  -- ---- ledger ------------------------------------------------------------
  v_new_balance := COALESCE(v_account.cached_balance, 0) + p_disbursement_amount;

  UPDATE kunity.accounts
  SET cached_balance = v_new_balance, updated_at = NOW()
  WHERE id = v_account.id;

  INSERT INTO kunity.journal_entries (
    organization_id, reference, description, source_module, created_by, created_at, updated_at
  ) VALUES (
    p_organization_id,
    'LD-' || left(gen_random_uuid()::text, 8),
    'Loan disbursement (loan ' || left(p_loan_id::text, 8) || ')',
    'loan_disbursement',
    p_actor_id,
    NOW(), NOW()
  )
  RETURNING id INTO v_entry_id;

  -- Receivable: the SACCO is owed money, so the asset increases (debit).
  INSERT INTO kunity.journal_lines (
    journal_entry_id, account_id, member_id, line_type, debit, credit, loan_id, description, created_at, updated_at
  ) VALUES (
    v_entry_id, v_receivable_id, NULL, 'loan_disbursement',
    p_disbursement_amount, 0, p_loan_id, 'Loan receivable created', NOW(), NOW()
  );

  -- Member wallet: the member now holds the money, so the liability to the
  -- member increases (credit). NO cash leaves the SACCO here (FIN-20) — the
  -- float is untouched, because the member withdraws later.
  INSERT INTO kunity.journal_lines (
    journal_entry_id, account_id, member_id, line_type, debit, credit, loan_id, description, created_at, updated_at
  ) VALUES (
    v_entry_id, v_account.id, p_member_id, 'loan_disbursement',
    0, p_disbursement_amount, p_loan_id, 'Loan proceeds credited to member', NOW(), NOW()
  );

  -- ---- loan state --------------------------------------------------------
  UPDATE kunity.loans
  SET status = 'disbursed',
      disbursement_date = v_start_date,
      disbursed_by = p_actor_id,
      expected_end_date = (v_start_date + (v_loan.term_months || ' month')::interval)::date,
      updated_at = NOW()
  WHERE id = p_loan_id;

  -- ---- audit -------------------------------------------------------------
  v_result := jsonb_build_object(
    'success', true,
    'action', 'disburse',
    'loan_id', p_loan_id,
    'account_id', v_account.id,
    'amount', p_disbursement_amount,
    'new_balance', v_new_balance,
    'journal_entry_id', v_entry_id,
    'installments', v_periods,
    'status', 'disbursed',
    'idempotency_key', p_idempotency_key,
    'member_id',      p_member_id
  );

  PERFORM kunity._money_audit(
    p_organization_id, p_actor_id, 'money.loan_disbursement', 'loan', p_loan_id,
    'Loan disbursed: ' || p_disbursement_amount::text || ' UGX to account ' || left(v_account.id::text, 8),
    v_result, p_ip_address, p_user_agent
  );

  PERFORM kunity._money_complete_idempotency(
    p_organization_id, 'disburse', p_idempotency_key, v_result
  );

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION kunity.disburse_loan_atomic(UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.disburse_loan_atomic(UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT)
  TO service_role;

DROP FUNCTION IF EXISTS kunity.disburse_loan_atomic(UUID, UUID, UUID, NUMERIC);

-- ===========================================================================
-- 5. Repayment. Allocation is now driven by the schedule, oldest first.
-- ===========================================================================
CREATE OR REPLACE FUNCTION kunity.member_repay_loan_atomic(
  p_member_id       UUID,
  p_organization_id UUID,
  p_account_id      UUID,
  p_loan_id         UUID,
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
  v_replay            JSONB;
  v_member            RECORD;
  v_account           RECORD;
  v_loan              kunity.loans%ROWTYPE;
  v_entry_id          UUID;
  v_inst              RECORD;
  v_remaining         NUMERIC := 0;
  v_to_principal      NUMERIC := 0;
  v_to_interest       NUMERIC := 0;
  v_pay_principal     NUMERIC;
  v_pay_interest      NUMERIC;
  v_new_balance       NUMERIC;
  v_receivable_id     UUID;
  v_interest_acc_id   UUID;
  v_total_outstanding NUMERIC;
  v_all_paid          BOOLEAN;
  v_actor             UUID;
  v_result            JSONB;
BEGIN
  -- Verify the caller before doing anything else. See 48_money_rpc_caller_guard.sql:
  -- a mistaken EXECUTE grant must not let one member act on another's money.
  PERFORM kunity._assert_caller_may_act_for(p_member_id);
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'An idempotency key is required for a loan repayment'
      USING ERRCODE = '22023';
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Repayment amount must be greater than zero' USING ERRCODE = '22023';
  END IF;

  IF p_amount <> round(p_amount, 2) THEN
    RAISE EXCEPTION 'Repayment amount may have at most 2 decimal places' USING ERRCODE = '22023';
  END IF;

  v_replay := kunity._money_claim_idempotency(
    p_organization_id, p_member_id, 'repay', p_idempotency_key
  );
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;

  -- ---- member ------------------------------------------------------------
  SELECT m.id, m.status, m.profile_id
  INTO v_member
  FROM kunity.members m
  WHERE m.id = p_member_id
    AND m.organization_id = p_organization_id
    AND m.deleted_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    -- Same message for "no such member" and "wrong organization": a
    -- distinguishable message lets a caller probe for member ids.
    RAISE EXCEPTION 'Member not found in this organization' USING ERRCODE = '42501';
  END IF;

  IF v_member.status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'Membership is not active (status: %)', v_member.status
      USING ERRCODE = '42501';
  END IF;

  v_actor := COALESCE(p_actor_id, v_member.profile_id);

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
    RAISE EXCEPTION 'Account not found' USING ERRCODE = '42501';
  END IF;

  IF v_account.is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'Account is not active' USING ERRCODE = '42501';
  END IF;

  -- ---- loan --------------------------------------------------------------
  SELECT * INTO v_loan
  FROM kunity.loans
  WHERE id = p_loan_id
    AND member_id = p_member_id
    AND organization_id = p_organization_id
    AND deleted_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Loan not found' USING ERRCODE = '42501';
  END IF;

  -- A repayment is only meaningful once money has actually been paid out.
  IF v_loan.status NOT IN ('disbursed', 'active') THEN
    RAISE EXCEPTION 'Loan is not in a repayable state (status: %)', v_loan.status
      USING ERRCODE = '22023';
  END IF;

  -- ---- outstanding from the schedule ------------------------------------
  SELECT COALESCE(SUM(GREATEST(principal_due - COALESCE(paid_principal, 0), 0)
                    + GREATEST(interest_due  - COALESCE(paid_interest,  0), 0)), 0)
  INTO v_total_outstanding
  FROM kunity.loan_installments
  WHERE loan_id = p_loan_id;

  IF p_amount > v_total_outstanding + 0.000001 THEN
    RAISE EXCEPTION 'Amount exceeds the remaining loan balance of %', round(v_total_outstanding, 2)
      USING ERRCODE = '22023';
  END IF;

  IF COALESCE(v_account.cached_balance, 0) < p_amount THEN
    RAISE EXCEPTION 'Insufficient funds' USING ERRCODE = '22023';
  END IF;

  -- ---- allocate to installments, oldest due first -----------------------
  -- Only now is principal vs interest a fact rather than a guess. The old code
  -- derived "principal" from a receivable balance left over in journal_lines,
  -- which reported the wrong split whenever the receivable had been settled.
  v_remaining := p_amount;

  FOR v_inst IN
    SELECT * FROM kunity.loan_installments
    WHERE loan_id = p_loan_id
      AND status <> 'paid'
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

  -- ---- ledger ------------------------------------------------------------
  v_receivable_id := kunity._org_system_account(
    p_organization_id, 'SYS-LOANS', 'Loan Receivable', 'asset', '%LOAN%'
  );
  IF v_receivable_id IS NULL THEN
    RAISE EXCEPTION 'Missing loan receivable account for organization %', p_organization_id;
  END IF;

  v_new_balance := COALESCE(v_account.cached_balance, 0) - p_amount;

  UPDATE kunity.accounts
  SET cached_balance = v_new_balance, updated_at = NOW()
  WHERE id = p_account_id;

  INSERT INTO kunity.journal_entries (
    organization_id, reference, description, source_module, created_by, created_at, updated_at
  ) VALUES (
    p_organization_id,
    'RP-' || left(gen_random_uuid()::text, 8),
    'Loan repayment (loan ' || left(p_loan_id::text, 8) || ')',
    'loan_repayment',
    v_actor,
    NOW(), NOW()
  )
  RETURNING id INTO v_entry_id;

  -- Member wallet decreases (debit).
  INSERT INTO kunity.journal_lines (
    journal_entry_id, account_id, member_id, line_type, debit, credit, loan_id, description, created_at, updated_at
  ) VALUES (
    v_entry_id, p_account_id, p_member_id, 'repayment_principal',
    p_amount, 0, p_loan_id, 'Member loan repayment', NOW(), NOW()
  );

  -- Receivable decreases (credit principal only).
  IF v_to_principal > 0 THEN
    INSERT INTO kunity.journal_lines (
      journal_entry_id, account_id, member_id, line_type, debit, credit, loan_id, description, created_at, updated_at
    ) VALUES (
      v_entry_id, v_receivable_id, NULL, 'repayment_principal',
      0, v_to_principal, p_loan_id, 'Loan receivable settled', NOW(), NOW()
    );
  END IF;

  -- Interest recognised as income (credit).
  IF v_to_interest > 0 THEN
    v_interest_acc_id := kunity._org_system_account(
      p_organization_id, 'SYS-INTEREST', 'Interest Income', 'income', '%INTEREST%'
    );
    IF v_interest_acc_id IS NULL THEN
      RAISE EXCEPTION 'Missing interest income account for organization %', p_organization_id;
    END IF;

    INSERT INTO kunity.journal_lines (
      journal_entry_id, account_id, member_id, line_type, debit, credit, loan_id, description, created_at, updated_at
    ) VALUES (
      v_entry_id, v_interest_acc_id, NULL, 'repayment_interest',
      0, v_to_interest, p_loan_id, 'Loan interest earned', NOW(), NOW()
    );
  END IF;

  -- ---- repayment record ---------------------------------------------------
  -- total_paid is a GENERATED column (principal_paid + interest_paid +
  -- penalty_paid) in the production schema, so it must NOT be written. The old
  -- code never set it, which was read as a bug; it is not one — but writing it
  -- raises 428C9. The generated value is verified by the test suite to equal
  -- the amount actually paid.
  INSERT INTO kunity.loan_repayments (
    organization_id, loan_id, journal_entry_id, member_id,
    principal_paid, interest_paid, penalty_paid,
    repayment_date, created_by, created_at
  ) VALUES (
    p_organization_id, p_loan_id, v_entry_id, p_member_id,
    v_to_principal, v_to_interest, 0,
    CURRENT_DATE, v_actor, NOW()
  );

  -- ---- loan state ---------------------------------------------------------
  SELECT NOT EXISTS (
    SELECT 1 FROM kunity.loan_installments
    WHERE loan_id = p_loan_id AND status <> 'paid'
  ) INTO v_all_paid;

  IF v_all_paid THEN
    UPDATE kunity.loans
    SET status = 'completed', actual_end_date = CURRENT_DATE, updated_at = NOW()
    WHERE id = p_loan_id;
  ELSE
    UPDATE kunity.loans
    SET status = 'active', updated_at = NOW()
    WHERE id = p_loan_id AND status = 'disbursed';
  END IF;

  -- ---- audit -------------------------------------------------------------
  v_result := jsonb_build_object(
    'success', true,
    'action', 'repay',
    'loan_id', p_loan_id,
    'account_id', p_account_id,
    'amount', p_amount,
    'principal_paid', v_to_principal,
    'interest_paid', v_to_interest,
    'new_balance', v_new_balance,
    'journal_entry_id', v_entry_id,
    'loan_completed', v_all_paid,
    'idempotency_key', p_idempotency_key,
    'member_id',      p_member_id
  );

  PERFORM kunity._money_audit(
    p_organization_id, v_actor, 'money.loan_repayment', 'loan', p_loan_id,
    'Loan repayment of ' || p_amount::text || ' UGX (principal ' || v_to_principal::text ||
    ', interest ' || v_to_interest::text || ')',
    v_result, p_ip_address, p_user_agent
  );

  PERFORM kunity._money_complete_idempotency(
    p_organization_id, 'repay', p_idempotency_key, v_result
  );

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION kunity.member_repay_loan_atomic(UUID, UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.member_repay_loan_atomic(UUID, UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT)
  TO service_role;

DROP FUNCTION IF EXISTS kunity.member_repay_loan_atomic(UUID, UUID, UUID, UUID, NUMERIC);

-- ===========================================================================
-- 6. Overdue sweep.
--
--    Marks past-due installments 'overdue', moves a loan with any overdue
--    installment to 'defaulted' after a grace period, and — crucially — cannot
--    be used to spam: each installment is claimed for notification by an atomic
--    UPDATE ... WHERE last_reminded_at IS NULL OR < cutoff ... RETURNING.
--
--    It does NOT send SMS. It returns the rows that need a message, and
--    app/api/cron/loan-reminders/route.ts sends them. Keeping the send out of
--    SQL means a Najiki outage cannot roll back an accounting change.
-- ===========================================================================
CREATE OR REPLACE FUNCTION kunity.run_loan_overdue_sweep(
  p_organization_id    UUID DEFAULT NULL,
  p_reminder_cutoff    TIMESTAMPTZ DEFAULT NULL,
  p_default_grace_days INTEGER DEFAULT 30,
  p_limit              INTEGER DEFAULT 500
)
RETURNS TABLE (
  installment_id  UUID,
  loan_id         UUID,
  organization_id UUID,
  member_id       UUID,
  due_date        DATE,
  total_due       NUMERIC,
  paid_total      NUMERIC,
  days_overdue    INTEGER,
  this_status     TEXT,
  reminder_kind   TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $$
DECLARE
  v_cutoff TIMESTAMPTZ := COALESCE(p_reminder_cutoff, clock_timestamp() - INTERVAL '1 day');
BEGIN
  -- Step 1: flag installments that are now past due. This is a state
  -- correction, not a notification, so it runs regardless of the cutoff.
  UPDATE kunity.loan_installments li
  SET status = 'overdue'
  FROM kunity.loans l
  WHERE li.loan_id = l.id
    AND (p_organization_id IS NULL OR l.organization_id = p_organization_id)
    AND li.status IN ('pending', 'partially_paid')
    AND li.due_date < CURRENT_DATE
    AND l.status IN ('disbursed', 'active');

  -- Step 2: claim installments that need a reminder. The RETURNING clause only
  -- yields rows this transaction managed to claim, so two concurrent sweeps
  -- cannot both notify the same installment.
  RETURN QUERY
  WITH due AS (
    -- UPDATE has no ORDER BY/LIMIT of its own, so the cap on how many rows one
    -- sweep can claim is applied here, oldest-due first.
    SELECT li.id
    FROM kunity.loan_installments li
    JOIN kunity.loans l ON l.id = li.loan_id
    WHERE (p_organization_id IS NULL OR l.organization_id = p_organization_id)
      AND l.status IN ('disbursed', 'active')
      AND li.status IN ('pending', 'partially_paid', 'overdue')
      AND li.due_date <= CURRENT_DATE + 3
      AND (li.last_reminded_at IS NULL OR li.last_reminded_at < v_cutoff)
      AND COALESCE(li.reminder_count, 0) < 10
    ORDER BY li.due_date ASC
    LIMIT GREATEST(COALESCE(p_limit, 500), 1)
    FOR UPDATE OF li
  ),
  claimed AS (
    UPDATE kunity.loan_installments li
    SET last_reminded_at = NOW(),
        reminder_count   = COALESCE(li.reminder_count, 0) + 1
    FROM kunity.loans l
    WHERE li.loan_id = l.id
      AND li.id IN (SELECT id FROM due)
    RETURNING li.*, l.organization_id AS org_id, l.member_id AS mem_id
  )
  SELECT
    c.id,
    c.loan_id,
    c.org_id,
    c.mem_id,
    c.due_date,
    c.total_due,
    COALESCE(c.paid_principal, 0) + COALESCE(c.paid_interest, 0),
    GREATEST(CURRENT_DATE - c.due_date, 0),
    c.status,
    CASE WHEN c.due_date < CURRENT_DATE THEN 'overdue' ELSE 'upcoming' END
  FROM claimed c;

  -- Step 3: default after a long grace period. Separate statement so the
  -- notification rows above reflect the state the member was told about.
  UPDATE kunity.loans l
  SET status = 'defaulted', updated_at = NOW()
  WHERE (p_organization_id IS NULL OR l.organization_id = p_organization_id)
    AND l.status IN ('disbursed', 'active')
    AND EXISTS (
      SELECT 1 FROM kunity.loan_installments li
      WHERE li.loan_id = l.id
        AND li.status = 'overdue'
        AND li.due_date < CURRENT_DATE - p_default_grace_days
    );
END;
$$;

REVOKE ALL ON FUNCTION kunity.run_loan_overdue_sweep(UUID, TIMESTAMPTZ, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.run_loan_overdue_sweep(UUID, TIMESTAMPTZ, INTEGER, INTEGER) TO service_role;

COMMIT;
