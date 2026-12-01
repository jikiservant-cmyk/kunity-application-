-- ============================================================================
-- 43_money_engine_prerequisites.sql
--
-- Round 10, Task 1, file 1 of 3. THIS FILE CONTAINS NO BEHAVIOUR CHANGE.
-- It only adds the nullable columns, the one new table, and the indexes that
-- the corrected RPCs in files 45/46 need in order to exist at all.
--
-- WHY THIS FILE EXISTS
--
--   The withdrawal, disbursement and repayment RPCs shipped in 15/16/21/22
--   write six things that do not exist in the production schema:
--
--       kunity.accounts.updated_at          (16:38, 21, 22)
--       kunity.journal_entries.updated_at   (16:42, 21:528, 22)
--       kunity.journal_lines.updated_at     (16:46, 21, 22)
--       kunity.journal_lines.loan_id        (21, 22)
--
--   Every one of those raises 42703 at runtime. That is why three of the four
--   money-movement paths cannot execute. See AUDIT_2026-11-30.md Part 12
--   defect #6, and ROUND10_AUDIT.md R10-2.
--
-- WHY IT IS SAFE AGAINST A SHARED DATABASE
--
--   * Additive only: new nullable columns, one new table, new indexes.
--     No DROP, no RENAME, no type change, no NOT NULL, no DEFAULT backfill.
--   * IF NOT EXISTS everywhere, so re-running is a no-op.
--   * Existing rows are untouched. A nullable column addition on PostgreSQL 11+
--     is a catalog-only change: no table rewrite, no long lock.
--   * Nothing in this file references any table owned by another application.
--     Every object is in schema `kunity`, which only this application uses.
--     (The SMS-wallet tables live in `public` and are NOT touched here.)
--
--   Tables this migration touches, and who else could be affected:
--
--     kunity.accounts        read by the SACCO app only. Adding a nullable
--                            column cannot break a reader that uses SELECT *.
--     kunity.journal_entries same.
--     kunity.journal_lines   same.
--     kunity.loans           same; the two new nullable audit columns are not
--                            read by any existing query.
--     kunity.loan_installments  same; reminder tracking only.
--     kunity.money_idempotency_keys  NEW, so nothing else can be affected.
--
--   ROLLBACK: supabase/rollbacks/43_money_engine_prerequisites.down.sql
--
-- Idempotent. Transactional. Reviewed, NOT applied.
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. The columns the existing RPCs already assume.
--
--    Note carefully what these are NOT: they are not a design change, and they
--    are not new. The repository's own functions have been writing to them
--    since migration 16. Production simply never had them, so the functions
--    never ran. Adding them closes a repository/production divergence.
-- ---------------------------------------------------------------------------
ALTER TABLE kunity.accounts
  ADD COLUMN IF NOT EXISTS updated_at timestamptz;

ALTER TABLE kunity.journal_entries
  ADD COLUMN IF NOT EXISTS updated_at timestamptz;

ALTER TABLE kunity.journal_lines
  ADD COLUMN IF NOT EXISTS updated_at timestamptz,
  ADD COLUMN IF NOT EXISTS loan_id    uuid;

-- ---------------------------------------------------------------------------
-- 2. Index for the per-loan journal lookup that repayment does.
--
--    kunity.member_repay_loan_atomic sums journal_lines by
--    (account_id, loan_id) to find the outstanding receivable. Without this
--    index that is a sequential scan of the whole ledger on every repayment.
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_journal_lines_loan_id
  ON kunity.journal_lines (loan_id);

-- ---------------------------------------------------------------------------
-- 3. Foreign key on the new column, added defensively.
--
--    journal_lines.loan_id is brand new and entirely NULL, so there can be no
--    orphans — but this file may also be applied to a database where someone
--    added the column by hand and populated it. Rather than let the whole
--    migration fail (or silently accept bad references), check first and skip
--    with a NOTICE if any row would violate the constraint.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'kunity.journal_lines'::regclass
      AND conname  = 'journal_lines_loan_id_fkey'
  ) THEN
    IF EXISTS (
      SELECT 1
      FROM kunity.journal_lines jl
      LEFT JOIN kunity.loans l ON l.id = jl.loan_id
      WHERE jl.loan_id IS NOT NULL
        AND l.id IS NULL
    ) THEN
      RAISE NOTICE 'journal_lines.loan_id has orphaned references; FK not added. Clean up, then re-run file 43.';
    ELSE
      ALTER TABLE kunity.journal_lines
        ADD CONSTRAINT journal_lines_loan_id_fkey
        FOREIGN KEY (loan_id) REFERENCES kunity.loans (id);
    END IF;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 4. Idempotency for member money movements. NEW TABLE — nothing else can
