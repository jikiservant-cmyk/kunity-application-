-- ============================================================================
-- 54_loan_apply_form_fields.sql
--
-- Teaches kunity.member_apply_loan_for_product() to record the two loose text
-- fields a SACCO may ask for on the loan form (purpose, source of repayment),
-- and to stamp the application number.
--
-- WHY THIS IS A SEPARATE FILE FROM 53
--
--   53 only adds nullable columns and does not touch any function, so it can be
--   applied with zero behavioural risk. This file changes a money-adjacent
--   function's signature, which is a different class of change and deserves its
--   own review, its own rollback and its own deploy step.
--
-- WHAT CHANGES
--
--   New trailing parameters on member_apply_loan_for_product:
--     p_purpose             text DEFAULT NULL
--     p_source_of_repayment text DEFAULT NULL
--
--   Both are optional and NULL-able. A caller that omits them behaves exactly as
--   before. The INSERT additionally writes amount_requested (= p_amount, so the
--   original request survives a later partial approval) and loan_number.
--
-- EVERYTHING ELSE IS PRESERVED VERBATIM
--
--   The body below is migration 47's function, unchanged except for the two new
--   parameters, the two new inserted columns, and the two new result keys. In
--   particular these are untouched, because they are the money guardrails:
--
--     * kunity._assert_caller_may_act_for(p_member_id)   (first statement)
--     * the idempotency claim / complete pair
--     * amount validation: finite, > 0, at most 2 dp
--     * member FOR UPDATE + status must be 'active'
--     * product FOR SHARE + active + not deleted
--     * min_principal / max_principal bounds
--     * one-open-loan-per-member check
--     * _money_audit + _money_complete_idempotency
--
--   If any of those differed, a member could apply for a loan they should not.
--   They are copied literally.
--
-- EXACTLY ONE CALLABLE OVERLOAD
--
--   File 47 dropped the 4-arg form to avoid two bindable overloads, because a
--   named-argument caller could bind to either. Adding parameters reintroduces
--   that risk, so the superseded 5-arg form is dropped in the same transaction
--   AFTER the new one is created.
--
--   ORDER MATTERS: the app must be deployed before this file, or a request in
--   flight between the two statements could fail to resolve. Both calls are in
--   one transaction, so the window is the duration of the transaction only; the
--   app sends the new arguments unconditionally, so it works before AND after.
--
-- ROLLBACK: supabase/rollbacks/54_loan_apply_form_fields.down.sql
-- Idempotent. Transactional. Reviewed, NOT applied.
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION kunity.member_apply_loan_for_product(
  p_member_id           uuid,
  p_organization_id     uuid,
  p_product_id          uuid,
  p_amount              numeric,
  p_idempotency_key     text DEFAULT NULL,
  p_purpose             text DEFAULT NULL,
  p_source_of_repayment text DEFAULT NULL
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
  v_loan_number     text;
  v_open_count      integer;
  v_result          jsonb;
BEGIN
  -- Verify the caller before doing anything else. A mistaken EXECUTE grant must
  -- not let one member act on another's money.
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

  -- Application number, assigned once and never regenerated (the unique index
  -- from file 53 makes a retry that somehow reached here fail loudly instead of
  -- duplicating). Format: LN-<org prefix>-<sequence-ish> using the id, so two
  -- concurrent applications in one SACCO cannot collide.
  v_loan_number := 'LN-' || upper(left(replace(p_organization_id::text, '-', ''), 4))
                   || '-' || upper(left(replace(gen_random_uuid()::text, '-', ''), 8));

  INSERT INTO kunity.loans (
    organization_id, member_id, principal, amount_requested, interest_rate, term_months,
    status, created_by, loan_product_id, application_date,
    purpose, source_of_repayment, loan_number
  ) VALUES (
    p_organization_id, p_member_id, p_amount, p_amount, v_product.interest_rate, v_product.term_months,
    'pending', v_member_profile, v_product.id, CURRENT_DATE,
    NULLIF(btrim(p_purpose), ''), NULLIF(btrim(p_source_of_repayment), ''), v_loan_number
  )
  RETURNING id INTO v_loan_id;

  v_result := jsonb_build_object(
    'success', true,
    'action', 'loan_apply',
    'loan_id', v_loan_id,
    'loan_product_id', v_product.id,
    'principal', p_amount,
    'amount_requested', p_amount,
    'loan_number', v_loan_number,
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

REVOKE ALL ON FUNCTION kunity.member_apply_loan_for_product(uuid, uuid, uuid, numeric, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.member_apply_loan_for_product(uuid, uuid, uuid, numeric, text, text, text)
  TO service_role;

-- The 5-argument form is superseded. Keeping it would leave two callable
-- overloads and a named-argument caller could bind to either — the same trap
-- file 47 documented. Dropped only after the new form exists.
DROP FUNCTION IF EXISTS kunity.member_apply_loan_for_product(uuid, uuid, uuid, numeric, text);

COMMIT;
