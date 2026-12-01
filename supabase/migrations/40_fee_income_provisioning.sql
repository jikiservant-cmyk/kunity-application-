-- ============================================================================
-- 40_fee_income_provisioning.sql
--
-- Fixes the one gap migration 39 left in the payment path.
--
-- THE DEFECT (found in the fourth adversarial round, on the live database)
--   kunity.process_najiki_webhook(p_fee => ...) needs an income account to book
--   a processing fee to. It looks for one with:
--
--       code ILIKE 'FEE%' OR name ILIKE '%Fee%' OR name ILIKE '%Charge%'
--
--   39 taught the engine how to self-provision the CASH account
--   (_org_cash_account) and the ACTIVATION FEE account (_org_income_account),
--   but not this one. It still RAISEs:
--
--       'Missing processing-fee income account for organization ... '
--
--   `p_fee` comes straight from the inbound webhook payload
--   (app/api/webhooks/najiki/route.ts: `fee = 0` default, taken from
--   payloadData). Verified live: no organization has a fee income account, so
--   the FIRST fee-bearing callback a SACCO receives raises, the whole
--   transaction rolls back, and the route answers 500. The member's money was
--   collected by the gateway and did not reach their balance.
--
--   39 deliberately fails closed here rather than posting the gross amount minus
--   a fee it cannot book - that is the right call, and it is preserved. What was
--   missing is the provisioning that makes the closed door rare.
--
-- WHAT THIS DOES
--   1. Backfills a 'FEE-INC' income account for every organization that lacks
--      one (idempotent, additive, no row deleted).
--   2. Replaces process_najiki_webhook_pre_currency_hardening() so a fee-bearing
--      payment provisions that account on demand, exactly like ACT_FEE. A brand
--      new organization therefore never has to be patched by hand.
--
--   The function body is otherwise IDENTICAL to the 39 version - every guard
--   (amount, currency, type, activation minimum, replay, suspended membership)
--   is byte-for-byte the same. Only the fee-account lookup changed.
--
-- ROLLBACK
--   Re-apply the definition from 39_payment_ledger_recovery.sql (CREATE OR
--   REPLACE, no data change needed) and, if desired, delete the FEE-INC rows
--   that have no journal lines.
-- ============================================================================
BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Backfill. Matches the engine's own lookup predicate, so it can never
--    create a row the engine would not find.
-- ---------------------------------------------------------------------------
INSERT INTO kunity.accounts (
  organization_id, member_id, name, code, account_category,
  currency, cached_balance, is_active, is_system
)
SELECT o.id, NULL, 'Processing Fee Income', 'FEE-INC',
       'income', 'UGX', 0, true, true
FROM kunity.organizations o
WHERE NOT EXISTS (
  SELECT 1 FROM kunity.accounts a
  WHERE a.organization_id = o.id
    AND a.member_id IS NULL
    AND a.account_category = 'income'
    AND a.is_active
    AND a.is_system
    AND a.deleted_at IS NULL
    AND a.code <> 'ACT_FEE'
    AND (a.code ILIKE 'FEE%' OR a.name ILIKE '%Fee%' OR a.name ILIKE '%Charge%')
);

