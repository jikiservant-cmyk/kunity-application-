-- ============================================================================
-- 10. Settle a withdrawal from NaJiki's payout NOTIFICATION
--
-- WHY THIS EXISTS
--
--   NaJiki sends partner notifications for withdrawals as well as collections
--   (najiki-finance2/src/lib/payouts.ts, enqueuePayoutNotificationUnsafe), and
--   they are delivered to the same webhook URL the collections use. The shape
--   is different on purpose:
--
--     { direction: 'payout', payoutIntentId, reference, status,
--       providerPayoutId, failureReason, externalEntityId, tenantId,
--       tenantCode, fundingStatus, metadata }
--
--   Two things were wrong before this file:
--
--     1. /api/webhooks/najiki had NO payout branch, so a payout notification
--        fell through to the COLLECTIONS RPC, which looks up a
--        payment_requests row by reference. A withdrawal has no such row, so
--        the notification was answered "Already processed" / "Unknown payment
--        reference" and nothing was settled.
--
--     2. Because of that, a payout NaJiki actually PAID stayed in status
--        'sending' forever. Nothing detects it: NaJiki's status endpoint is
--        only polled for rows the dispatcher already knows are unconfirmed.
--
--   So a member could be debited, paid by NaJiki, and the SACCO would never
--   know — with the row sitting in the queue looking like work in progress.
--
-- WHAT THIS DOES
--
--   Resolves the payout by the Kunity id NaJiki echoes back in metadata
--   (kunityPayoutId), falling back to NaJiki's own reference, and then:
--
--     success -> 'sent'    (+ provider_ref, cleared reconciliation marker)
--     failed  -> reverse   (delegate to kunity.reverse_failed_payout, which is
--                           already idempotent and refuses to reverse a
--                           payout NaJiki says was sent)
--
--   Idempotent in both directions, because NaJiki retries notifications up to
--   maxAttempts and its retry worker and the dispatcher can race:
--
--     • 'sent'    arriving twice changes nothing the second time;
--     • 'failed'  arriving twice hits reverse_failed_payout's already_reversed
--                 branch and does not credit twice;
--     • a 'failed' arriving AFTER a 'sent' is REFUSED rather than reversed —
--       the money left, so a reversal would pay the member twice.
--
--   That last rule is the important one and is enforced inside
--   reverse_failed_payout ('Payout … has already been SENT'), not here.
-- ============================================================================

CREATE OR REPLACE FUNCTION kunity.settle_payout_from_notification(
  p_kunity_payout_id UUID,
  p_najiki_reference TEXT,
  p_succeeded        BOOLEAN,
  p_failure_reason   TEXT DEFAULT NULL,
  p_provider_ref     TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  v_payout   kunity.withdrawal_payouts%ROWTYPE;
  v_reason   TEXT;
  v_result   JSONB;
BEGIN
  IF p_kunity_payout_id IS NULL AND (p_najiki_reference IS NULL OR p_najiki_reference = '') THEN
    RAISE EXCEPTION 'A Kunity payout id or a NaJiki reference is required'
      USING ERRCODE = '22023';
  END IF;

  -- Resolve by our own id first: it is the only value that cannot collide with
  -- another application's reference.
  IF p_kunity_payout_id IS NOT NULL THEN
    SELECT * INTO v_payout
    FROM kunity.withdrawal_payouts
    WHERE id = p_kunity_payout_id
    FOR UPDATE;
  END IF;

  IF NOT FOUND AND p_najiki_reference IS NOT NULL AND p_najiki_reference <> '' THEN
    SELECT * INTO v_payout
    FROM kunity.withdrawal_payouts
    WHERE provider_ref = p_najiki_reference
    FOR UPDATE;
  END IF;

  IF NOT FOUND THEN
    -- Do NOT raise: a notification for a payout that does not exist is not
    -- something a retry will fix, and answering 200 keeps NaJiki from burning
    -- its attempt budget. It is returned so the caller can log it.
    RETURN jsonb_build_object(
      'success', false,
      'error', 'No matching withdrawal payout',
      'kunity_payout_id', p_kunity_payout_id,
      'najiki_reference', p_najiki_reference
    );
  END IF;

  v_reason := COALESCE(NULLIF(btrim(p_failure_reason), ''), 'provider reported the payout failed');

  -- ---------------------------------------------------------------- success --
  IF p_succeeded THEN
    -- A REPLAY of a success must do nothing. Two reasons, and the second is a
    -- constraint bug that was live before this guard:
    --   1. re-stamping sent_at moves the timestamp of when the member was paid;
    --   2. if provider_ref were somehow absent, writing status='sent' violates
    --      withdrawal_payouts_sent_chk (sent => provider_ref NOT NULL) and the
    --      whole call aborts with a raw constraint error instead of no-op'ing.
    IF v_payout.status = 'sent' THEN
      RETURN jsonb_build_object(
        'success', true,
        'payout_id', v_payout.id,
        'status', 'sent',
        'already_settled', true
      );
    END IF;

    UPDATE kunity.withdrawal_payouts
       SET status         = 'sent',
           provider       = COALESCE(provider, 'najiki'),
           provider_ref   = COALESCE(NULLIF(p_provider_ref, ''), provider_ref, p_najiki_reference),
           sent_at        = COALESCE(sent_at, now()),
           failure_reason = NULL,
           updated_at     = now()
     WHERE id = v_payout.id;

    RETURN jsonb_build_object(
      'success', true,
      'payout_id', v_payout.id,
      'status', 'sent',
      'already_settled', v_payout.status = 'sent'
    );
  END IF;

  -- ----------------------------------------------------------------- failed --
  IF v_payout.status = 'sent' THEN
    -- NaJiki says failed, but we already recorded it as sent. That combination
    -- is not safe to "fix" automatically: reversing would credit a member who
    -- has already been paid. Surface it instead.
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Payout is already recorded as sent; refusing to reverse a paid withdrawal',
      'payout_id', v_payout.id,
      'status', v_payout.status,
      'needs_review', true
    );
  END IF;

  -- Delegate the reversal so there is exactly ONE implementation of it. If
  -- this raises (e.g. the payout row is in a state reverse_failed_payout
  -- refuses), let it propagate: the route answers 500 and NaJiki retries,
  -- which is correct because the money genuinely has not been accounted for.
  v_result := kunity.reverse_failed_payout(
    v_payout.id,
    left(v_reason, 200),
    'najiki',
    p_provider_ref
  );

  RETURN v_result || jsonb_build_object('status', 'failed');
END;
$fn$;

COMMENT ON FUNCTION kunity.settle_payout_from_notification(UUID, TEXT, BOOLEAN, TEXT, TEXT) IS
  'Settles a kunity.withdrawal_payouts row from a NaJiki payout notification. success -> sent; failed -> reverse_failed_payout (which is idempotent and refuses to reverse a sent payout). Called by /api/webhooks/najiki when the payload carries direction=''payout''.';

REVOKE ALL ON FUNCTION kunity.settle_payout_from_notification(UUID, TEXT, BOOLEAN, TEXT, TEXT) FROM PUBLIC;
