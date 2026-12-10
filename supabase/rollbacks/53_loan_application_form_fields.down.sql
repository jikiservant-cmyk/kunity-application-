-- ============================================================================
-- ROLLBACK for 53_loan_application_form_fields.sql
--
-- Removes the capture-only additions. No money function depends on any of this,
-- so dropping it cannot un-disburse, un-approve or re-price a loan.
--
-- DATA: the guarantor and collateral rows are DROPPED with the tables. If those
-- were captured from paper forms, export them first:
--
--   SELECT * FROM kunity.loan_guarantors;
--   SELECT * FROM kunity.loan_collateral;
--
-- The loan columns are dropped, which loses amount_requested/purpose/
-- source_of_repayment/decision_notes/loan_number for every loan. Export the
-- ones that matter before running this:
--
--   SELECT id, loan_number, amount_requested, principal, purpose,
--          source_of_repayment, decision_notes
--   FROM kunity.loans;
--
-- Transactional and idempotent.
--
-- WHAT THIS ROLLBACK DOES NOT revert
--
--   * Money already moved. Approving or disbursing a loan, and any repayment,
--     is ledger state; dropping these columns changes no journal entry and
--     cannot un-disburse a loan. This file never touches rows for that reason.
--   * The 'rejected' enum value added by file 52. PostgreSQL cannot remove an
--     enum label, and leaving it is harmless (see 52's rollback note).
--   * Any decision an officer recorded in decision_notes. Export it first.
--
-- It is deliberately destructive of CAPTURED FORM DATA only: guarantors,
-- collateral and the five new loan columns. Export those before running this
-- (see the SELECTs above) or the paper forms will have to be re-keyed.
-- ============================================================================

BEGIN;

DROP INDEX IF EXISTS kunity.idx_loan_collateral_loan;
DROP INDEX IF EXISTS kunity.loan_collateral_one_per_loan;
DROP TABLE IF EXISTS kunity.loan_collateral;

DROP INDEX IF EXISTS kunity.idx_loan_guarantors_member;
DROP INDEX IF EXISTS kunity.idx_loan_guarantors_loan;
DROP INDEX IF EXISTS kunity.loan_guarantors_one_per_position;
DROP TABLE IF EXISTS kunity.loan_guarantors;

DROP INDEX IF EXISTS kunity.idx_loans_org_created_at;
DROP INDEX IF EXISTS kunity.loans_org_loan_number_key;

ALTER TABLE kunity.loans DROP CONSTRAINT IF EXISTS loans_amount_requested_valid;

ALTER TABLE kunity.loans
  DROP COLUMN IF EXISTS loan_number,
  DROP COLUMN IF EXISTS decision_notes,
  DROP COLUMN IF EXISTS source_of_repayment,
  DROP COLUMN IF EXISTS purpose,
  DROP COLUMN IF EXISTS amount_requested;

COMMIT;