-- ---------------------------------------------------------------------------
-- 2. The engine. Identical to 39 except the fee-income lookup, which now
--    self-provisions instead of only searching.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION kunity.process_najiki_webhook_pre_currency_hardening(
  p_reference text,
  p_status text,
  p_amount numeric,
  p_external_entity_id text,
  p_payment_type text,
  p_payload jsonb,
  p_fee numeric DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'kunity', 'pg_temp'
AS $function$
DECLARE
  v_pr kunity.payment_requests%ROWTYPE;
  v_new_status kunity.payment_requests.status%TYPE;
  v_is_success boolean;
  v_is_failure boolean;
  v_fee numeric;
  v_net numeric;
  v_type text;
  v_is_activation boolean;
  v_currency text;
  v_payload_currency text;
  v_cash_id uuid;
  v_member_account_id uuid;
  v_activation_income_id uuid;
  v_fee_income_id uuid;
  v_journal_entry_id uuid;
  v_payload jsonb;
BEGIN
  v_is_success := lower(btrim(COALESCE(p_status, ''))) IN ('success', 'successful');
  v_is_failure := lower(btrim(COALESCE(p_status, ''))) IN ('failed', 'failure', 'cancelled', 'canceled', 'expired', 'rejected');

  IF p_amount IS NOT NULL AND p_amount <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid amount');
  END IF;
  IF p_fee IS NOT NULL AND (p_fee < 0 OR (p_amount IS NOT NULL AND p_fee > p_amount)) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid fee');
  END IF;

  SELECT * INTO v_pr
  FROM kunity.payment_requests
  WHERE internal_reference = p_reference
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unknown payment reference');
  END IF;

  IF v_pr.provider::text <> 'najiki' OR v_pr.direction <> 'inbound' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payment request is not an inbound Najiki request', 'payment_request_id', v_pr.id);
  END IF;

  IF v_pr.status::text IN ('success', 'failed') OR v_pr.journal_entry_id IS NOT NULL THEN
    RETURN jsonb_build_object(
      'message', 'Already processed',
      'payment_request_id', v_pr.id,
      'status', v_pr.status::text,
      'journal_entry_id', v_pr.journal_entry_id
    );
  END IF;

  v_payload := COALESCE(p_payload, v_pr.payload, '{}'::jsonb);
  IF p_external_entity_id IS NOT NULL AND jsonb_typeof(v_payload) = 'object' THEN
    v_payload := v_payload || jsonb_build_object('_external_entity_id', p_external_entity_id);
  END IF;

  IF NOT v_is_success AND NOT v_is_failure THEN
    UPDATE kunity.payment_requests SET payload = v_payload WHERE id = v_pr.id;
    RETURN jsonb_build_object('message', 'Intermediate status recorded; awaiting final status', 'payment_request_id', v_pr.id);
  END IF;

  IF NOT v_is_success THEN
    v_new_status := 'failed';
    UPDATE kunity.payment_requests
    SET status = v_new_status, payload = v_payload, completed_at = CURRENT_TIMESTAMP
    WHERE id = v_pr.id;
    RETURN jsonb_build_object('message', 'Payment failed, updated status', 'payment_request_id', v_pr.id);
  END IF;

  IF p_amount IS NULL OR ABS(COALESCE(v_pr.amount, 0) - p_amount) > 0.01 THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Amount mismatch: collected amount differs from the payment intent',
      'stored_amount', v_pr.amount,
      'webhook_amount', p_amount
    );
  END IF;

  v_currency := UPPER(COALESCE(NULLIF(BTRIM(v_pr.currency), ''), 'UGX'));
  v_payload_currency := NULLIF(UPPER(BTRIM(COALESCE(p_payload->>'currency', ''))), '');
  IF v_payload_currency IS NOT NULL AND v_payload_currency <> v_currency THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Currency mismatch: collected currency differs from the payment intent',
      'stored_currency', v_currency,
      'webhook_currency', v_payload_currency
    );
  END IF;

  IF v_currency <> 'UGX' THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Currency mismatch: this ledger only posts UGX payments',
      'stored_currency', v_currency
    );
  END IF;

  v_type := COALESCE(NULLIF(LOWER(BTRIM(v_pr.payment_type)), ''), 'deposit');
  IF NULLIF(BTRIM(COALESCE(p_payment_type, '')), '') IS NOT NULL
     AND LOWER(BTRIM(p_payment_type)) <> v_type
     AND NOT (v_pr.internal_reference LIKE 'PAY-ACT-%' AND LOWER(BTRIM(p_payment_type)) = 'account_activation') THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Payment type mismatch: webhook type differs from the stored intent',
      'stored_type', v_type,
      'webhook_type', p_payment_type
    );
  END IF;

  v_is_activation := (v_type = 'account_activation' OR v_pr.internal_reference LIKE 'PAY-ACT-%');
  IF v_is_activation AND v_currency <> 'UGX' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Activation payments must be in UGX', 'currency', v_currency);
  END IF;
  IF NOT v_is_activation AND v_type NOT IN ('deposit', 'buy_sms') THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Unrecognized payment type - held for review',
      'payment_type', v_type,
      'payment_request_id', v_pr.id
    );
  END IF;
  IF v_is_activation AND v_pr.member_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Activation request has no member_id', 'payment_request_id', v_pr.id);
  END IF;

  v_fee := COALESCE(p_fee, 0);
  v_net := p_amount - v_fee;
  IF v_is_activation AND p_amount < kunity.activation_fee_minimum() THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Activation payment is below the activation fee minimum',
      'amount', p_amount,
      'minimum', kunity.activation_fee_minimum()
    );
  END IF;

  v_new_status := 'success';
  UPDATE kunity.payment_requests
  SET status = v_new_status,
      payload = v_payload,
      amount = p_amount,
      fee = v_fee,
      completed_at = CURRENT_TIMESTAMP
  WHERE id = v_pr.id;

  IF v_type = 'buy_sms' THEN
    RETURN jsonb_build_object('message', 'SMS top-up recorded', 'payment_request_id', v_pr.id);
  END IF;

  v_cash_id := kunity._org_cash_account(v_pr.organization_id);
  IF v_cash_id IS NULL THEN
    RAISE EXCEPTION 'Missing active system cash/wallet asset account for organization %', v_pr.organization_id;
  END IF;

  IF v_is_activation THEN
    v_activation_income_id := kunity._org_income_account(
      v_pr.organization_id, 'ACT_FEE', 'Activation Fee Income');
    IF v_activation_income_id IS NULL THEN
      RAISE EXCEPTION 'Missing activation fee income account (code ACT_FEE) for organization %', v_pr.organization_id;
    END IF;
  END IF;

  -- FIX (this migration): find-or-create, exactly like ACT_FEE.
  IF v_fee > 0 THEN
    v_fee_income_id := kunity._org_income_account(
      v_pr.organization_id, 'FEE-INC', 'Processing Fee Income');
    IF v_fee_income_id IS NULL THEN
      RAISE EXCEPTION 'Missing processing-fee income account for organization % (fee % cannot be posted)', v_pr.organization_id, v_fee;
    END IF;
  END IF;

  IF v_is_activation THEN
    INSERT INTO kunity.journal_entries (organization_id, reference, description, entry_date, source_module)
    VALUES (v_pr.organization_id, v_pr.internal_reference, 'Account activation fee', CURRENT_DATE, 'najiki_webhook')
    RETURNING id INTO v_journal_entry_id;

    INSERT INTO kunity.journal_lines (journal_entry_id, account_id, member_id, line_type, debit, credit, description)
    VALUES (v_journal_entry_id, v_cash_id, NULL, 'other', p_amount, 0, 'Activation payment received');
    INSERT INTO kunity.journal_lines (journal_entry_id, account_id, member_id, line_type, debit, credit, description)
    VALUES (v_journal_entry_id, v_activation_income_id, v_pr.member_id, 'other', 0, v_net, 'Activation fee income');
    IF v_fee > 0 THEN
      INSERT INTO kunity.journal_lines (journal_entry_id, account_id, member_id, line_type, debit, credit, description)
      VALUES (v_journal_entry_id, v_fee_income_id, NULL, 'fee', 0, v_fee, 'Processing fee income');
    END IF;

    UPDATE kunity.payment_requests SET journal_entry_id = v_journal_entry_id WHERE id = v_pr.id;

    IF NOT EXISTS (
      SELECT 1 FROM kunity.members m
      WHERE m.id = v_pr.member_id
        AND m.organization_id = v_pr.organization_id
        AND m.deleted_at IS NULL
        AND m.status IN ('suspended', 'closed', 'rejected')
    ) THEN
    UPDATE kunity.member_savings ms
    SET status = 'active'
    WHERE ms.id IN (
      SELECT DISTINCT ON (ms2.savings_product_id) ms2.id
      FROM kunity.member_savings ms2
      WHERE ms2.organization_id = v_pr.organization_id
        AND ms2.member_id = v_pr.member_id
        AND ms2.deleted_at IS NULL
        AND ms2.status IS DISTINCT FROM 'active'
        AND NOT EXISTS (
          SELECT 1 FROM kunity.member_savings a3
          WHERE a3.organization_id = ms2.organization_id
            AND a3.member_id = ms2.member_id
            AND a3.savings_product_id IS NOT DISTINCT FROM ms2.savings_product_id
            AND a3.status = 'active'
            AND a3.deleted_at IS NULL
        )
      ORDER BY ms2.savings_product_id, ms2.created_at, ms2.id
    );

    UPDATE kunity.accounts a
    SET is_active = true
    WHERE a.organization_id = v_pr.organization_id
      AND a.member_id = v_pr.member_id
      AND a.account_category = 'liability'
      AND a.deleted_at IS NULL
      AND a.is_active IS DISTINCT FROM true
      AND a.id IN (
        SELECT ms.account_id FROM kunity.member_savings ms
        WHERE ms.organization_id = v_pr.organization_id
          AND ms.member_id = v_pr.member_id
          AND ms.deleted_at IS NULL
          AND ms.status = 'active'
          AND ms.account_id IS NOT NULL
      );
    END IF;

    RETURN jsonb_build_object(
      'message', 'Account activation successful',
      'payment_request_id', v_pr.id,
      'member_id', v_pr.member_id,
      'journal_entry_id', v_journal_entry_id,
      'gross_amount', p_amount,
      'fee', v_fee,
      'net_amount', v_net
    );
  END IF;

  IF v_type = 'deposit' THEN
    IF v_pr.member_id IS NULL THEN
      RAISE EXCEPTION 'Missing member_id for payment request %', v_pr.id;
    END IF;

    SELECT a.id INTO v_member_account_id
    FROM kunity.member_savings ms
    JOIN kunity.accounts a ON a.id = ms.account_id
    WHERE ms.organization_id = v_pr.organization_id
      AND ms.member_id = v_pr.member_id
      AND ms.deleted_at IS NULL
      AND a.organization_id = v_pr.organization_id
      AND a.member_id = v_pr.member_id
      AND a.account_category IN ('liability', 'asset', 'equity')
      AND a.deleted_at IS NULL
    ORDER BY a.is_active DESC, ms.created_at
    LIMIT 1;

    IF v_member_account_id IS NULL THEN
      SELECT id INTO v_member_account_id
      FROM kunity.accounts
      WHERE organization_id = v_pr.organization_id
        AND member_id = v_pr.member_id
        AND deleted_at IS NULL
        AND account_category = 'liability'
      ORDER BY is_active DESC, created_at
      LIMIT 1;
    END IF;
    IF v_member_account_id IS NULL THEN
      RAISE EXCEPTION 'Missing active member liability account for member %', v_pr.member_id;
    END IF;

    INSERT INTO kunity.journal_entries (organization_id, reference, description, entry_date, source_module)
    VALUES (v_pr.organization_id, v_pr.internal_reference, 'Najiki webhook deposit', CURRENT_DATE, 'najiki_webhook')
    RETURNING id INTO v_journal_entry_id;

    INSERT INTO kunity.journal_lines (journal_entry_id, account_id, member_id, line_type, debit, credit, description)
    VALUES (v_journal_entry_id, v_cash_id, NULL, 'deposit', p_amount, 0, 'Gross deposit received');
    INSERT INTO kunity.journal_lines (journal_entry_id, account_id, member_id, line_type, debit, credit, description)
    VALUES (v_journal_entry_id, v_member_account_id, v_pr.member_id, 'deposit', 0, v_net, 'Member net deposit');
    IF v_fee > 0 THEN
      INSERT INTO kunity.journal_lines (journal_entry_id, account_id, member_id, line_type, debit, credit, description)
      VALUES (v_journal_entry_id, v_fee_income_id, NULL, 'fee', 0, v_fee, 'Processing fee income');
    END IF;

    UPDATE kunity.payment_requests SET journal_entry_id = v_journal_entry_id WHERE id = v_pr.id;
    UPDATE kunity.accounts
    SET cached_balance = COALESCE(cached_balance, 0) + v_net
    WHERE id = v_member_account_id;

    RETURN jsonb_build_object(
      'message', 'Success recorded. Journal entries created.',
      'payment_request_id', v_pr.id,
      'journal_entry_id', v_journal_entry_id,
      'member_account_id', v_member_account_id,
      'gross_amount', p_amount,
      'fee', v_fee,
      'net_amount', v_net
    );
  END IF;

  RETURN jsonb_build_object('success', false, 'error', 'Unsupported payment type', 'payment_request_id', v_pr.id);
END;
$function$;

-- Re-assert lockdown (CREATE OR REPLACE does not change grants, but state it).
REVOKE ALL ON FUNCTION kunity.process_najiki_webhook_pre_currency_hardening(text, text, numeric, text, text, jsonb, numeric)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.process_najiki_webhook_pre_currency_hardening(text, text, numeric, text, text, jsonb, numeric)
  TO service_role;

COMMIT;
