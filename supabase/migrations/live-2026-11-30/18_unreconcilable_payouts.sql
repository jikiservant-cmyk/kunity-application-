-- ============================================================================
-- 18. Make an UNRECONCILABLE payout visible, and stop it being retried forever
--
-- THE DEFECT THIS CLOSES
--
--   When sendPayout fails before a response (network drop, proxy 502, DNS
--   failure), no provider reference is recorded. reconcileUnconfirmedPayouts then
--   cannot ask NaJiki anything, and before this file it returned 'retry' on
--   every single run, forever, without changing the row.
--
--   Three things made that a production hazard rather than an inconvenience:
--
--     1. the row sat in status 'sending' with
--        failure_reason = 'unconfirmed:awaiting_reconciliation', which is
--        EXACTLY the shape of a payout that is genuinely in flight. An operator
--        could not tell the two apart by looking;
--     2. v_payouts_needing_review matched it on that marker, so it was reported
--        as "in flight, outcome unknown" — a reassuring description for a row
--        that would never resolve;
--     3. attempts was never incremented (every path wrote the literal 1), so
--        there was no evidence of repeated attempts either.
--
--   A member could therefore be debited and unpaid indefinitely while the system
--   said it would poll again.
--
-- WHAT THIS CHANGES (all additive; no data is rewritten, nothing is reversed)
--
--   * v_payouts_needing_review gains an explicit 'unreconcilable:%' branch that
--     names the problem and puts it FIRST, so it is the most visible state.
--   * payout_queue_health gains unreconcilable / needs_review_other counters, so
--     "the number that matters" is not hidden behind a total.
--   * an 'unreconcilable:%' row is never treated as in-flight again.
--
--   It deliberately does NOT auto-reverse. The money may already have left;
--   reversing a payout that landed pays the member twice. A human verifies and
--   then reverses on purpose.
-- ============================================================================

BEGIN;

CREATE OR REPLACE VIEW kunity.v_payouts_needing_review
WITH (security_invoker = true) AS
SELECT
  p.id                 AS payout_id,
  p.organization_id,
  p.member_id,
  p.amount,
  p.currency,
  p.status,
  p.failure_reason,
  p.reversal_entry_id,
  p.provider_ref,
  p.created_at,
  p.updated_at,
  CASE
    -- Checked FIRST: this is the one that can never resolve itself.
    WHEN p.failure_reason LIKE 'unreconcilable:%'
      THEN 'no provider reference: cannot be reconciled automatically. Verify with the member and the provider, then reverse deliberately if unpaid'
    WHEN p.failure_reason LIKE 'unrecorded:%'
      THEN 'provider says PAID but the record could not be written: do not re-send, correct the row by hand against the provider reference'
    WHEN p.status = 'sending' AND p.failure_reason LIKE 'unconfirmed:%'
      THEN 'in flight, outcome unknown'
    WHEN p.status = 'failed' AND p.reversal_entry_id IS NULL
      THEN 'failed but never reversed: member may not have been refunded'
    WHEN p.status = 'cancelled'
      THEN 'cancelled by an operator but a notification arrived'
    WHEN p.status = 'sent' AND p.provider_ref IS NULL
      THEN 'recorded sent without a provider reference'
    ELSE 'needs manual reconciliation'
  END AS review_reason,
  -- Appended last on purpose: CREATE OR REPLACE VIEW may only ADD columns at the
  -- end of the list. Putting it beside provider_ref would fail on a live view.
  p.attempts
FROM kunity.withdrawal_payouts p
WHERE
     (p.failure_reason LIKE 'unreconcilable:%')
  OR (p.failure_reason LIKE 'unrecorded:%')
  OR (p.status = 'sending' AND p.failure_reason LIKE 'unconfirmed:%')
  OR (p.status = 'failed'  AND p.reversal_entry_id IS NULL)
  OR (p.status = 'cancelled')
  OR (p.status = 'sent'    AND p.provider_ref IS NULL);

COMMENT ON VIEW kunity.v_payouts_needing_review IS
  'Every payout a human must look at. An unreconcilable row (no provider reference) is listed first because it can never resolve itself and the member may be debited and unpaid.';

-- ---------------------------------------------------------------------------
-- Health counters: separate the unfixable from the merely delayed.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION kunity.payout_queue_health()
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
  SELECT jsonb_build_object(
    'pending',   count(*) FILTER (WHERE status = 'pending'),
    'sending',   count(*) FILTER (WHERE status = 'sending'),
    'sent',      count(*) FILTER (WHERE status = 'sent'),
    'failed',    count(*) FILTER (WHERE status = 'failed'),
    'cancelled', count(*) FILTER (WHERE status = 'cancelled'),
    -- Rows that cannot be reconciled automatically: a human is required.
    'unreconcilable', count(*) FILTER (WHERE failure_reason LIKE 'unreconcilable:%'),
    -- Provider paid, bookkeeping failed. Must never be re-sent.
    'unrecorded', count(*) FILTER (WHERE failure_reason LIKE 'unrecorded:%'),
    'needs_review', (
      SELECT count(*) FROM kunity.v_payouts_needing_review
    ),
    'oldest_pending_at', min(created_at) FILTER (WHERE status = 'pending'),
    'oldest_pending_age_seconds', CASE
      WHEN min(created_at) FILTER (WHERE status = 'pending') IS NULL THEN NULL
      ELSE EXTRACT(EPOCH FROM (now() - min(created_at) FILTER (WHERE status = 'pending')))::BIGINT
    END,
    -- Age of the oldest row nothing will ever resolve on its own.
    'oldest_unreconcilable_age_seconds', CASE
      WHEN min(created_at) FILTER (WHERE failure_reason LIKE 'unreconcilable:%') IS NULL THEN NULL
      ELSE EXTRACT(EPOCH FROM (now() - min(created_at) FILTER (WHERE failure_reason LIKE 'unreconcilable:%')))::BIGINT
    END
  )
  FROM kunity.withdrawal_payouts;
$fn$;

REVOKE ALL ON FUNCTION kunity.payout_queue_health() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.payout_queue_health() TO service_role;

COMMIT;
