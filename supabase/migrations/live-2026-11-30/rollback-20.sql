-- Roll back only the new product-loan insertion guard; does not alter loans.
BEGIN;
DROP TRIGGER IF EXISTS require_product_loan_term ON kunity.loans;
DROP FUNCTION IF EXISTS kunity.require_product_loan_term();
COMMIT;
