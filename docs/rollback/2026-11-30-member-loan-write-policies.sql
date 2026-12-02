-- Rollback for 30_revoke_member_loan_write_policies.sql
-- Definitions captured from pg_policies on 2026-11-30 (kunity schema).
-- Re-granting these restores the member-writable loan tables.

BEGIN;

GRANT INSERT, UPDATE, DELETE, TRUNCATE
  ON kunity.loans, kunity.loan_installments, kunity.loan_repayments, kunity.loan_penalties
  TO authenticated;

CREATE POLICY loans_insert_own ON kunity.loans
  FOR INSERT TO authenticated WITH CHECK (member_id = auth.uid());
CREATE POLICY loans_update_own ON kunity.loans
  FOR UPDATE TO authenticated USING (member_id = auth.uid()) WITH CHECK (member_id = auth.uid());
CREATE POLICY loans_delete_own ON kunity.loans
  FOR DELETE TO authenticated USING (member_id = auth.uid());

CREATE POLICY loan_installments_insert_own ON kunity.loan_installments
  FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM kunity.loans l WHERE l.id = loan_installments.loan_id AND l.member_id = auth.uid()));
CREATE POLICY loan_installments_update_own ON kunity.loan_installments
  FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM kunity.loans l WHERE l.id = loan_installments.loan_id AND l.member_id = auth.uid()))
  WITH CHECK (EXISTS (SELECT 1 FROM kunity.loans l WHERE l.id = loan_installments.loan_id AND l.member_id = auth.uid()));
CREATE POLICY loan_installments_delete_own ON kunity.loan_installments
  FOR DELETE TO authenticated
  USING (EXISTS (SELECT 1 FROM kunity.loans l WHERE l.id = loan_installments.loan_id AND l.member_id = auth.uid()));

CREATE POLICY loan_repayments_insert_own ON kunity.loan_repayments
  FOR INSERT TO authenticated WITH CHECK (member_id = auth.uid());
CREATE POLICY loan_repayments_update_own ON kunity.loan_repayments
  FOR UPDATE TO authenticated USING (member_id = auth.uid()) WITH CHECK (member_id = auth.uid());
CREATE POLICY loan_repayments_delete_own ON kunity.loan_repayments
  FOR DELETE TO authenticated USING (member_id = auth.uid());

CREATE POLICY loan_penalties_insert_own ON kunity.loan_penalties
  FOR INSERT TO authenticated WITH CHECK (member_id = auth.uid());
CREATE POLICY loan_penalties_update_own ON kunity.loan_penalties
  FOR UPDATE TO authenticated USING (member_id = auth.uid()) WITH CHECK (member_id = auth.uid());
CREATE POLICY loan_penalties_delete_own ON kunity.loan_penalties
  FOR DELETE TO authenticated USING (member_id = auth.uid());

COMMIT;
