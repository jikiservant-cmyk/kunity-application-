-- ============================================================================
-- ROLLBACK for 54_loan_apply_form_fields.sql
--
-- Restores the 5-argument member_apply_loan_for_product exactly as file 47 left
-- it, and drops the 7-argument form. The body restored here is byte-identical to
-- 47's, so the money guardrails (caller guard, idempotency, amount validation,
-- member/product locks, open-loan check) come back with it.
--
-- WHAT THIS ROLLBACK DOES NOT revert
--
--   * Loans already created with a loan_number, amount_requested, purpose or
--     source_of_repayment keep those values. They are ordinary column data from
--     file 53; dropping the function does not and should not erase them.
--   * Guarantors and collateral captured by the application layer. Those tables
--     are removed only by 53's rollback, not this one.
--   * The 'rejected' enum label from file 52.
--
-- ORDER: deploy the older application code first, or a request arriving between
-- the two statements below will not resolve. Both statements are in one
-- transaction, so the window is the duration of the transaction.
--
-- Transactional and idempotent.
-- ============================================================================

BEGIN;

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

DROP FUNCTION IF EXISTS kunity.member_apply_loan_for_product(uuid, uuid, uuid, numeric, text, text, text);

COMMIT;
