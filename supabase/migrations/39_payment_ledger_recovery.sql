-- ============================================================================
-- 39_payment_ledger_recovery.sql
--
-- Fixes the five defects found in the 2026-11-30 audit that stop real Mobile
-- Money from becoming money in a member's account.
--
-- WHY THIS IS NEEDED
--   kunity.process_najiki_webhook() is the only function that turns a NaJiki
--   payment into a member balance. It refuses to post ANY deposit or activation
--   unless it can find:
--       (a) an org-level cash account  (member_id IS NULL, is_system, asset)
--       (b) a member savings account   (liability, active, via member_savings)
--   Neither existed, and nothing in the application ever created them. Every
--   paid deposit was therefore rejected and rolled back.
--
-- WHAT THIS DOES  (all additive / idempotent — NO row is ever deleted)
--   1. Adds kunity._org_cash_account(): finds or self-provisions (a).
--      This helper does NOT exist in this database, even though migration 21
--      calls kunity._org_system_account() — so it is created here from scratch.
--   2. Replaces process_najiki_webhook_pre_currency_hardening() to use it, so
--      (a) can never block a payment again.
--   3. Fixes the activation branch: it now flips member_savings
--      frozen -> active and accounts.is_active -> true. Before, it only touched
--      rows that were ALREADY active, so it reported "Account activation
--      successful" while leaving the account locked.
--   4. Backfills (a) for every existing organization, and (b) for every member
--      whose savings account is not yet a liability account. Existing balances
--      are never moved — only the account's category and its link change.
--   5. Stops signup from skipping the activation gate:
--        * sync_kuntiy_member_from_admin_profile() now inserts 'pending'
--          (was hard-coded 'active'), and no longer overwrites the status of an
--          existing member (it used to re-activate suspended members).
--        * handle_sacco_member_signup() / sync_member_id_to_admin_profile()
--          referenced a misspelled "kuntiy" schema and failed silently/at all.
--   6. Adds the missing index on kunity.payment_requests(internal_reference) —
--      every webhook and every status poll does a full table scan without it.
--
-- ROLLBACK
--   All functions are CREATE OR REPLACE, so re-running an older definition and
--   reversing items 1/4 with DELETE ... WHERE is_system AND code='SYS-WALLET-01'
--   (only if it has no journal lines) returns the previous state. Items 2/3/5
--   are pure function definitions and can be restored by re-applying the prior
--   CREATE OR REPLACE from the live definition.
-- ============================================================================
BEGIN;

-- ---------------------------------------------------------------------------
-- 0. Schema precondition.
--    kunity.accounts.deleted_at exists in the live project but is not created by
--    any migration in this repository (the same is true of member_savings).
--    Add it here so this file (and every function below that soft-delete-filters
--    accounts) applies cleanly on a database built only from this folder.
-- ---------------------------------------------------------------------------
ALTER TABLE kunity.accounts
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE kunity.member_savings
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz;

-- kunity.accounts.account_category is an ENUM in the live project and TEXT in a
-- schema built from this folder. Both accept the literals used below, but a
-- text-only database would accept an arbitrary category, and the engine below
-- would then credit an account that is not a member liability. Pin the domain.
DO $guard$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'kunity' AND t.typname = 'account_category'
  ) AND NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'kunity.accounts'::regclass
      AND conname = 'accounts_account_category_check'
  ) THEN
    ALTER TABLE kunity.accounts
      ADD CONSTRAINT accounts_account_category_check
      CHECK (account_category IN ('asset', 'liability', 'equity', 'income', 'expense'));
  END IF;
END
$guard$;

-- ---------------------------------------------------------------------------
-- 1. Organizational cash account: find, or self-provision one per org.
--    Mirrors the intent of migration 21's _org_system_account() (absent here).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION kunity._org_cash_account(p_organization_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'kunity', 'pg_temp'
AS $function$
DECLARE
  v_id uuid;
