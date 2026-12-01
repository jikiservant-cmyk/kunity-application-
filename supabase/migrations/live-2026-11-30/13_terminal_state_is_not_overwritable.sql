-- ============================================================================
-- 13. The success branch must not overwrite a TERMINAL state
--
-- Round 22 added a resurrection guard to settle_payout_from_notification:
--
--   IF v_payout.reversal_entry_id IS NOT NULL THEN ... needs_review ... END IF;
--
-- It keyed the guard on the REVERSAL ENTRY. That is one marker of one way a
-- payout becomes terminal, not the property itself. Two other terminal states
-- walk straight past it, and both were proven live.
--
-- ----------------------------------------------------------------------------
-- HOLE 1: 'cancelled' -> 'sent'
--
--   'cancelled' is a first-class state: withdrawal_payouts_status_chk allows
--   pending, sending, sent, failed, cancelled. It means an operator decided this
--   transfer must not happen.
--
--   Proven live:
--     UPDATE ... SET status='cancelled', failure_reason='cancelled by admin'
--     settle_payout_from_notification(<id>, NULL, true, NULL, 'CANCELLED-THEN-SUCCESS')
--     -> {"success": true, "status": "sent", "already_settled": false}
--
--   The operator's decision was erased, failure_reason set to NULL, and the row
--   now claims the member was paid. cancellation_reason is destroyed, and
--   nothing anywhere records that the cancel ever happened.
--
-- ----------------------------------------------------------------------------
-- HOLE 2: 'failed' + failure_reason 'reversed_pending' -> 'sent'
--
--   withdrawal_payouts_reversal_chk has an escape hatch:
--
--     CHECK (status <> 'failed' OR reversal_entry_id IS NOT NULL
--            OR failure_reason = 'reversed_pending')
--
--   i.e. a 'failed' row may exist with NO reversal entry, provided it is marked
--   'reversed_pending' ("a reversal is in progress; do not reverse twice").
--   Round 22's guard tests reversal_entry_id IS NOT NULL, which is false for
--   exactly that row. So the success branch treated it as live and overwrote it.
--
--   Proven live:
--     insert status='failed', failure_reason='reversed_pending'
--     settle_payout_from_notification(<id>, NULL, true, NULL, 'R23-ESC-REF')
--     -> {"success": true, "status": "sent", "already_settled": false}
--
--   The in-progress reversal marker was erased and the row now claims sent.
--
-- THE RULE
--
--   A success notification may only advance a payout that is still IN FLIGHT:
--   'pending' or 'sending'. Every terminal state is a decision somebody already
--   made, and a later notification must never silently overrule it:
--
--     sent      -> already settled: no-op replay (existing behaviour, correct)
--     failed    -> needs_review (money may have moved after we gave it back)
--     cancelled -> needs_review (an operator said do not send; if it was sent,
--                  that is exactly the thing a human must see)
--
--   Written as an allowlist of the two advanceable states, not as a denylist of
--   the terminal ones. A denylist is how HOLE 1 and HOLE 2 both happened: each
--   time I added one more special case and missed the next state.
-- ============================================================================

BEGIN;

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
    -- A replay of a success does nothing: re-stamping sent_at would move the
    -- moment the member was paid, and a missing provider_ref would violate
    -- withdrawal_payouts_sent_chk and abort with a raw constraint error.
    IF v_payout.status = 'sent' THEN
      RETURN jsonb_build_object(
        'success', true,
        'payout_id', v_payout.id,
        'status', 'sent',
        'already_settled', true
      );
    END IF;

    -- Only an in-flight payout may become sent. See the header: this is an
    -- ALLOWLIST on purpose. 'failed' and 'cancelled' both land here.
    IF v_payout.status NOT IN ('pending', 'sending') THEN
      RETURN jsonb_build_object(
        'success', false,
        'error', 'Payout is in a terminal state and a success cannot overwrite it',
        'payout_id', v_payout.id,
        'status', v_payout.status,
        'failure_reason', v_payout.failure_reason,
        'reversal_entry_id', v_payout.reversal_entry_id,
        'needs_review', true
      );
    END IF;

    -- Belt and braces, kept from round 22: an in-flight row should never carry a
    -- reversal, but if one does the member has already been made whole.
    IF v_payout.reversal_entry_id IS NOT NULL THEN
      RETURN jsonb_build_object(
        'success', false,
        'error', 'Payout was already reversed; a success for it means the member may have been paid twice',
        'payout_id', v_payout.id,
        'status', v_payout.status,
        'reversal_entry_id', v_payout.reversal_entry_id,
        'needs_review', true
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
      'already_settled', false
    );
  END IF;

  -- ----------------------------------------------------------------- failed --
  IF v_payout.status = 'sent' THEN
    -- NaJiki says failed, but we already recorded it as sent. Not safe to fix
    -- automatically: reversing would credit a member who has already been paid.
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Payout is already recorded as sent; refusing to reverse a paid withdrawal',
      'payout_id', v_payout.id,
      'status', v_payout.status,
      'needs_review', true
    );
  END IF;

  IF v_payout.status = 'cancelled' THEN
    -- An operator cancelled it; a later failure report says nothing new and must
    -- not be turned into a reversal of money that was never sent.
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Payout was cancelled by an operator; a failure report does not change it',
      'payout_id', v_payout.id,
      'status', v_payout.status,
      'needs_review', true
    );
  END IF;

  -- A reversal is already in progress; reverse_failed_payout is the idempotent
  -- owner of that transition and will answer already_reversed for a real one.
  IF v_payout.reversal_entry_id IS NOT NULL THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Payout already carries a reversal; refusing to reverse twice',
      'payout_id', v_payout.id,
      'status', v_payout.status,
      'reversal_entry_id', v_payout.reversal_entry_id,
      'needs_review', true
    );
  END IF;

  -- The provider has just told us this transfer failed: that IS the verdict
  -- p_confirm_not_sent exists to carry. Without it the reversal raises on a
  -- 'sending' row and the member's money is stranded (round 22, hole 1).
  v_result := kunity.reverse_failed_payout(
    v_payout.id,
    left(v_reason, 200),
    'najiki',
    p_provider_ref,
    TRUE
  );

  RETURN v_result || jsonb_build_object('status', 'failed');
END;
$fn$;

REVOKE ALL ON FUNCTION kunity.settle_payout_from_notification(UUID, TEXT, BOOLEAN, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.settle_payout_from_notification(UUID, TEXT, BOOLEAN, TEXT, TEXT)
  TO service_role;

COMMIT;
