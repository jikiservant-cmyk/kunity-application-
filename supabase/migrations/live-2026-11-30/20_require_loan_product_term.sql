-- Fail safely if a product-based application lacks a repayment term. This is
-- deliberately an INSERT guard: existing loans and their terms are not changed.
-- Roll out the application form and this migration together, after staging.
BEGIN;
CREATE OR REPLACE FUNCTION kunity.require_product_loan_term()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
BEGIN
  IF NEW.loan_product_id IS NOT NULL AND (NEW.term_months IS NULL OR NEW.term_months <= 0) THEN
    RAISE EXCEPTION 'Loan product has no valid repayment term; ask your SACCO to update the product'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$fn$;
REVOKE ALL ON FUNCTION kunity.require_product_loan_term() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS require_product_loan_term ON kunity.loans;
CREATE TRIGGER require_product_loan_term
BEFORE INSERT ON kunity.loans FOR EACH ROW
EXECUTE FUNCTION kunity.require_product_loan_term();
COMMIT;
