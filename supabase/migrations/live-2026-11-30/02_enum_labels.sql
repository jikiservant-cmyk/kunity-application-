-- ============================================================================
-- LIVE APPLY PACK — file 02 of 05
--
-- Adds the two missing journal_line_type labels.
--
-- MEASURED LIVE: journal_line_type has exactly 12 labels —
--   deposit, withdrawal, loan_disbursement, repayment_principal,
--   repayment_interest, penalty, fee, share_contribution, share_withdrawal,
--   transfer, reversal, other
-- 'repayment' and 'interest' are absent, exactly as the migration folder said.
--
-- NOT IN A TRANSACTION BLOCK, on purpose: PostgreSQL will not let a newly added
-- enum label be USED in the transaction that adds it. Each statement here is
-- independently idempotent, so there is nothing to roll back.
--
-- SCOPED: kunity.journal_line_type is used only by kunity.journal_lines. No
-- other application schema references it (verified: no views outside kunity
-- reference kunity.* objects).
--
-- ROLLBACK: rollback-02.sql (documentation only — PG cannot drop an enum value)
-- ============================================================================

ALTER TYPE kunity.journal_line_type ADD VALUE IF NOT EXISTS 'repayment';
ALTER TYPE kunity.journal_line_type ADD VALUE IF NOT EXISTS 'interest';
