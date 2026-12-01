-- ============================================================================
-- ROLLBACK for live-2026-11-30/05_loan_lifecycle.sql
--
-- Order matters: 05, 04, 03, 01. (02 cannot be reversed — see rollback-02.sql.)
--
-- WHAT THIS RESTORES
--   The ORIGINAL 4-argument kunity.member_apply_loan_for_product body, verbatim
--   from migration 29, because that is what is deployed today and what the live
--   client calls. Everything this file created is dropped.
--
-- WHAT THIS DOES **NOT** REVERT — read before running
--   * Money already moved stays moved. Loans already disbursed stay disbursed.
--   * Loans left in status 'disbursed' / 'active' / 'defaulted' will NOT be
--     understood by the restored legacy code, which only knows
--     pending/approved/completed. Reconcile BEFORE rolling back:
--       SELECT id, status, principal, disbursement_date
--         FROM kunity.loans
--        WHERE status IN ('disbursed','active','defaulted','completed');
--   * loan_installments rows created by this round stay. The legacy code never
--     read them, so they are inert, but they are not deleted.
--   * audit_events rows stay. Audit history is append-only.
--
-- Transactional. Touches only kunity functions. Drops no table, deletes no row.
-- ============================================================================

BEGIN;

DROP FUNCTION IF EXISTS kunity.run_loan_overdue_sweep(UUID, TIMESTAMPTZ, INTEGER, INTEGER);
DROP FUNCTION IF EXISTS kunity.member_repay_loan_atomic(UUID, UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT);
DROP FUNCTION IF EXISTS kunity.disburse_loan_atomic(UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT);
DROP FUNCTION IF EXISTS kunity._loan_build_schedule(UUID, NUMERIC, NUMERIC, INTEGER, TEXT, DATE);
DROP FUNCTION IF EXISTS kunity.admin_approve_loan(UUID, UUID, UUID, INET, TEXT);

-- Drop the 5-argument form; keep the 4-argument signature alive and restore it.
DROP FUNCTION IF EXISTS kunity.member_apply_loan_for_product(UUID, UUID, UUID, NUMERIC, TEXT);

CREATE OR REPLACE FUNCTION kunity.member_apply_loan_for_product(
  p_member_id uuid,
  p_organization_id uuid,
  p_product_id uuid,
  p_amount numeric
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $function$
DECLARE
  v_member_status text;
  v_member_profile_id uuid;
  v_product kunity.loan_products%ROWTYPE;
  v_loan_id uuid;
BEGIN
  IF p_amount IS NULL
     OR p_amount <= 0
     OR p_amount::text IN ('NaN', 'Infinity', '-Infinity') THEN
    RAISE EXCEPTION 'Loan amount must be a finite number greater than zero';
  END IF;

  SELECT m.status, m.profile_id
  INTO v_member_status, v_member_profile_id
  FROM kunity.members m
  WHERE m.id = p_member_id
    AND m.organization_id = p_organization_id
    AND m.deleted_at IS NULL
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Member not found in this organization';
  END IF;

  IF v_member_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'Membership is not active (status: %)', v_member_status;
  END IF;

  SELECT lp.*
  INTO v_product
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
    RAISE EXCEPTION 'Loan amount must be at least % for this product', COALESCE(v_product.min_principal, 0);
  END IF;

  IF v_product.max_principal IS NOT NULL AND p_amount > v_product.max_principal THEN
    RAISE EXCEPTION 'Loan amount must be at most % for this product', v_product.max_principal;
  END IF;

  INSERT INTO kunity.loans (
    organization_id, member_id, principal, interest_rate, term_months,
    status, created_by, loan_product_id
  )
  VALUES (
    p_organization_id, p_member_id, p_amount, v_product.interest_rate, v_product.term_months,
    'pending', v_member_profile_id, v_product.id
  )
  RETURNING id INTO v_loan_id;

  RETURN jsonb_build_object(
    'success', true,
    'loan_id', v_loan_id,
    'loan_product_id', v_product.id,
    'interest_rate', v_product.interest_rate,
    'term_months', v_product.term_months
  );
END;
$function$;

REVOKE ALL ON FUNCTION kunity.member_apply_loan_for_product(uuid, uuid, uuid, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.member_apply_loan_for_product(uuid, uuid, uuid, numeric) TO service_role;

COMMIT;