BEGIN
  -- 1. Preferred: an existing system wallet/cash asset account.
  SELECT a.id INTO v_id
  FROM kunity.accounts a
  WHERE a.organization_id = p_organization_id
    AND a.member_id IS NULL
    AND a.account_category = 'asset'
    AND a.is_active
    AND a.is_system
    AND a.deleted_at IS NULL
    AND (a.code ILIKE '%WALLET%' OR a.code ILIKE '%CASH%'
         OR a.name ILIKE '%WALLET%' OR a.name ILIKE '%CASH%')
  ORDER BY a.code
  LIMIT 1;

  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;

  -- 2. Any active system asset account of the org is an acceptable cash pool.
  SELECT a.id INTO v_id
  FROM kunity.accounts a
  WHERE a.organization_id = p_organization_id
    AND a.member_id IS NULL
    AND a.account_category = 'asset'
    AND a.is_active
    AND a.is_system
    AND a.deleted_at IS NULL
  ORDER BY a.code
  LIMIT 1;

  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;

  -- 3. Self-provision. Attempt the insert; if another transaction won the race,
  --    fall through to a re-select instead of raising.
  BEGIN
    INSERT INTO kunity.accounts (
      organization_id, member_id, name, code, account_category,
      currency, cached_balance, is_active, is_system
    ) VALUES (
      p_organization_id, NULL, 'Organizational Mobile Money Wallet', 'SYS-WALLET-01',
      'asset', 'UGX', 0, true, true
    )
    RETURNING id INTO v_id;

    RETURN v_id;
  EXCEPTION WHEN others THEN
    SELECT a.id INTO v_id
    FROM kunity.accounts a
    WHERE a.organization_id = p_organization_id
      AND a.member_id IS NULL
      AND a.account_category = 'asset'
      AND a.is_active
      AND a.is_system
      AND a.deleted_at IS NULL
    ORDER BY a.code
    LIMIT 1;

    RETURN v_id;
  END;
END;
$function$;

