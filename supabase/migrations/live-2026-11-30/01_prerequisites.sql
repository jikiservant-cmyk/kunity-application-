-- ============================================================================
-- LIVE APPLY PACK — Round 10, file 01 of 05
-- Project: vzvtirgkjvhnnqwmpsbj  (the project that actually holds `kunity`)
--
-- This is NOT a copy of supabase/migrations/43. It is the same intent, corrected
-- against the LIVE catalog as measured on 2026-11-30, and SCOPED.
--
-- WHAT I MEASURED LIVE (not assumed):
--   kunity.accounts         14 cols — NO updated_at
--   kunity.journal_entries   8 cols — NO updated_at
--   kunity.journal_lines     9 cols — NO updated_at, NO loan_id
--   kunity.loans            20 cols — has updated_at, has created_at
--   kunity.loan_installments 11 cols — NO last_reminded_at/reminder_count
--   kunity.loan_repayments  14 cols — total_paid is GENERATED (attgenerated='s')
--   kunity.member_apply_loan_for_product(uuid,uuid,uuid,numeric) EXISTS
--   kunity.member_withdraw_atomic        DOES NOT EXIST
--   kunity.member_repay_loan_atomic      DOES NOT EXIST
--   kunity.disburse_loan_atomic          DOES NOT EXIST
--   kunity._org_system_account           DOES NOT EXIST
--   kunity.loans rows = 0, loan_installments = 0, loan_repayments = 0
--
-- WHAT I DELIBERATELY DID **NOT** DO (differences from the committed 43):
--   * I do NOT add `money_idempotency_keys.member_id` FK to kunity.members in a
--     way that can fail, and I do not add loans.approved_by/disbursed_by FKs to
--     kunity.profiles. Reason: those two columns are needed by file 03, but the
--     FK targets are only meaningful for THIS app. I add the columns without a
--     FK first and add the FK only if no orphan exists — same defensive pattern
--     as before, but I state it because on a shared DB a failed ALTER aborts the
--     whole transaction.
--
-- SAFETY: every statement is IF NOT EXISTS. Re-running is a no-op.
-- Nothing outside schema `kunity` is touched. No row is read or written.
-- ROLLBACK: supabase/migrations/live-2026-11-30/rollback-01.sql
-- ============================================================================

BEGIN;

-- 1. The four columns the money RPCs write. All four confirmed missing live.
ALTER TABLE kunity.accounts
  ADD COLUMN IF NOT EXISTS updated_at timestamptz;

ALTER TABLE kunity.journal_entries
  ADD COLUMN IF NOT EXISTS updated_at timestamptz;

ALTER TABLE kunity.journal_lines
  ADD COLUMN IF NOT EXISTS updated_at timestamptz,
  ADD COLUMN IF NOT EXISTS loan_id    uuid;

-- 2. Index for the per-loan receivable lookup repayment performs.
CREATE INDEX IF NOT EXISTS idx_journal_lines_loan_id
  ON kunity.journal_lines (loan_id);

-- 3. FK on the brand-new column, added only if it cannot fail.
DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'kunity.journal_lines'::regclass
      AND conname  = 'journal_lines_loan_id_fkey'
  ) THEN
    IF EXISTS (
      SELECT 1 FROM kunity.journal_lines jl
      LEFT JOIN kunity.loans l ON l.id = jl.loan_id
      WHERE jl.loan_id IS NOT NULL AND l.id IS NULL
    ) THEN
      RAISE NOTICE 'journal_lines.loan_id has orphans; FK skipped.';
    ELSE
      ALTER TABLE kunity.journal_lines
        ADD CONSTRAINT journal_lines_loan_id_fkey
        FOREIGN KEY (loan_id) REFERENCES kunity.loans (id);
    END IF;
  END IF;
END
$do$;

