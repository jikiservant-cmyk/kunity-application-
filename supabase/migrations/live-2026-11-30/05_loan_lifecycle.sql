-- ============================================================================
-- LIVE APPLY PACK — file 05 of 05
--
-- The loan lifecycle: apply -> approve -> disburse -> active -> completed,
-- with a real repayment schedule, correct principal/interest allocation, and an
-- overdue sweep that cannot spam.
--
-- CORRECTNESS NOTES AGAINST LIVE (measured, not assumed):
--
--   * loan_installments.total_due is GENERATED ALWAYS (attgenerated='s').
--     It must NEVER be written. Verified live.
--   * loan_repayments.total_paid is GENERATED ALWAYS. It must NEVER be written.
--     Verified live (attgenerated='s'). The previous committed migration 47 did
--     not write it; this file also does not.
--   * loan_installments.status CHECK allows exactly:
--       pending, paid, overdue, partially_paid
--     The status strings used below are drawn from that list.
--   * loans.status is the kunity.loan_status enum and already contains
--     disbursed / active / completed / defaulted. No enum change needed.
--   * loans has updated_at and created_at live.
--   * loan_products has interest_rate, min_principal, max_principal,
--     term_months, is_active, deleted_at — all used below exist.
--   * kunity.member_apply_loan_for_product(uuid,uuid,uuid,numeric) ALREADY
--     EXISTS LIVE and the currently-deployed app calls THAT signature.
--
-- COMPATIBILITY DECISION — IMPORTANT:
--   I do NOT drop the existing 4-argument member_apply_loan_for_product.
--   Dropping it would break the app that is deployed right now, the moment this
--   migration commits, before any redeploy. Instead:
--     - the 5-argument version below holds the real logic;
--     - the 4-argument version is REDEFINED as a thin wrapper that derives a
--       replay-safe key and delegates. So the old call site keeps working, gets
--       the new guards, and cannot silently bypass them.
--   This is the opposite of what committed migration 47 does (it drops the old
--   signature). On a live database with a live client, keeping the wrapper is
--   the safe choice; the overload-bypass risk is closed instead by making the
--   old signature delegate rather than duplicate.
--
-- ROLLBACK: rollback-05.sql  (drops the NEW functions, restores the ORIGINAL
--           4-argument body verbatim, and leaves data untouched)
-- ============================================================================

BEGIN;