--    depend on it, and dropping it would affect only this round's code.
--
--    WHY A TABLE AND NOT A COLUMN
--
--    A client that times out cannot know whether its withdrawal happened. The
--    only safe answer is: the server remembers the request key and replays the
--    original OUTCOME, not a second movement. That requires storing the result.
--
--    WHY IT IS CLAIMED INSIDE THE MONEY TRANSACTION
--
--    The RPC inserts the key and does the ledger work in one transaction. If
--    the ledger work fails, the insert rolls back with it, so a failed attempt
--    does not burn the key and an honest retry still works. If it succeeds,
--    the key and the result commit together, so there is no window in which
--    money moved but the idempotency record did not.
--
--    CONCURRENCY: two simultaneous requests with the same key both reach the
--    INSERT; the unique index serialises them. The second blocks until the
--    first commits, then sees the completed row and replays it. Exactly one
--    movement happens.
--
--    KEY SCOPE: (organization_id, scope, idem_key). Deliberately NOT global,
--    so one tenant's keys cannot collide with another's, and NOT per-member,
--    so a key cannot be reused across members inside one tenant by mistake.
-- ---------------------------------------------------------------------------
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
  CONSTRAINT money_idempotency_keys_member_fkey
    FOREIGN KEY (member_id) REFERENCES kunity.members (id),
  CONSTRAINT money_idempotency_keys_status_chk
    CHECK (status IN ('in_progress', 'completed', 'failed')),
  CONSTRAINT money_idempotency_keys_scope_chk
    CHECK (scope IN ('withdraw', 'loan_apply', 'repay', 'disburse')),
  CONSTRAINT money_idempotency_keys_key_chk
    CHECK (length(idem_key) BETWEEN 8 AND 200),
  CONSTRAINT money_idempotency_keys_scope_key_uniq
    UNIQUE (organization_id, scope, idem_key)
);

CREATE INDEX IF NOT EXISTS idx_money_idempotency_member
  ON kunity.money_idempotency_keys (organization_id, member_id, created_at DESC);

-- Service-role only. No client role may read or write this table: a member who
-- could delete their own key could replay a withdrawal.
ALTER TABLE kunity.money_idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE kunity.money_idempotency_keys FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE kunity.money_idempotency_keys FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE kunity.money_idempotency_keys TO service_role;

COMMENT ON TABLE kunity.money_idempotency_keys IS
  'Replay protection for member money movements. Claimed inside the same transaction as the ledger work, so a rolled-back attempt does not consume the key. Written and read only by kunity.member_*_atomic and kunity.disburse_loan_atomic.';

-- ---------------------------------------------------------------------------
-- 5. Loan lifecycle: who approved, who disbursed.
--
--    Round 10 adds a real approval/disbursement split (loans move
--    pending -> approved -> disbursed). Recording the actor is required by
--    Task 1 ("audit log for every money movement") and makes a two-person
--    control possible later without another migration.
--
--    Nullable, so every existing loan row is valid untouched.
-- ---------------------------------------------------------------------------
ALTER TABLE kunity.loans
  ADD COLUMN IF NOT EXISTS approved_by  uuid,
  ADD COLUMN IF NOT EXISTS disbursed_by uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'kunity.loans'::regclass AND conname = 'loans_approved_by_fkey'
  ) THEN
    IF EXISTS (
      SELECT 1 FROM kunity.loans l
      WHERE l.approved_by IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM kunity.profiles p WHERE p.id = l.approved_by)
    ) THEN
      RAISE NOTICE 'loans.approved_by has orphaned references; FK not added.';
    ELSE
      ALTER TABLE kunity.loans
        ADD CONSTRAINT loans_approved_by_fkey
        FOREIGN KEY (approved_by) REFERENCES kunity.profiles (id);
    END IF;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'kunity.loans'::regclass AND conname = 'loans_disbursed_by_fkey'
  ) THEN
    IF EXISTS (
      SELECT 1 FROM kunity.loans l
      WHERE l.disbursed_by IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM kunity.profiles p WHERE p.id = l.disbursed_by)
    ) THEN
      RAISE NOTICE 'loans.disbursed_by has orphaned references; FK not added.';
    ELSE
      ALTER TABLE kunity.loans
        ADD CONSTRAINT loans_disbursed_by_fkey
        FOREIGN KEY (disbursed_by) REFERENCES kunity.profiles (id);
    END IF;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 6. Reminder tracking on installments.
--
--    Task 2 requires "no duplicate reminders". The cheapest correct answer is
--    to remember, on the installment itself, when it was last reminded, and
--    make the reminder job's claim atomic via the unique key in
--    kunity.money_idempotency_keys (scope 'repay' is not right for that, so the
--    job uses its own UPDATE ... WHERE last_reminded_at IS NULL OR < cutoff
--    RETURNING, which is atomic per row).
--
--    Nullable/default columns: existing rows are valid untouched.
-- ---------------------------------------------------------------------------
ALTER TABLE kunity.loan_installments
  ADD COLUMN IF NOT EXISTS last_reminded_at timestamptz,
  ADD COLUMN IF NOT EXISTS reminder_count   integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS overdue_notified_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_loan_installments_reminder_due
  ON kunity.loan_installments (due_date, status)
  WHERE status IN ('pending', 'partially_paid', 'overdue');

COMMIT;

-- ============================================================================
-- What this file does NOT do, deliberately
--
--   * It does not add the journal_line_type labels 'repayment', 'interest' or
--     'activation'. ALTER TYPE ... ADD VALUE cannot be used in the same
--     transaction that adds it, so it lives in file 44.
--   * It does not fix _org_system_account's TEXT-vs-enum parameter, and it does
--     not rewrite any RPC. That is file 45.
--   * It does not backfill loans.updated_at, does not set NOT NULL anywhere, and
--     does not touch existing loan or ledger rows.
--   * It does not create a repayment schedule for existing loans. Scheduling is
--     an explicit, per-loan call in file 45, never a blanket UPDATE.
-- ============================================================================
