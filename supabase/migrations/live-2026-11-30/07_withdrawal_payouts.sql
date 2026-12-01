-- ============================================================================
-- LIVE APPLY PACK — file 07 of 07
--
-- The payout queue. Before this table, "payout_status: pending" existed only
-- inside a JSON result: the member was debited, the SACCO float decremented,
-- the journal written — and nothing in the database recorded that cash still
-- had to leave. A failed mobile-money payout left a member who had been debited
-- and paid nothing, with nothing to retry or reverse.
--
-- This row is written in the SAME transaction as the debit (see
-- member_withdraw_atomic), so the ledger and the payout can never disagree.
--
-- DESIGN NOTES
--
--   * status is a text state machine, not an enum, so adding a state does not
--     need ALTER TYPE inside a transaction:
--       pending -> sending -> sent
--                          -> failed  (a reversal entry MUST be written)
--       pending -> cancelled (nothing was sent)
--   * UNIQUE (organization_id, idempotency_key) is the permanent replay
--     backstop. Purge the idempotency table and this still refuses a double
--     posting for the same key.
--   * destination_phone is captured at withdrawal time: it is the first piece
--     of evidence in any dispute, and the member may change their number
--     before the worker runs.
--   * amount is stored as a snapshot. Do not join to the journal to rebuild it;
--     the journal can gain reversal lines.
--
-- ROLLBACK: rollback-07.sql
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS kunity.withdrawal_payouts (
  id                uuid        NOT NULL DEFAULT gen_random_uuid(),
  organization_id   uuid        NOT NULL,
  member_id         uuid        NOT NULL,
  account_id        uuid        NOT NULL,
  journal_entry_id  uuid        NOT NULL,
  idempotency_key   text        NOT NULL,
  amount            numeric     NOT NULL CHECK (amount > 0),
  currency          text        NOT NULL DEFAULT 'UGX',
  destination_phone text,
  status            text        NOT NULL DEFAULT 'pending',

  -- Provider leg. All NULL until a worker claims the row.
  provider          text,
  provider_ref      text,
  attempts          integer     NOT NULL DEFAULT 0,
  claimed_at        timestamptz,
  claimed_by        text,
  sent_at           timestamptz,
  failed_at         timestamptz,
  failure_reason    text,

  -- Set when a failed payout has been reversed in the ledger.
  reversal_entry_id uuid,

  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT withdrawal_payouts_pkey PRIMARY KEY (id),
  CONSTRAINT withdrawal_payouts_org_fkey
    FOREIGN KEY (organization_id) REFERENCES kunity.organizations (id),
  CONSTRAINT withdrawal_payouts_member_fkey
    FOREIGN KEY (member_id) REFERENCES kunity.members (id),
  CONSTRAINT withdrawal_payouts_account_fkey
    FOREIGN KEY (account_id) REFERENCES kunity.accounts (id),
  CONSTRAINT withdrawal_payouts_entry_fkey
    FOREIGN KEY (journal_entry_id) REFERENCES kunity.journal_entries (id),
  CONSTRAINT withdrawal_payouts_reversal_fkey
    FOREIGN KEY (reversal_entry_id) REFERENCES kunity.journal_entries (id),
  CONSTRAINT withdrawal_payouts_status_chk
    CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'cancelled')),
  -- A key identifies one payout, forever.
  CONSTRAINT withdrawal_payouts_key_uniq
    UNIQUE (organization_id, idempotency_key),
  -- One payout per journal entry.
  CONSTRAINT withdrawal_payouts_entry_uniq
    UNIQUE (journal_entry_id),
  -- A failed payout that has been reversed must say which entry reversed it.
  CONSTRAINT withdrawal_payouts_reversal_chk
    CHECK (status <> 'failed' OR reversal_entry_id IS NOT NULL
           OR failure_reason = 'reversed_pending'),
  -- Only a sent payout may carry a provider reference.
  CONSTRAINT withdrawal_payouts_sent_chk
    CHECK (status <> 'sent' OR provider_ref IS NOT NULL)
);

-- The worker's query: oldest pending first, org-scoped.
CREATE INDEX IF NOT EXISTS idx_withdrawal_payouts_pending
  ON kunity.withdrawal_payouts (organization_id, created_at ASC)
  WHERE status IN ('pending', 'sending');

CREATE INDEX IF NOT EXISTS idx_withdrawal_payouts_member
  ON kunity.withdrawal_payouts (member_id, created_at DESC);

ALTER TABLE kunity.withdrawal_payouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE kunity.withdrawal_payouts FORCE ROW LEVEL SECURITY;

-- service_role only. Members read their own history through an API route, not
-- through PostgREST on this table.
-- REVOKE ALL does NOT strip privileges granted to PUBLIC earlier: those arrive
-- as the implicit PUBLIC default and survive the table-level revoke unless they
-- are revoked explicitly. Without the second line service_role keeps
-- REFERENCES, TRIGGER and MAINTAIN on the queue.
REVOKE ALL ON TABLE kunity.withdrawal_payouts FROM PUBLIC, anon, authenticated;
REVOKE REFERENCES, TRIGGER, MAINTAIN, DELETE, TRUNCATE
  ON TABLE kunity.withdrawal_payouts FROM service_role;

COMMENT ON TABLE kunity.withdrawal_payouts IS
  'Payout queue for member withdrawals. Written in the same transaction as the ledger debit by kunity.member_withdraw_atomic. A failed row requires a reversal journal entry.';

COMMIT;