-- ===========================================================================
-- 1. Apply (5-arg, authoritative).
-- ===========================================================================
-- NOTE: p_idempotency_key has NO DEFAULT, and that is essential.
--
--   The 4-argument signature exists live and is called by the deployed app. If
--   this 5-argument version also had a DEFAULT on its last parameter, then a
--   4-argument call would match BOTH functions and PostgreSQL would refuse with
--   "function ... is not unique" (42725) — breaking the live client and making
--   the wrapper below unusable. Found by test/live-pack-verify.mjs before this
--   file was applied anywhere.
CREATE OR REPLACE FUNCTION kunity.member_apply_loan_for_product(
  p_member_id       uuid,
  p_organization_id uuid,
  p_product_id      uuid,
  p_amount          numeric,
  p_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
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
    p_organization_id, p_member_id, 'loan_apply', p_idempotency_key,
    jsonb_build_object('amount', p_amount, 'product_id', p_product_id)
  );
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;

  -- FOR NO KEY UPDATE, never FOR UPDATE. Eleven FK references point at
  -- kunity.members and every insert into any of them takes a KEY SHARE lock,
  -- which conflicts with FOR UPDATE. Holding FOR UPDATE here would block the
  -- deposit webhook and deadlock against a concurrent withdrawal.
  SELECT m.status, m.profile_id
  INTO v_member_status, v_member_profile
  FROM kunity.members m
  WHERE m.id = p_member_id
    AND m.organization_id = p_organization_id
    AND m.deleted_at IS NULL
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Member not found in this organization' USING ERRCODE = '42501';
  END IF;

  IF v_member_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'Membership is not active (status: %)', v_member_status
      USING ERRCODE = '42501';
  END IF;

  -- FK-safe: kunity.profiles is empty live; never write a dangling created_by.
  v_actor := kunity._profile_or_null(v_member_profile);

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

  -- One open loan per member per organization. The member row is locked above,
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
    'pending', v_actor, v_product.id, CURRENT_DATE
  )
  RETURNING id INTO v_loan_id;

  v_result := jsonb_build_object(
    'success', true, 'action', 'loan_apply', 'loan_id', v_loan_id,
    'loan_product_id', v_product.id, 'principal', p_amount,
    'interest_rate', v_product.interest_rate, 'term_months', v_product.term_months,
    'status', 'pending', 'idempotency_key', p_idempotency_key, 'member_id', p_member_id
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
$fn$;

-- ===========================================================================
-- 2. Legacy 4-argument signature — KEPT, and REDEFINED as a delegating wrapper.
--
--    The deployed application calls this. It must keep working and must not be
--    able to skip the guards. The derived key makes a double-submit inside the
--    same minute a replay rather than a second loan.
-- ===========================================================================
CREATE OR REPLACE FUNCTION kunity.member_apply_loan_for_product(
  p_member_id       uuid,
  p_organization_id uuid,
  p_product_id      uuid,
  p_amount          numeric
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
DECLARE
  v_key text;
BEGIN
  -- Deterministic per (member, product, amount, minute): a retry within the
  -- minute is a replay; a genuine second application later is a new key.
  v_key := 'legacy_' || md5(
    p_member_id::text || '|' || p_product_id::text || '|' ||
    COALESCE(p_amount, 0)::text || '|' ||
    date_trunc('minute', clock_timestamp())::text
  );

  RETURN kunity.member_apply_loan_for_product(
    p_member_id, p_organization_id, p_product_id, p_amount, v_key
  );
END;
$fn$;

REVOKE ALL ON FUNCTION kunity.member_apply_loan_for_product(uuid, uuid, uuid, numeric)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.member_apply_loan_for_product(uuid, uuid, uuid, numeric)
  TO service_role;

REVOKE ALL ON FUNCTION kunity.member_apply_loan_for_product(uuid, uuid, uuid, numeric, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.member_apply_loan_for_product(uuid, uuid, uuid, numeric, text)
  TO service_role;

-- ===========================================================================
-- 3. Approve. No money moves.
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
AS $fn$
DECLARE
  v_loan   kunity.loans%ROWTYPE;
  v_result jsonb;
  v_actor  uuid;
BEGIN
  -- FK-safe: loans.approved_by and audit_events.actor_id both reference
  -- kunity.profiles, which has no rows live. Collapse to NULL (both columns
  -- are nullable) instead of aborting the approval with 23503.
  v_actor := kunity._profile_or_null(p_actor_id);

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
      approved_by = v_actor, updated_at = NOW()
  WHERE id = p_loan_id;

  v_result := jsonb_build_object(
    'success', true, 'action', 'loan_approve', 'loan_id', p_loan_id,
    'status', 'approved', 'member_id', v_loan.member_id
  );

  PERFORM kunity._money_audit(
    p_organization_id, v_actor, 'loan.approved', 'loan', p_loan_id,
    'Loan approved for ' || v_loan.principal::text || ' UGX', v_result, p_ip_address, p_user_agent
  );

  RETURN v_result;
END;
$fn$;

REVOKE ALL ON FUNCTION kunity.admin_approve_loan(uuid, uuid, uuid, inet, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.admin_approve_loan(uuid, uuid, uuid, inet, text) TO service_role;

-- ===========================================================================
-- 4. Schedule builder.
--
--    FLAT interest: total = principal + principal*rate/100, spread evenly.
--    This matches the formula the existing repayment logic enforced.
--    total_due is GENERATED, so only principal_due/interest_due are written.
--    The final instalment absorbs rounding so the schedule sums EXACTLY.
-- ===========================================================================
CREATE OR REPLACE FUNCTION kunity._loan_build_schedule(
  p_loan_id       uuid,
  p_principal     numeric,
  p_interest_rate numeric,
  p_term_months   integer,
  p_frequency     text,
  p_start_date    date
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
DECLARE
  v_existing       integer;
  v_periods        integer;
  v_total_interest numeric;
  v_principal_each numeric;
  v_interest_each  numeric;
  v_i              integer;
  v_due            date;
  v_this_principal numeric;
  v_this_interest  numeric;
  v_p_so_far       numeric := 0;
  v_i_so_far       numeric := 0;
BEGIN
  -- Validation FIRST, then the duplicate check. The duplicate check used to run
  -- against an empty table and pass, and term_months <= 0 only failed after it,
  -- so a bad term looked like a duplicate-schedule error. The bug was never
  -- reachable (disbursement runs both inside one transaction), but the ordering
  -- is what makes it unreachable by construction rather than by luck.
  IF p_term_months IS NULL OR p_term_months <= 0 THEN
    RAISE EXCEPTION 'Loan has no valid term_months; cannot build a repayment schedule'
      USING ERRCODE = '22023';
  END IF;

  IF p_principal IS NULL OR p_principal <= 0 THEN
    RAISE EXCEPTION 'Loan has no valid principal; cannot build a repayment schedule'
      USING ERRCODE = '22023';
  END IF;

  SELECT COUNT(*) INTO v_existing FROM kunity.loan_installments WHERE loan_id = p_loan_id;
  IF v_existing > 0 THEN
    RAISE EXCEPTION 'A repayment schedule already exists for loan %', p_loan_id
      USING ERRCODE = '23505';
  END IF;

  IF p_frequency = 'weekly' THEN
    v_periods := GREATEST(1, CEIL(p_term_months * 4)::integer);
  ELSE
    v_periods := p_term_months;
  END IF;

  v_total_interest := round(p_principal * COALESCE(p_interest_rate, 0) / 100, 2);
  v_principal_each := round(p_principal / v_periods, 2);
  v_interest_each  := round(v_total_interest / v_periods, 2);

  FOR v_i IN 1..v_periods LOOP
    IF p_frequency = 'weekly' THEN
      v_due := p_start_date + (v_i * 7);
    ELSE
      v_due := (p_start_date + (v_i || ' month')::interval)::date;
    END IF;

    IF v_i = v_periods THEN
      v_this_principal := p_principal - v_p_so_far;
      v_this_interest  := v_total_interest - v_i_so_far;
    ELSE
      v_this_principal := v_principal_each;
      v_this_interest  := v_interest_each;
    END IF;

    INSERT INTO kunity.loan_installments (
      loan_id, due_date, principal_due, interest_due, paid_principal, paid_interest, status
    ) VALUES (
      p_loan_id, v_due, v_this_principal, v_this_interest, 0, 0, 'pending'
    );

    v_p_so_far := v_p_so_far + v_this_principal;
    v_i_so_far := v_i_so_far + v_this_interest;
  END LOOP;

  RETURN v_periods;
END;
$fn$;

REVOKE ALL ON FUNCTION kunity._loan_build_schedule(uuid, numeric, numeric, integer, text, date)
  FROM PUBLIC, anon, authenticated;

-- ===========================================================================
-- 5. Disburse. approved -> disbursed. Money moves here.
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
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
DECLARE
  v_replay      JSONB;
  v_loan        kunity.loans%ROWTYPE;
  v_account     RECORD;
  v_receivable  UUID;
  v_entry_id    UUID;
  v_new_balance NUMERIC;
  v_periods     INTEGER;
  v_start       DATE;
  v_result      JSONB;
  v_actor       UUID;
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
    p_organization_id, p_member_id, 'disburse', p_idempotency_key,
    jsonb_build_object('amount', p_disbursement_amount, 'loan_id', p_loan_id)
  );
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;

  -- FK-safe: journal_entries.created_by, loans.disbursed_by and
  -- audit_events.actor_id all reference kunity.profiles, which is empty live.
  v_actor := kunity._profile_or_null(p_actor_id);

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

  IF v_loan.status IN ('disbursed', 'active', 'completed') THEN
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

  -- Member wallet: prefer the member_savings-linked account, else the oldest.
  SELECT a.id, a.cached_balance, a.is_active, a.currency
  INTO v_account
  FROM kunity.accounts a
  WHERE a.id = COALESCE(
      (SELECT ms.account_id FROM kunity.member_savings ms
        WHERE ms.member_id = p_member_id
          AND ms.organization_id = p_organization_id
          AND ms.deleted_at IS NULL
          AND ms.account_id IS NOT NULL
          AND ms.status = 'active'
        ORDER BY ms.created_at ASC LIMIT 1),
      (SELECT a2.id FROM kunity.accounts a2
        WHERE a2.member_id = p_member_id
          AND a2.organization_id = p_organization_id
          AND a2.deleted_at IS NULL
        ORDER BY a2.is_active DESC, a2.created_at ASC LIMIT 1))
    AND a.member_id = p_member_id
    AND a.organization_id = p_organization_id
    AND a.deleted_at IS NULL
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Member wallet account not found in this organization';
  END IF;

  IF v_account.is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'Member wallet account is not active';
  END IF;

  -- Exact code only. WAS: p_pattern => '%LOAN%', which matches ANY account
  -- whose code or name contains "loan" -- a member-facing loan-interest expense
  -- account, a "Loan Fees" income account, anything. The receivable leg is the
  -- asset side of every disbursement; posting it to the wrong account silently
  -- corrupts the balance sheet. Provisioning stays on for asset accounts so a
  -- fresh SACCO is not blocked, but it always creates the exact code SYS-LOANS,
  -- never a guess.
  v_receivable := kunity._org_system_account(
    p_organization_id, 'SYS-LOANS', 'Loan Receivable', 'asset',
    p_deprecated_pattern => NULL, p_allow_provision => true, p_allow_fuzzy => false
  );
  IF v_receivable IS NULL THEN
    RAISE EXCEPTION 'Missing loan receivable account SYS-LOANS for organization %', p_organization_id;
  END IF;

  -- Schedule first: if it fails, the loan is still 'approved' and no money moved.
  v_start := CURRENT_DATE;
  v_periods := kunity._loan_build_schedule(
    p_loan_id, v_loan.principal, v_loan.interest_rate, v_loan.term_months,
    COALESCE(v_loan.repayment_frequency, 'monthly'), v_start
  );

  v_new_balance := COALESCE(v_account.cached_balance, 0) + p_disbursement_amount;

  -- In-statement arithmetic, not an absolute write. `SET cached_balance =
  -- v_new_balance` trusts a value read earlier and silently overwrites anything
  -- another transaction wrote in between. Same defect class as the withdrawal
  -- float fix.
  UPDATE kunity.accounts
  SET cached_balance = cached_balance + p_disbursement_amount, updated_at = NOW()
  WHERE id = v_account.id;

  INSERT INTO kunity.journal_entries (
    organization_id, reference, description, source_module, created_by, created_at, updated_at
  ) VALUES (
    p_organization_id,
    'LD-' || left(gen_random_uuid()::text, 8),
    'Loan disbursement (loan ' || left(p_loan_id::text, 8) || ')',
    'loan_disbursement', v_actor, NOW(), NOW()
  )
  RETURNING id INTO v_entry_id;

  INSERT INTO kunity.journal_lines (
    journal_entry_id, account_id, member_id, line_type, debit, credit, loan_id, description, created_at, updated_at
  ) VALUES (
    v_entry_id, v_receivable, NULL, 'loan_disbursement',
    p_disbursement_amount, 0, p_loan_id, 'Loan receivable created', NOW(), NOW()
  );

  INSERT INTO kunity.journal_lines (
    journal_entry_id, account_id, member_id, line_type, debit, credit, loan_id, description, created_at, updated_at
  ) VALUES (
    v_entry_id, v_account.id, p_member_id, 'loan_disbursement',
    0, p_disbursement_amount, p_loan_id, 'Loan proceeds credited to member', NOW(), NOW()
  );

  UPDATE kunity.loans
  SET status = 'disbursed',
      disbursement_date = v_start,
      disbursed_by = v_actor,
      expected_end_date = (v_start + (v_loan.term_months || ' month')::interval)::date,
      updated_at = NOW()
  WHERE id = p_loan_id;

  v_result := jsonb_build_object(
    'success', true, 'action', 'disburse', 'loan_id', p_loan_id,
    'account_id', v_account.id, 'amount', p_disbursement_amount,
    'new_balance', v_new_balance, 'journal_entry_id', v_entry_id,
    'installments', v_periods, 'status', 'disbursed',
    'idempotency_key', p_idempotency_key, 'member_id', p_member_id
  );

  PERFORM kunity._money_audit(
    p_organization_id, v_actor, 'money.loan_disbursement', 'loan', p_loan_id,
    'Loan disbursed: ' || p_disbursement_amount::text || ' UGX to account ' || left(v_account.id::text, 8),
    v_result, p_ip_address, p_user_agent
  );

  PERFORM kunity._money_complete_idempotency(
    p_organization_id, 'disburse', p_idempotency_key, v_result
  );

  RETURN v_result;
END;
$fn$;

REVOKE ALL ON FUNCTION kunity.disburse_loan_atomic(UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.disburse_loan_atomic(UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT)
  TO service_role;

-- ===========================================================================
-- 6. Repayment. Allocation driven by the schedule, oldest due first,
--    interest before principal within each instalment.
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
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
DECLARE
  v_replay        JSONB;
  v_member        RECORD;
  v_account       RECORD;
  v_loan          kunity.loans%ROWTYPE;
  v_entry_id      UUID;
  v_inst          RECORD;
  v_remaining     NUMERIC := 0;
  v_to_principal  NUMERIC := 0;
  v_to_interest   NUMERIC := 0;
  v_pay_interest  NUMERIC;
  v_pay_principal NUMERIC;
  v_new_balance   NUMERIC;
  v_receivable    UUID;
  v_interest_acc  UUID;
  v_outstanding   NUMERIC;
  v_all_paid      BOOLEAN;
  v_actor         UUID;
  v_result        JSONB;
BEGIN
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
    p_organization_id, p_member_id, 'repay', p_idempotency_key,
    jsonb_build_object('amount', p_amount, 'account_id', p_account_id, 'loan_id', p_loan_id)
  );
  IF v_replay IS NOT NULL THEN
    RETURN v_replay;
  END IF;

  -- Lock order, and every money RPC must follow it:
  --   members -> accounts -> loans -> loan_installments
  -- FOR NO KEY UPDATE on members and accounts because both are FK parents
  -- (members: 11 refs, accounts: 4 refs). FOR UPDATE conflicted with the
  -- KEY SHARE those inserts take, which is a deadlock against the deposit
  -- webhook, not a theoretical risk.
  SELECT m.id, m.status, m.profile_id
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
    RAISE EXCEPTION 'Membership is not active (status: %)', v_member.status
      USING ERRCODE = '42501';
  END IF;

  v_actor := kunity._profile_or_null(COALESCE(p_actor_id, v_member.profile_id));

  SELECT a.id, a.cached_balance, a.is_active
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

  IF v_loan.status NOT IN ('disbursed', 'active') THEN
    RAISE EXCEPTION 'Loan is not in a repayable state (status: %)', v_loan.status
      USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(SUM(GREATEST(principal_due - COALESCE(paid_principal, 0), 0)
                    + GREATEST(interest_due  - COALESCE(paid_interest,  0), 0)), 0)
  INTO v_outstanding
  FROM kunity.loan_installments
  WHERE loan_id = p_loan_id;

  IF p_amount > v_outstanding + 0.000001 THEN
    RAISE EXCEPTION 'Amount exceeds the remaining loan balance of %', round(v_outstanding, 2)
      USING ERRCODE = '22023';
  END IF;

  IF COALESCE(v_account.cached_balance, 0) < p_amount THEN
    RAISE EXCEPTION 'Insufficient funds' USING ERRCODE = '22023';
  END IF;

  v_remaining := p_amount;

  FOR v_inst IN
    SELECT * FROM kunity.loan_installments
    WHERE loan_id = p_loan_id AND status <> 'paid'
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

  -- Exact code only -- see disburse_loan_atomic for why '%LOAN%' was removed.
  v_receivable := kunity._org_system_account(
    p_organization_id, 'SYS-LOANS', 'Loan Receivable', 'asset',
    p_deprecated_pattern => NULL, p_allow_provision => true, p_allow_fuzzy => false
  );
  IF v_receivable IS NULL THEN
    RAISE EXCEPTION 'Missing loan receivable account SYS-LOANS for organization %', p_organization_id;
  END IF;

  v_new_balance := COALESCE(v_account.cached_balance, 0) - p_amount;

  -- Subtract in the statement and put the guard in the WHERE, so a concurrent
  -- debit cannot be lost and cannot overdraw. The pre-check above gives the
  -- friendly message; this is the one that actually holds under concurrency.
  UPDATE kunity.accounts
  SET cached_balance = cached_balance - p_amount, updated_at = NOW()
  WHERE id = p_account_id AND cached_balance >= p_amount;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Insufficient funds' USING ERRCODE = '22023';
  END IF;

  INSERT INTO kunity.journal_entries (
    organization_id, reference, description, source_module, created_by, created_at, updated_at
  ) VALUES (
    p_organization_id,
    'RP-' || left(gen_random_uuid()::text, 8),
    'Loan repayment (loan ' || left(p_loan_id::text, 8) || ')',
    'loan_repayment', v_actor, NOW(), NOW()
  )
  RETURNING id INTO v_entry_id;

  INSERT INTO kunity.journal_lines (
    journal_entry_id, account_id, member_id, line_type, debit, credit, loan_id, description, created_at, updated_at
  ) VALUES (
    v_entry_id, p_account_id, p_member_id, 'repayment_principal',
    p_amount, 0, p_loan_id, 'Member loan repayment', NOW(), NOW()
  );

  IF v_to_principal > 0 THEN
    INSERT INTO kunity.journal_lines (
      journal_entry_id, account_id, member_id, line_type, debit, credit, loan_id, description, created_at, updated_at
    ) VALUES (
      v_entry_id, v_receivable, NULL, 'repayment_principal',
      0, v_to_principal, p_loan_id, 'Loan receivable settled', NOW(), NOW()
    );
  END IF;

  IF v_to_interest > 0 THEN
    -- Exact code, and NO provisioning. An auto-created income account has no
    -- rate and no owner: revenue would land somewhere nobody configured and
    -- nobody could reconcile. _org_system_account now refuses to create an
    -- income account at all, so this either finds SYS-INTEREST or fails loudly.
    v_interest_acc := kunity._org_system_account(
      p_organization_id, 'SYS-INTEREST', 'Interest Income', 'income',
      p_deprecated_pattern => NULL, p_allow_provision => false, p_allow_fuzzy => false
    );
    IF v_interest_acc IS NULL THEN
      RAISE EXCEPTION
        'Missing interest income account SYS-INTEREST for organization %; create it in the chart of accounts before taking repayments with an interest component',
        p_organization_id USING ERRCODE = '22023';
    END IF;

    INSERT INTO kunity.journal_lines (
      journal_entry_id, account_id, member_id, line_type, debit, credit, loan_id, description, created_at, updated_at
    ) VALUES (
      v_entry_id, v_interest_acc, NULL, 'repayment_interest',
      0, v_to_interest, p_loan_id, 'Loan interest earned', NOW(), NOW()
    );
  END IF;

  -- total_paid is GENERATED live — deliberately not written.
  INSERT INTO kunity.loan_repayments (
    organization_id, loan_id, journal_entry_id, member_id,
    principal_paid, interest_paid, penalty_paid,
    repayment_date, created_by, created_at
  ) VALUES (
    p_organization_id, p_loan_id, v_entry_id, p_member_id,
    v_to_principal, v_to_interest, 0,
    CURRENT_DATE, v_actor, NOW()
  );

  SELECT NOT EXISTS (
    SELECT 1 FROM kunity.loan_installments WHERE loan_id = p_loan_id AND status <> 'paid'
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

  v_result := jsonb_build_object(
    'success', true, 'action', 'repay', 'loan_id', p_loan_id,
    'account_id', p_account_id, 'amount', p_amount,
    'principal_paid', v_to_principal, 'interest_paid', v_to_interest,
    'new_balance', v_new_balance, 'journal_entry_id', v_entry_id,
    'loan_completed', v_all_paid, 'idempotency_key', p_idempotency_key,
    'member_id', p_member_id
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
$fn$;

REVOKE ALL ON FUNCTION kunity.member_repay_loan_atomic(UUID, UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.member_repay_loan_atomic(UUID, UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT)
  TO service_role;

-- ===========================================================================
-- 7. Overdue sweep + reminder claim.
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
AS $fn$
DECLARE
  v_cutoff TIMESTAMPTZ := COALESCE(p_reminder_cutoff, clock_timestamp() - INTERVAL '1 day');
BEGIN
  -- 1. Flag past-due instalments. State correction, not a notification.
  UPDATE kunity.loan_installments li
  SET status = 'overdue'
  FROM kunity.loans l
  WHERE li.loan_id = l.id
    AND (p_organization_id IS NULL OR l.organization_id = p_organization_id)
    AND li.status IN ('pending', 'partially_paid')
    AND li.due_date < CURRENT_DATE
    AND l.status IN ('disbursed', 'active');

  -- 2. Claim instalments needing a reminder. RETURNING yields only rows this
  --    transaction claimed, so concurrent sweeps cannot double-notify.
  RETURN QUERY
  WITH due AS (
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
    c.id, c.loan_id, c.org_id, c.mem_id, c.due_date, c.total_due,
    COALESCE(c.paid_principal, 0) + COALESCE(c.paid_interest, 0),
    GREATEST(CURRENT_DATE - c.due_date, 0),
    c.status,
    CASE WHEN c.due_date < CURRENT_DATE THEN 'overdue' ELSE 'upcoming' END
  FROM claimed c;

  -- 3. Default after the grace period.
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
$fn$;

REVOKE ALL ON FUNCTION kunity.run_loan_overdue_sweep(UUID, TIMESTAMPTZ, INTEGER, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.run_loan_overdue_sweep(UUID, TIMESTAMPTZ, INTEGER, INTEGER)
  TO service_role;

COMMIT;
