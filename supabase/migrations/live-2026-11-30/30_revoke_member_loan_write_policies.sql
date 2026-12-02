-- 30_revoke_member_loan_write_policies.sql
--
-- Completes migration 27. 27 closed the ten money tables that members could
-- write through their own JWT; four loan tables were missed because the audit
-- script that generated the list grouped by "money" keyword and loans were
-- only re-checked by hand.
--
-- These four are the same class of hole:
--
--   loans             loans_insert_own / loans_update_own / loans_delete_own
--                     -> member sets status='completed' (loan looks settled)
--                     -> or deletes the loan and its ledger history
--   loan_installments loan_installments_insert_own / _update_own / _delete_own
--                     -> member stamps paid_at = now() on any installment of
--                        their own loan; the schedule stops being evidence
--   loan_repayments   loan_repayments_insert_own / _update_own / _delete_own
--                     -> member inserts a repayment that never happened, or
--                        deletes one that did; also feeds the balance trigger
--   loan_penalties    loan_penalties_insert_own / _update_own / _delete_own
--                     -> member removes their own arrears before a credit check
--
-- Why this cannot break a feature: every legitimate write to these four tables
-- goes through SECURITY DEFINER functions called by server routes with the
-- service-role key, verified in this repository on 2026-11-30:
--   app/api/member/transactions/route.ts   -> member_apply_loan_for_product,
--                                             member_repay_loan_atomic
--                                             (client built from
--                                              SUPABASE_SERVICE_ROLE_KEY)
--   app/api/admin/loans/route.ts           -> admin_approve_loan,
--                                             disburse_loan_atomic, loans update
--   app/api/cron/*                         -> run_loan_overdue_sweep
--   app/api/payments/intent/route.ts       -> reads only
-- No 'use client' component in app/ or components/ performs any
-- insert/update/delete at all, and app/member/page.tsx is read-only.
--
-- Reads are untouched: loans_select_own, loan_installments_select_own,
-- loan_repayments_select_own, loan_penalties_select_own all stay, so the
-- member dashboard keeps rendering its loan card.
--
-- Rollback: docs/rollback/2026-11-30-member-loan-write-policies.sql

BEGIN;

DROP POLICY IF EXISTS loans_insert_own ON kunity.loans;
DROP POLICY IF EXISTS loans_update_own ON kunity.loans;
DROP POLICY IF EXISTS loans_delete_own ON kunity.loans;

DROP POLICY IF EXISTS loan_installments_insert_own ON kunity.loan_installments;
DROP POLICY IF EXISTS loan_installments_update_own ON kunity.loan_installments;
DROP POLICY IF EXISTS loan_installments_delete_own ON kunity.loan_installments;

DROP POLICY IF EXISTS loan_repayments_insert_own ON kunity.loan_repayments;
DROP POLICY IF EXISTS loan_repayments_update_own ON kunity.loan_repayments;
DROP POLICY IF EXISTS loan_repayments_delete_own ON kunity.loan_repayments;

DROP POLICY IF EXISTS loan_penalties_insert_own ON kunity.loan_penalties;
DROP POLICY IF EXISTS loan_penalties_update_own ON kunity.loan_penalties;
DROP POLICY IF EXISTS loan_penalties_delete_own ON kunity.loan_penalties;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE
  ON kunity.loans, kunity.loan_installments, kunity.loan_repayments, kunity.loan_penalties
  FROM anon, authenticated;

COMMIT;
