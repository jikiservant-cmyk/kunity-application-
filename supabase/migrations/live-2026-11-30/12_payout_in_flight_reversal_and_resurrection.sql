-- ============================================================================
-- 12. Two payout state-machine holes, found in round 22
--
-- WHY THIS IS A NEW FILE AND NOT AN EDIT TO 09
--
--   Round 21 added an in-flight guard to 09 and applied it by hand. Editing a
--   migration that has already been applied changes the file, not the database.
--   That exact mistake is how the anon-forgery hole in file 11 reached
--   production. So this correction gets its own file, and the difference between
--   09 and 12 is visible in the history instead of being silently rewritten.
--
-- ----------------------------------------------------------------------------
-- HOLE 1 (REGRESSION, round 21): a hard provider rejection can no longer be
-- reversed, so the member's money is stranded.
--
--   Round 21 refused every 'sending' reversal:
--
--     IF v_payout.status = 'sending' THEN RAISE ... END IF;
--
--   That closed a real double-pay hole (reversing while the transfer may still
--   land). But it also closed the LEGITIMATE path. The normal payout flow is:
--
--     pending -> sending -> (NaJiki says FAILED) -> failed + money returned
--
--   The row is 'sending' at the moment NaJiki reports a hard failure. So after
--   round 21 the reversal raised 22023, settle_payout_from_notification let it
--   propagate, the webhook answered 500, NaJiki retried, and it raised again —
--   forever. Proven live: a 400 UGX withdrawal stayed 'sending', the member's
--   balance stayed debited, no reversal, reversal_entry_id NULL. NaJiki will
--   retry for a while and then give up. The member loses the money.
--
--   The fix is NOT to drop the guard. It is to distinguish who is asking:
--
--     * a caller that merely sees 'sending' cannot know whether the money left,
--       so it must be refused (round 21's invariant, still true);
--     * a caller that has the provider's explicit verdict that NOTHING was sent
--       may reverse, because there is no longer an in-flight transfer.
--
--   That knowledge is encoded as an explicit parameter, p_confirm_not_sent,
--   defaulting to FALSE. The dangerous capability is opt-in at the call site and
--   is off for anything that has not thought about it. A default of TRUE would
--   put the hole straight back, so the default is the safe one and the two
--   callers that genuinely know (the dispatcher's hard-failure branch and the
--   settlement RPC's failure branch) pass TRUE explicitly.
--
-- ----------------------------------------------------------------------------
-- HOLE 2: a payout can be RESURRECTED from failed back to sent.
--
--   settle_payout_from_notification's success branch marks the row 'sent' for
--   any status other than 'sent'. If the payout had already been reversed, the
--   row carries reversal_entry_id and the member has been made whole — and the
--   success branch then flips it to 'sent' and clears failure_reason.
--
--   Proven live: reversed a 300 UGX payout (member refunded), then delivered a
--   late success for it:
--
--     settle_payout_from_notification(<id>, NULL, true, NULL, 'LATE-SUCCESS-REF')
--     -> {"success": true, "status": "sent", "already_settled": false}
--
--   Row became status='sent', provider_ref='LATE-SUCCESS-REF', sent_at set,
--   failure_reason NULL, reversal_entry_id still populated. The books now say
--   both "refunded" and "paid", and the failure_reason that promised
--   reconciliation is gone.
--
--   This is a contradiction, not a state to repair on its own authority. It means
--   NaJiki sent money for a payout we already refunded: the member really may
--   have been paid twice. It must be surfaced for a human, exactly like the
--   existing "already sent, now reported failed" case is.
--
--   Guard: a success for a payout that has a reversal_entry_id returns
--   success:false with needs_review:true, and changes nothing.
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. reverse_failed_payout gains an explicit "the provider confirmed nothing
--    was sent" capability.
--
--    Adding a parameter creates a NEW function, so the 4-argument version has to
--    go or every 4-argument call becomes ambiguous. Drop it, then create the
--    5-argument version; a 4-argument call still resolves via the default.
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS kunity.reverse_failed_payout(UUID, TEXT, TEXT, TEXT);

CREATE OR REPLACE FUNCTION kunity.reverse_failed_payout(
  p_payout_id        UUID,
  p_reason           TEXT,
  p_provider         TEXT DEFAULT 'najiki',
  p_provider_ref     TEXT DEFAULT NULL,
  -- FALSE by default, and that default IS the security control. Set TRUE only
  -- when the provider has explicitly said the transfer never happened.
  p_confirm_not_sent BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  v_payout     kunity.withdrawal_payouts%ROWTYPE;
  v_original   RECORD;
  v_entry_id   UUID;
  v_cash_id    UUID;
  v_currency   TEXT;
  v_actor      UUID;
  v_result     JSONB;
BEGIN
  IF p_payout_id IS NULL THEN
    RAISE EXCEPTION 'A payout id is required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_payout
  FROM kunity.withdrawal_payouts
  WHERE id = p_payout_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payout not found' USING ERRCODE = '42501';
  END IF;

  -- Idempotent: a dispatcher retry, or a second worker, must not credit twice.
  IF v_payout.status = 'failed' AND v_payout.reversal_entry_id IS NOT NULL THEN
    RETURN jsonb_build_object(
      'success', true, 'reversed', true, 'already_reversed', true,
      'payout_id', v_payout.id, 'reversal_entry_id', v_payout.reversal_entry_id
    );
  END IF;

  IF v_payout.status = 'sent' THEN
    RAISE EXCEPTION 'Payout % has already been SENT; it cannot be reversed. A sent payout means the member was paid.',
      v_payout.id USING ERRCODE = '22023';
  END IF;

  -- IN FLIGHT. 'sending' means a dispatcher claimed this payout and its send
  -- outcome is not known: the money MAY already have left. Reversing now credits
  -- the member's wallet while the mobile-money transfer is still pending, and if
  -- it then lands the member is paid twice with no way to claw it back.
  --
  -- The guard stays. p_confirm_not_sent is the one documented way past it, and it
  -- means "the provider has told us this transfer never happened", which is a
  -- fact a caller can only have from the provider's own hard-failure verdict.
  -- Passing it speculatively re-creates the double-pay hole, so it is opt-in.
  IF v_payout.status = 'sending' AND NOT COALESCE(p_confirm_not_sent, FALSE) THEN
    RAISE EXCEPTION 'Payout % is still in flight (sending); it cannot be reversed unless the provider has confirmed the transfer never happened.',
      v_payout.id USING ERRCODE = '22023';
  END IF;

  IF v_payout.reversal_entry_id IS NOT NULL THEN
    -- Already refunded under a status this function did not expect. Two refunds
    -- is money out of the SACCO's pocket, so stop and let a human look.
    RAISE EXCEPTION 'Payout % already carries reversal entry %; refusing to reverse twice',
      v_payout.id, v_payout.reversal_entry_id USING ERRCODE = '22023';
  END IF;

  IF v_payout.status = 'cancelled' THEN
    -- Cancelled means nothing was ever sent, but the ledger debit still has to
    -- come back. Fall through and reverse it.
    NULL;
  END IF;

  -- The withdrawal's own lines: member wallet debited, cash credited.
  SELECT jl.account_id, jl.member_id, jl.debit, jl.credit
  INTO v_original
  FROM kunity.journal_lines jl
  WHERE jl.journal_entry_id = v_payout.journal_entry_id
    AND jl.member_id = v_payout.member_id
  ORDER BY jl.debit DESC NULLS LAST
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payout % references journal entry % which has no member line; cannot reverse',
      v_payout.id, v_payout.journal_entry_id;
  END IF;

  SELECT a.id INTO v_cash_id
  FROM kunity.accounts a
  WHERE a.organization_id = v_payout.organization_id
    AND a.member_id IS NULL
    AND a.code = 'SYS-WALLET-01'
    AND a.deleted_at IS NULL
    AND a.is_active IS TRUE
  ORDER BY a.is_system DESC, a.created_at ASC
  LIMIT 1;

  IF v_cash_id IS NULL THEN
    RAISE EXCEPTION 'Missing organizational cash account SYS-WALLET-01 for organization %',
      v_payout.organization_id USING ERRCODE = '22023';
  END IF;

  v_currency := COALESCE(v_payout.currency, 'UGX');
  v_actor := kunity._profile_or_null(NULL);

  INSERT INTO kunity.journal_entries (
    organization_id, reference, description, source_module, created_by, created_at, updated_at
  ) VALUES (
    v_payout.organization_id,
    'RV-' || upper(replace(gen_random_uuid()::text, '-', '')),
    'Payout reversal (payout ' || left(v_payout.id::text, 8) || '): ' ||
      COALESCE(left(p_reason, 120), 'provider refused'),
    'payout_reversal', v_actor, NOW(), NOW()
  )
  RETURNING id INTO v_entry_id;

  -- Mirror image of the withdrawal: the member is made whole, the cash the
  -- withdrawal credited is taken back.
  INSERT INTO kunity.journal_lines (
    journal_entry_id, account_id, member_id, line_type, debit, credit, description, created_at, updated_at
  ) VALUES (
    v_entry_id, v_payout.account_id, v_payout.member_id, 'reversal',
    0, v_payout.amount, 'Reversal: failed withdrawal returned to member', NOW(), NOW()
  );

  INSERT INTO kunity.journal_lines (
    journal_entry_id, account_id, member_id, line_type, debit, credit, description, created_at, updated_at
  ) VALUES (
    v_entry_id, v_cash_id, NULL, 'reversal',
    v_payout.amount, 0, 'Reversal: cash not paid out', NOW(), NOW()
  );

  -- Add in the statement, never write an absolute value read earlier.
  UPDATE kunity.accounts
  SET cached_balance = COALESCE(cached_balance, 0) + v_payout.amount, updated_at = NOW()
  WHERE id = v_payout.account_id;

  UPDATE kunity.sacco_wallets
  SET balance = COALESCE(balance, 0) + v_payout.amount, last_updated = NOW()
  WHERE organization_id = v_payout.organization_id AND deleted_at IS NULL;

  UPDATE kunity.withdrawal_payouts
  SET status = 'failed',
      provider = COALESCE(p_provider, provider),
      provider_ref = COALESCE(p_provider_ref, provider_ref),
      failed_at = NOW(),
      failure_reason = left(COALESCE(NULLIF(btrim(p_reason), ''), 'provider refused the payout'), 200),
      reversal_entry_id = v_entry_id,
      updated_at = NOW()
  WHERE id = v_payout.id;

  v_result := jsonb_build_object(
    'success', true, 'reversed', true, 'already_reversed', false,
    'payout_id', v_payout.id, 'reversal_entry_id', v_entry_id,
    'account_id', v_payout.account_id, 'amount', v_payout.amount, 'currency', v_currency
  );

  PERFORM kunity._money_audit(
    v_payout.organization_id, v_actor, 'money.payout_reversed', 'withdrawal_payout', v_payout.id,
    'Failed payout reversed: ' || v_payout.amount::text || ' ' || v_currency ||
      ' returned to member ' || left(v_payout.member_id::text, 8),
    v_result, NULL, NULL
  );

  RETURN v_result;
END;
$fn$;

REVOKE ALL ON FUNCTION kunity.reverse_failed_payout(UUID, TEXT, TEXT, TEXT, BOOLEAN)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.reverse_failed_payout(UUID, TEXT, TEXT, TEXT, BOOLEAN)
  TO service_role;

COMMENT ON FUNCTION kunity.reverse_failed_payout(UUID, TEXT, TEXT, TEXT, BOOLEAN) IS
  'Reverses the ledger debit of a withdrawal whose payout could not be sent. Idempotent on the payout id. Refuses a sent payout, and refuses an in-flight (sending) payout unless p_confirm_not_sent is TRUE, which asserts the provider confirmed the transfer never happened.';

COMMIT;

-- ----------------------------------------------------------------------------
-- 2. settle_payout_from_notification: pass the provider's verdict through, and
--    refuse to resurrect a payout that was already refunded.
--
--    Separate transaction: it references the new 5-argument function above, and
--    PostgreSQL will not resolve it in the same transaction that created it.
-- ----------------------------------------------------------------------------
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
    IF v_payout.status = 'sent' THEN
      RETURN jsonb_build_object(
        'success', true,
        'payout_id', v_payout.id,
        'status', 'sent',
        'already_settled', true
      );
    END IF;

    -- RESURRECTION GUARD (round 22).
    -- The member has already been made whole: a reversal entry exists. Marking
    -- the row 'sent' now would say "refunded AND paid" in the same row and would
    -- erase the failure_reason that flagged it for reconciliation.
    --
    -- The underlying event is real money: the provider says it paid a withdrawal
    -- we already refunded, which is a double payment. Do not paper over it —
    -- surface it, like the "sent then reported failed" case below.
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
      'already_settled', v_payout.status = 'sent'
    );
  END IF;

  -- ----------------------------------------------------------------- failed --
  IF v_payout.status = 'sent' THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Payout is already recorded as sent; refusing to reverse a paid withdrawal',
      'payout_id', v_payout.id,
      'status', v_payout.status,
      'needs_review', true
    );
  END IF;

  -- The provider has just told us this transfer failed. That is precisely the
  -- fact p_confirm_not_sent exists to carry: the row is 'sending' (a dispatcher
  -- claimed it) but there is no transfer in the air any more. Without the flag
  -- this call raises and the member's money is stranded forever.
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