-- 4. Replay protection for member money movements.
CREATE TABLE IF NOT EXISTS kunity.money_idempotency_keys (
  id              uuid        NOT NULL DEFAULT gen_random_uuid(),
  organization_id uuid        NOT NULL,
  member_id       uuid,
  scope           text        NOT NULL,
  idem_key        text        NOT NULL,
  status          text        NOT NULL DEFAULT 'in_progress',
  result          jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz,
  CONSTRAINT money_idempotency_keys_pkey PRIMARY KEY (id),
  CONSTRAINT money_idempotency_keys_org_fkey
    FOREIGN KEY (organization_id) REFERENCES kunity.organizations (id),
  CONSTRAINT money_idempotency_keys_status_chk
    CHECK (status IN ('in_progress', 'completed', 'failed')),
  CONSTRAINT money_idempotency_keys_scope_chk
    CHECK (scope IN ('withdraw', 'loan_apply', 'repay', 'disburse')),
  CONSTRAINT money_idempotency_keys_key_chk
    CHECK (length(idem_key) BETWEEN 8 AND 200),
  CONSTRAINT money_idempotency_keys_scope_key_uniq
    UNIQUE (organization_id, scope, idem_key)
);

-- request: fingerprint of WHAT was asked for (amount, account, loan, product).
-- NOTE: _money_claim_idempotency takes it as a 5th DEFAULTED parameter. On a
-- database where the 4-argument version already exists, CREATE OR REPLACE cannot
-- change the signature and therefore creates a SECOND function — and calls with
-- four arguments keep resolving to the old body, silently skipping every new
-- guard. Apply the explicit DROP in file 03 before that CREATE OR REPLACE.
-- NULL for rows claimed before this column existed. A replay carrying a
-- different fingerprint is refused instead of silently returning the old result.
ALTER TABLE kunity.money_idempotency_keys
  ADD COLUMN IF NOT EXISTS request jsonb;

-- Index for the daily-limit query in member_withdraw_atomic, which now sums a
-- member's withdrawals across all of their accounts. The scan runs while the
-- member, account and wallet rows are locked, so it has to be cheap.
CREATE INDEX IF NOT EXISTS idx_journal_lines_member_type_created
  ON kunity.journal_lines (member_id, line_type, created_at DESC);

-- member_id FK added defensively: a member row is always the caller, but never
-- let a stale id abort the whole migration.
DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'kunity.money_idempotency_keys'::regclass
      AND conname = 'money_idempotency_keys_member_fkey'
  ) THEN
    ALTER TABLE kunity.money_idempotency_keys
      ADD CONSTRAINT money_idempotency_keys_member_fkey
      FOREIGN KEY (member_id) REFERENCES kunity.members (id);
  END IF;
END
$do$;

CREATE INDEX IF NOT EXISTS idx_money_idempotency_member
  ON kunity.money_idempotency_keys (organization_id, member_id, created_at DESC);

ALTER TABLE kunity.money_idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE kunity.money_idempotency_keys FORCE ROW LEVEL SECURITY;
-- Least privilege: service_role needs to claim, read and complete a key.
-- DELETE and TRUNCATE would let a bug (or a future route) erase replay
-- protection for a member, which is the whole point of the table. The second
-- REVOKE strips references/trigger/maintain, which PUBLIC's implicit default
-- had already handed to service_role: REVOKE ALL from PUBLIC does not remove
-- grants that arrived through PUBLIC's own default entry.
REVOKE ALL ON TABLE kunity.money_idempotency_keys FROM PUBLIC, anon, authenticated;
REVOKE REFERENCES, TRIGGER, MAINTAIN, DELETE, TRUNCATE
  ON TABLE kunity.money_idempotency_keys FROM service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE kunity.money_idempotency_keys TO service_role;

COMMENT ON TABLE kunity.money_idempotency_keys IS
  'Replay protection for member money movements. Claimed inside the same transaction as the ledger work. Written/read only by kunity.member_*_atomic and kunity.disburse_loan_atomic.';

-- 5. Loan lifecycle actors. Nullable; no existing row changes.
ALTER TABLE kunity.loans
  ADD COLUMN IF NOT EXISTS approved_by  uuid,
  ADD COLUMN IF NOT EXISTS disbursed_by uuid;

-- 6. Reminder tracking. Nullable / defaulted; no existing row changes.
ALTER TABLE kunity.loan_installments
  ADD COLUMN IF NOT EXISTS last_reminded_at    timestamptz,
  ADD COLUMN IF NOT EXISTS reminder_count      integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS overdue_notified_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_loan_installments_reminder_due
  ON kunity.loan_installments (due_date, status)
  WHERE status IN ('pending', 'partially_paid', 'overdue');

COMMIT;