REVOKE ALL ON FUNCTION kunity._org_cash_account(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity._org_cash_account(uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- 1b. Organizational income account: find, or self-provision one per org.
--     The same flaw as the cash account, one level down: migration 27 created
--     ACT_FEE for the organizations that existed at the time and nothing since.
--     A SACCO onboarded after that could collect an activation fee and then be
--     unable to post it, leaving the member paid-but-not-activated.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION kunity._org_income_account(
  p_organization_id uuid,
  p_code text,
  p_name text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'kunity', 'pg_temp'
AS $function$
DECLARE
  v_id uuid;
BEGIN
  SELECT a.id INTO v_id
  FROM kunity.accounts a
  WHERE a.organization_id = p_organization_id
    AND a.member_id IS NULL
    AND a.code = p_code
    AND a.account_category = 'income'
    AND a.deleted_at IS NULL
  ORDER BY a.is_active DESC, a.is_system DESC
  LIMIT 1;

  IF v_id IS NOT NULL THEN
    -- Repair a dormant/soft-disabled income account rather than failing a
    -- payment that has already been collected.
    --
    -- This UPDATE re-enters the accounts_one_system_per_code predicate
    -- (is_active becomes true). If a second ACTIVE row for the same code somehow
    -- exists, the UPDATE would raise and take the member's payment down with it.
    -- Settle that case instead: leave the row dormant when another active one is
    -- already there, so the payment still posts to a consistent account.
    IF EXISTS (
      SELECT 1 FROM kunity.accounts o
      WHERE o.organization_id = p_organization_id
        AND o.member_id IS NULL
        AND o.code = p_code
        AND o.id <> v_id
        AND o.is_active AND o.deleted_at IS NULL
    ) THEN
      RETURN v_id;
    END IF;

    BEGIN
      UPDATE kunity.accounts
      SET is_active = true, is_system = true, deleted_at = NULL
      WHERE id = v_id AND (is_active IS NOT TRUE OR is_system IS NOT TRUE OR deleted_at IS NOT NULL);
    EXCEPTION WHEN unique_violation THEN
      NULL;  -- a concurrent activation won; the existing active row is fine
    END;
    RETURN v_id;
  END IF;

  BEGIN
    INSERT INTO kunity.accounts (
      organization_id, member_id, name, code, account_category,
      currency, cached_balance, is_active, is_system
    ) VALUES (
      p_organization_id, NULL, p_name, p_code, 'income', 'UGX', 0, true, true
    )
    RETURNING id INTO v_id;
    RETURN v_id;
  EXCEPTION WHEN others THEN
    SELECT a.id INTO v_id
    FROM kunity.accounts a
    WHERE a.organization_id = p_organization_id
      AND a.member_id IS NULL
      AND a.code = p_code
      AND a.deleted_at IS NULL
    LIMIT 1;
    RETURN v_id;
  END;
END;
$function$;

REVOKE ALL ON FUNCTION kunity._org_income_account(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity._org_income_account(uuid, text, text) TO service_role;

-- ---------------------------------------------------------------------------
-- 2 + 3. The money engine.
--    Reproduces the live process_najiki_webhook_pre_currency_hardening() exactly,
--    with two changes:
--      * the cash-account lookup is delegated to kunity._org_cash_account()
--        (fix: it previously RAISEd whenever no account existed yet);
--      * the activation branch activates the member's frozen savings row and
--        its account (fix: it previously only touched already-active rows).
--    Every verification the live function performs is preserved verbatim:
--    amount tolerance, currency, payment-type match, activation minimum,
--    failed/intermediate handling, and idempotent replay.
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

  -- Every SACCO account is UGX (kunity.accounts.currency DEFAULT 'UGX'), so a
  -- callback for a non-UGX intent must never be posted into it. The HTTP route
  -- already refuses these (test/money-engine-webhook-adversarial-tests.mjs), but
  -- that guard is in TypeScript: anything calling this RPC directly with the
  -- service role would bypass it. Refuse here too, so the rule survives both
  -- entry points. This ONLY rejects a genuinely mismatched intent — a normal
  -- UGX callback is unaffected.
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
  -- The migration-25 trigger now synchronizes pending member status in this transaction.

  IF v_type = 'buy_sms' THEN
    RETURN jsonb_build_object('message', 'SMS top-up recorded', 'payment_request_id', v_pr.id);
  END IF;

  -- FIX (item 2): find or self-provision the org cash account instead of
  -- RAISEing when the books have no wallet account yet.
  v_cash_id := kunity._org_cash_account(v_pr.organization_id);
  IF v_cash_id IS NULL THEN
    RAISE EXCEPTION 'Missing active system cash/wallet asset account for organization %', v_pr.organization_id;
  END IF;

  IF v_is_activation THEN
    -- FIX (item 2b): ACT_FEE used to be created for the organizations that
    -- existed when a migration ran, and never again. Any SACCO onboarded after
    -- that could take activation money and then fail to post it. Find-or-create.
    v_activation_income_id := kunity._org_income_account(
      v_pr.organization_id, 'ACT_FEE', 'Activation Fee Income');
    IF v_activation_income_id IS NULL THEN
      RAISE EXCEPTION 'Missing activation fee income account (code ACT_FEE) for organization %', v_pr.organization_id;
    END IF;
  END IF;

  IF v_fee > 0 THEN
    SELECT id INTO v_fee_income_id
    FROM kunity.accounts
    WHERE organization_id = v_pr.organization_id
      AND account_category = 'income' AND is_active AND is_system AND deleted_at IS NULL
      AND code <> 'ACT_FEE'
      AND (code ILIKE 'FEE%' OR name ILIKE '%Fee%' OR name ILIKE '%Charge%')
    ORDER BY code
    LIMIT 1;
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

    -- FIX (item 3): unlock the member's savings plans. The previous version
    -- filtered on status = 'active', but open-account creates them 'frozen', so
    -- nothing was ever unlocked and the dashboard stayed behind the paywall.
    --
    -- The partial unique index member_savings_one_active_per_product allows only
    -- ONE active row per (org, member, savings_product). A member may hold a
    -- frozen duplicate for a product that is already active, so activating every
    -- row would raise a unique violation and roll the whole payment back.
    -- Activate at most one row per product, and never a product that is already
    -- active.
    -- A suspended or closed membership must NOT be unlocked by paying a fee.
    -- activation_member_on_activation_payment() only promotes 'pending' -> 'active',
    -- so for a suspended member the fee posts but the membership stays suspended;
    -- unlocking the accounts here would hand them a working dashboard anyway.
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

    -- Unlock the accounts behind every now-active plan (this also repairs any
    -- active plan whose account was left frozen by the old code path).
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

    -- Prefer the member's linked savings account, but accept a 'liability'
    -- member account as well (member accounts are liability by double-entry).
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

-- Re-assert lockdown on the engine (unchanged grants, made explicit).
REVOKE ALL ON FUNCTION kunity.process_najiki_webhook_pre_currency_hardening(text, text, numeric, text, text, jsonb, numeric)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.process_najiki_webhook_pre_currency_hardening(text, text, numeric, text, text, jsonb, numeric)
  TO service_role;

-- The public entry point. Re-declared here (identical to the live definition) so
-- this migration can be applied to any database and leave a consistent pair.
CREATE OR REPLACE FUNCTION kunity.process_najiki_webhook(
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
SET search_path TO 'pg_catalog', 'public', 'kunity', 'pg_temp'
AS $function$
DECLARE
  v_payload jsonb := COALESCE(p_payload, '{}'::jsonb);
BEGIN
  -- NaJiki nests currency under `data`; lift it so the inner function's
  -- currency check compares against the stored intent.
  IF jsonb_typeof(v_payload->'data') = 'object'
     AND (v_payload->'data') ? 'currency' THEN
    v_payload := jsonb_set(v_payload, '{currency}', v_payload->'data'->'currency', true);
  END IF;
  RETURN kunity.process_najiki_webhook_pre_currency_hardening(
    p_reference, p_status, p_amount, p_external_entity_id, p_payment_type, v_payload, p_fee
  );
END;
$function$;

REVOKE ALL ON FUNCTION kunity.process_najiki_webhook(text, text, numeric, text, text, jsonb, numeric)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.process_najiki_webhook(text, text, numeric, text, text, jsonb, numeric)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 4a. Backfill: one cash account and one activation-fee income account per org.
--     Both are idempotent: the WHERE NOT EXISTS clauses make a re-run a no-op.
-- ---------------------------------------------------------------------------
INSERT INTO kunity.accounts (
  organization_id, member_id, name, code, account_category,
  currency, cached_balance, is_active, is_system
)
SELECT o.id, NULL, 'Activation Fee Income', 'ACT_FEE',
       'income', 'UGX', 0, true, true
FROM kunity.organizations o
WHERE NOT EXISTS (
  SELECT 1 FROM kunity.accounts a
  WHERE a.organization_id = o.id
    AND a.code = 'ACT_FEE'
    AND a.deleted_at IS NULL
);

INSERT INTO kunity.accounts (
  organization_id, member_id, name, code, account_category,
  currency, cached_balance, is_active, is_system
)
SELECT o.id, NULL, 'Organizational Mobile Money Wallet', 'SYS-WALLET-01',
       'asset', 'UGX', 0, true, true
FROM kunity.organizations o
WHERE NOT EXISTS (
  SELECT 1 FROM kunity.accounts a
  WHERE a.organization_id = o.id
    AND a.member_id IS NULL
    AND a.account_category = 'asset'
    AND a.is_active
    AND a.is_system
    AND a.deleted_at IS NULL
);

-- ---------------------------------------------------------------------------
-- 4b. Backfill: member savings accounts must be 'liability' for double-entry.
--
--   The app created them as 'asset'. Reclassifying keeps the SAME row (and its
--   cached_balance) — nothing is copied or zeroed. The engine above accepts
--   either category, so this is tidy-up rather than a prerequisite; it keeps the
--   books meaningful and matches app/api/member/setup.
--
--   Only rows that are member-owned, non-system and NOT already part of an
--   organization's cash pool are touched.
-- ---------------------------------------------------------------------------
UPDATE kunity.accounts a
SET account_category = 'liability'
FROM kunity.member_savings ms
WHERE ms.account_id = a.id
  AND ms.deleted_at IS NULL
  AND a.member_id IS NOT NULL
  AND a.is_system = false
  AND a.account_category = 'asset';

-- ---------------------------------------------------------------------------
-- 5. Member status vocabulary: 'rejected' was unreachable.
--
--    The live CHECK is (status = ANY ('pending','active','suspended','closed')).
--    But TWO things in the app depend on 'rejected':
--      * POST /api/admin/members { action: 'reject' } writes status='rejected'
--        -> every "Decline" in the admin console is a 500 (live-verified);
--      * /api/auth/profile blocks re-registration by matching status='rejected'
--        -> the guard could never match, so the decline never stuck.
--    Widen the constraint. The old (string) form is dropped by name and the new
--    one added with the same name, so re-running is a no-op.
-- ---------------------------------------------------------------------------
ALTER TABLE kunity.members DROP CONSTRAINT IF EXISTS members_status_check;
ALTER TABLE kunity.members
  ADD CONSTRAINT members_status_check
  CHECK (status IS NULL OR status = ANY (ARRAY[
    'pending'::text, 'active'::text, 'suspended'::text, 'closed'::text,
    'rejected'::text, 'pending_approval'::text
  ]));

-- ---------------------------------------------------------------------------
-- 5. Signup must not skip the activation gate.
-- ---------------------------------------------------------------------------

-- 5a. The member-creating trigger hard-coded status 'active'.
--     New members now start 'pending'. On conflict we deliberately DO NOT touch
--     status: previously an admin_profiles edit reset suspended members to
--     'active' (ON CONFLICT DO UPDATE SET status = EXCLUDED.status).
CREATE OR REPLACE FUNCTION public.sync_kuntiy_member_from_admin_profile()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'kunity', 'pg_temp'
AS $function$
DECLARE
  v_name text;
  v_first text;
  v_last text;
BEGIN
  IF NEW.role::text <> 'member' OR NEW.app_type::text <> 'sacco' THEN
    RETURN NEW;
  END IF;

  v_name := COALESCE(NEW.full_name, NEW.email, NEW.id::text);
  v_first := NULLIF(split_part(v_name, ' ', 1), '');
  v_last := NULLIF(split_part(v_name, ' ', 2), '');

  v_first := COALESCE(v_first, 'User');
  v_last := COALESCE(
    NULLIF(regexp_replace(split_part(v_name, ' ', 2), '^$', '\"\"', 'g'), ''),
    COALESCE(split_part(v_name, ' ', 1), 'User')
  );

  INSERT INTO kunity.members (
    id, organization_id, profile_id, member_number,
    first_name, last_name, other_names, email, status, created_at, updated_at
  ) VALUES (
    NEW.id, NEW.tenant_id::uuid, NEW.id, NEW.id::text,
    v_first, v_last, NULL, NEW.email,
    'pending'::text,          -- was 'active'::text — the activation fee is the gate
    now(), now()
  )
  ON CONFLICT (id) DO UPDATE SET
    organization_id = EXCLUDED.organization_id,
    profile_id      = EXCLUDED.profile_id,
    first_name      = EXCLUDED.first_name,
    last_name       = EXCLUDED.last_name,
    email           = EXCLUDED.email,
    other_names     = EXCLUDED.other_names,
    -- status intentionally NOT updated: never re-activate or un-suspend here.
    updated_at      = now();

  RETURN NEW;
END;
$function$;

-- 5b. This trigger referenced a misspelled "kuntiy" schema, so every signup hit
--     an undefined-table error that was swallowed by its own exception handler.
--     It also runs BEFORE the admin_profiles trigger chain, so its insert is
--     what lands first. Point it at kunity and let it fail closed (no blanket
--     exception handler) so a real error is visible instead of silent.
CREATE OR REPLACE FUNCTION public.handle_sacco_member_signup()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'kunity', 'pg_temp'
AS $function$
DECLARE
  v_app_type text;
  v_role text;
  v_tenant_id text;
  v_full_name text;
  v_first_name text;
  v_last_name text;
  v_member_number text;
BEGIN
  v_app_type := NEW.raw_user_meta_data->>'app_type';
  v_role     := NEW.raw_user_meta_data->>'role';
  v_tenant_id := NEW.raw_user_meta_data->>'tenant_id';
  v_full_name := NEW.raw_user_meta_data->>'full_name';

  IF coalesce(v_app_type, '') <> 'sacco' THEN
    RETURN NEW;
  END IF;
  IF coalesce(v_role, '') <> 'member' THEN
    RETURN NEW;
  END IF;
  IF v_tenant_id IS NULL OR btrim(v_tenant_id) = '' THEN
    RETURN NEW;
  END IF;

  v_first_name := split_part(coalesce(v_full_name, ''), ' ', 1);
  v_last_name  := nullif(regexp_replace(coalesce(v_full_name, ''), '^[^ ]+ ?', ''), '');
  v_member_number := 'M-' || substr(NEW.id::text, 1, 6);

  -- kunity.members (was the non-existent "kuntiy.members").
  -- New members start 'pending'; an existing row is never re-activated here.
  INSERT INTO kunity.members (
    id, organization_id, member_number, first_name, last_name, email,
    status, created_at, updated_at
  ) VALUES (
    NEW.id, v_tenant_id::uuid, v_member_number,
    nullif(v_first_name, ''), coalesce(v_last_name, ''), NEW.email,
    'pending', now(), now()
  )
  ON CONFLICT (id) DO UPDATE SET
    organization_id = excluded.organization_id,
    first_name      = excluded.first_name,
    last_name       = excluded.last_name,
    updated_at      = now();

  -- Create the admin_profiles routing row. The live version of this function had
  -- this statement too, but it was UNREACHABLE: the insert above hit the
  -- "kuntiy.members" typo, raised, and the blanket `exception when others` at the
  -- bottom swallowed it - so the function always returned before reaching here.
  -- With the typo fixed this statement really runs, which is what makes the
  -- join-link signup work end to end.
  --
  -- admin_profiles.role is admin_role_enum (the live column), NOT
  -- admin_profile_role; casting to the wrong enum fails with
  -- "column role is of type admin_role_enum but expression is of type ...".
  -- 'member' exists in both, so nothing is lost by using the column's type.
  -- full_name is the only non-NOT NULL target left, so COALESCE it.
  INSERT INTO public.admin_profiles (
    id, tenant_id, role, email, app_type, full_name, created_at, updated_at
  ) VALUES (
    NEW.id, v_tenant_id, 'member'::public.admin_role_enum, NEW.email,
    'sacco', v_full_name, now(), now()
  )
  ON CONFLICT (id) DO UPDATE SET
    tenant_id  = excluded.tenant_id,
    email      = excluded.email,
    app_type   = excluded.app_type,
    full_name  = COALESCE(excluded.full_name, public.admin_profiles.full_name),
    updated_at = now();

  RETURN NEW;
END;
$function$;

-- 5c. Same misspelled schema, in the trigger that derives members.profile_id.
CREATE OR REPLACE FUNCTION kunity.sync_member_id_to_admin_profile()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'kunity', 'pg_temp'
AS $function$
DECLARE
  v_role_text text;
BEGIN
  SELECT ap.role::text INTO v_role_text
  FROM public.admin_profiles ap
  WHERE ap.id = COALESCE(NEW.profile_id, NEW.id);

  IF v_role_text IS DISTINCT FROM 'member' THEN
    RETURN NEW;
  END IF;

  -- members.profile_id is a FK to kunity.profiles.id (was "kuntiy.profiles").
  IF NEW.profile_id IS NULL THEN
    IF EXISTS (SELECT 1 FROM kunity.profiles p WHERE p.id = NEW.id) THEN
      NEW.profile_id := NEW.id;
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

-- ---------------------------------------------------------------------------
-- 5d. Disarm the legacy LivePay engine.
--
--    kunity.process_livepay_webhook() is the ORIGINAL money engine, still
--    SECURITY DEFINER and still granted to service_role. It is weaker than the
--    engine in every way that matters:
--      * it posts whatever p_amount it is handed (no amount-vs-intent check);
--      * it never compares currency;
--      * it does not check that the request is inbound or a known type.
--    Nothing in the application calls it, and every payment_requests row in the
--    live database belongs to 'najiki' (verified: 82/82), so there is no traffic
--    that can legitimately need it.
--
--    It used to fail closed only by accident: it RAISEs when no org cash account
--    exists, and none existed. The backfill in this migration CREATES those
--    accounts, so leaving it executable would trade a dead function for a live,
--    unvalidated back door into the ledger. Revoke it.
--
--    Non-destructive: the function body is untouched and can be re-granted with
--    GRANT EXECUTE ... TO service_role if a LivePay integration is ever restored.
-- ---------------------------------------------------------------------------
DO $guard$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'kunity' AND p.proname = 'process_livepay_webhook'
  ) THEN
    EXECUTE 'REVOKE ALL ON FUNCTION kunity.process_livepay_webhook(text, text, numeric, numeric, text, jsonb) FROM PUBLIC, anon, authenticated, service_role';
  END IF;
END
$guard$;

-- ---------------------------------------------------------------------------
-- 6. Indexes the money paths actually need.
--    Every webhook looks a payment up by internal_reference; without this it is
--    a sequential scan on every callback and every status poll.
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_payment_requests_internal_reference
  ON kunity.payment_requests (internal_reference);

CREATE INDEX IF NOT EXISTS idx_payment_requests_member_status
  ON kunity.payment_requests (member_id, status);

CREATE INDEX IF NOT EXISTS idx_accounts_org_system
  ON kunity.accounts (organization_id, account_category, is_system)
  WHERE member_id IS NULL AND deleted_at IS NULL;

-- One ACTIVE system account per (organization, code). Without this, two
-- concurrent webhooks can both fail to find a cash account and both insert one,
-- and the organization silently accumulates parallel cash pools that the ledger
-- will only ever post to one of.
--
-- The predicate includes `is_active`, deliberately. If it only excluded
-- soft-deleted rows, a dormant (is_active = false) system account plus an active
-- one would violate the index, and every subsequent INSERT of a system account
-- for that org would start failing on deploy - a new failure mode created by a
-- migration meant to remove one. With `is_active` in the predicate, two dormant
-- rows can coexist (harmless: nothing posts to them) while two live cash pools
-- cannot. _org_income_account() explicitly re-activates a dormant account inside
-- this index's predicate, so it always takes the UPDATE path and never races.
--
-- Still gated: only created when the existing data already satisfies it, so the
-- migration can never fail on a dirty database. Both helpers fall back to a
-- re-select on conflict either way.
DO $guard$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'kunity' AND indexname = 'accounts_one_system_per_code'
  ) AND NOT EXISTS (
    SELECT 1 FROM kunity.accounts
    WHERE is_system AND member_id IS NULL AND deleted_at IS NULL AND is_active
      AND code IS NOT NULL
    GROUP BY organization_id, code
    HAVING count(*) > 1
  ) AND NOT EXISTS (
    -- code is nullable; a NULL code would make the unique index allow unlimited
    -- duplicates. Refuse to build it on such data rather than pretend.
    SELECT 1 FROM kunity.accounts
    WHERE is_system AND member_id IS NULL AND deleted_at IS NULL AND is_active
      AND code IS NULL
  ) THEN
    CREATE UNIQUE INDEX accounts_one_system_per_code
      ON kunity.accounts (organization_id, code)
      WHERE is_system AND member_id IS NULL AND deleted_at IS NULL AND is_active;
  END IF;
END
$guard$;

COMMIT;
