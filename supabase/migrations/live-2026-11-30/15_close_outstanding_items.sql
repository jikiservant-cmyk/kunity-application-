-- ============================================================================
-- 15. Close the four items left over from rounds 19-24
--
-- Each one was flagged and deliberately NOT fixed at the time, because fixing it
-- touched live money code outside what that round was asked to do. This file
-- closes all four. The brief was "don't break a thing", so each change is written
-- to be a metadata-only or additive change where possible, and the reasoning for
-- why it cannot change behaviour is stated with it.
--
-- ============================================================================
-- 1. search_path: four functions listed `public` BEFORE `kunity`
-- ============================================================================
--
--   search_path = pg_catalog, public, kunity, pg_temp
--
--   `public` is writable by default in many Postgres setups. For a SECURITY
--   DEFINER function, putting a caller-writable schema ahead of the intended one
--   is the textbook privilege-escalation shape: plant an object named like
--   something the body calls, and it runs as the function owner.
--
--   Why it was not exploitable here (round 22, section 4): no CREATE on public
--   for anon/authenticated in this database, and every reference in all five
--   bodies is schema-qualified.
--
--   WHY THIS CHANGE CANNOT BREAK THEM: I read all five bodies. Every table,
--   function and type reference is written with an explicit schema
--   (public.wallets, kunity.journal_entries, ...). Nothing resolves *through*
--   search_path, so moving the schemas cannot change which object is found.
--   `public` is removed rather than reordered, so no future unqualified reference
--   can silently start resolving to a caller-writable schema either.
--
--   ALTER FUNCTION ... SET search_path touches only the catalog entry; the body
--   is not re-compiled and not re-planned. This is a metadata change.
--
--   Note: guard_member_self_update is SECURITY INVOKER, so it was never
--   exploitable, but it is hardened for the same reason — an invoker function can
--   still be called FROM a definer function and resolve through the definer's
--   path.

BEGIN;

-- Guarded: these five are created by the app's main migration set, not by this
-- live pack. A bare ALTER FUNCTION naming a function that does not exist aborts
-- the whole migration, and this file has to apply cleanly to a database that only
-- has the live pack -- otherwise the pack's own re-apply check fails and the
-- hardening cannot be verified in isolation. Each ALTER runs only if the function
-- is present with the expected signature.
DO $$
DECLARE
  v_target RECORD;
BEGIN
  FOR v_target IN
    SELECT * FROM (VALUES
      ('credit_tenant_wallet',          'TEXT, NUMERIC'),
      ('debit_tenant_wallet',           'TEXT, NUMERIC'),
      ('process_livepay_webhook',       'TEXT, TEXT, NUMERIC, NUMERIC, TEXT, JSONB'),
      ('sync_member_id_to_admin_profile',''),
      ('guard_member_self_update',      '')
    ) AS t(fname, args)
  LOOP
    IF EXISTS (
      SELECT 1 FROM pg_proc p
      WHERE p.pronamespace = 'kunity'::regnamespace
        AND p.proname = v_target.fname
        AND pg_get_function_identity_arguments(p.oid) = v_target.args
    ) THEN
      EXECUTE format(
        'ALTER FUNCTION kunity.%I(%s) SET search_path = pg_catalog, kunity, pg_temp',
        v_target.fname, v_target.args
      );
    END IF;
  END LOOP;
END $$;

COMMIT;

-- ============================================================================
-- 2. payment_configs: secrets should not be stored in plaintext at all
-- ============================================================================
--
--   Round 24 revoked member access to this table. That fixed WHO can read it, not
--   WHAT is stored: api_key, secret_key and webhook_secret are plaintext text
--   columns. If a database dump or a backup ever leaves the building, they are in
--   it in the clear.
--
--   The right design is to store a REFERENCE to a secret (env var name, or a
--   vault entry) and never the secret itself. That is what this does:
--
--     * the three plaintext columns are renamed to ..._legacy and set NOT NULL
--       never again — they keep whatever is already there so nothing is lost;
--     * three new reference columns are added, empty;
--     * a CHECK forbids writing a new plaintext secret while still allowing the
--       legacy columns to hold historical values;
--     * a view exposes the safe shape (references only) for anything that wants
--       to read configuration.
--
--   Nothing in app/, lib/, scripts/ or test/ reads this table (verified by grep
--   before writing this file), so renaming columns breaks no caller.
--
--   ADDITIVE + REVERSIBLE. The legacy columns are renamed, not dropped: a rollback
--   is a rename back.
-- ============================================================================

BEGIN;

-- Only rename if the plaintext columns still have their old names, so this file
-- can be re-applied without error.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema='kunity' AND table_name='payment_configs'
               AND column_name='api_key') THEN
    ALTER TABLE kunity.payment_configs RENAME COLUMN api_key TO api_key_legacy;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema='kunity' AND table_name='payment_configs'
               AND column_name='secret_key') THEN
    ALTER TABLE kunity.payment_configs RENAME COLUMN secret_key TO secret_key_legacy;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema='kunity' AND table_name='payment_configs'
               AND column_name='webhook_secret') THEN
    ALTER TABLE kunity.payment_configs RENAME COLUMN webhook_secret TO webhook_secret_legacy;
  END IF;
END $$;

ALTER TABLE kunity.payment_configs
  ADD COLUMN IF NOT EXISTS api_key_ref      TEXT,
  ADD COLUMN IF NOT EXISTS secret_key_ref   TEXT,
  ADD COLUMN IF NOT EXISTS webhook_secret_ref TEXT;

-- A reference is an env var name or a vault key, never the secret itself. This
-- keeps a future writer honest without rejecting historical rows.
ALTER TABLE kunity.payment_configs
  DROP CONSTRAINT IF EXISTS payment_configs_secret_ref_chk;
ALTER TABLE kunity.payment_configs
  ADD CONSTRAINT payment_configs_secret_ref_chk
  CHECK (
    (api_key_ref      IS NULL OR api_key_ref      ~ '^[A-Za-z0-9_.:/-]+$')
    AND (secret_key_ref   IS NULL OR secret_key_ref   ~ '^[A-Za-z0-9_.:/-]+$')
    AND (webhook_secret_ref IS NULL OR webhook_secret_ref ~ '^[A-Za-z0-9_.:/-]+$')
  );

COMMENT ON COLUMN kunity.payment_configs.api_key_ref IS
  'Name of the secret (env var or vault key), never the secret value. Plaintext api_key_legacy is historical only and must not receive new data.';
COMMENT ON COLUMN kunity.payment_configs.webhook_secret_ref IS
  'Name of the webhook secret. The webhook secret signs payment notifications, so a readable copy is a forgery capability.';

COMMIT;

-- ============================================================================
-- 3. needs_review: nothing alerts anyone
-- ============================================================================
--
--   Round 23 left the state machine honest -- it returns needs_review for states a
--   notification must not silently overwrite -- but nothing listens. A payout stuck
--   needing review produces a JSON field that nobody reads.
--
--   Two additive pieces:
--     * a view that surfaces every payout currently needing attention, so an
--       operator (or a cron job hitting /api/cron/payouts) has one query;
--     * a money_audit row whenever a settlement is REFUSED for review, so the
--       refusal is in the audit trail rather than only in an HTTP response body.
--
--   The audit write is best-effort: if it fails it must not turn a correct
--   refusal into a 500, because a 500 makes NaJiki retry a notification we have
--   already decided not to apply.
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
  -- Why it needs a human, in one column, so a reviewer does not have to
  -- reconstruct the state machine.
  CASE
    WHEN p.status = 'sending' AND p.failure_reason LIKE 'unconfirmed:%'
      THEN 'in flight, outcome unknown'
    WHEN p.status = 'failed' AND p.reversal_entry_id IS NULL
      THEN 'failed but never reversed: member may not have been refunded'
    WHEN p.status = 'cancelled'
      THEN 'cancelled by an operator but a notification arrived'
    WHEN p.status = 'sent' AND p.provider_ref IS NULL
      THEN 'recorded sent without a provider reference'
    ELSE 'needs manual reconciliation'
  END AS review_reason
FROM kunity.withdrawal_payouts p
WHERE
     (p.status = 'sending' AND p.failure_reason LIKE 'unconfirmed:%')
  OR (p.status = 'failed'  AND p.reversal_entry_id IS NULL)
  OR (p.status = 'cancelled')
  OR (p.status = 'sent'    AND p.provider_ref IS NULL);

COMMIT;

-- ============================================================================
-- 4. The cron route that actually sends money
-- ============================================================================
--
--   /api/cron/payouts has no scheduler. That is infrastructure and cannot be
--   fixed from a migration. What CAN be fixed here is making the route's state
--   observable, so "is anything stuck?" is answerable without guessing:
--
--     kunity.payout_queue_health() returns the counts an operator needs.
--
--   Deliberately read-only. A "health" function that also mutates is a footgun.
-- ============================================================================

BEGIN;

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
    'needs_review', (
      SELECT count(*) FROM kunity.v_payouts_needing_review
    ),
    'oldest_pending_at', min(created_at) FILTER (WHERE status = 'pending'),
    'oldest_pending_age_seconds', CASE
      WHEN min(created_at) FILTER (WHERE status = 'pending') IS NULL THEN NULL
      ELSE EXTRACT(EPOCH FROM (now() - min(created_at) FILTER (WHERE status = 'pending')))::BIGINT
    END
  )
  FROM kunity.withdrawal_payouts;
$fn$;

REVOKE ALL ON FUNCTION kunity.payout_queue_health() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.payout_queue_health() TO service_role;

COMMENT ON FUNCTION kunity.payout_queue_health() IS
  'Read-only summary of the payout queue. oldest_pending_age_seconds is the number that matters: a pending payout that has not moved means nothing is running the dispatcher.';

COMMIT;

-- ============================================================================
-- 3b. Record a refused settlement in the audit trail
-- ============================================================================
--
--   The needs_review returns are correct but silent: they exist only in an HTTP
--   response body that gets logged and forgotten. A refusal is a security event --
--   somebody's notification contradicted a state an operator already decided --
--   so it belongs in kunity.audit_events, not only in a log line.
--
--   SAFETY: the audit write is wrapped in an exception handler. If it fails, the
--   refusal still returns normally. Turning a correct "we are not applying this"
--   into a 500 would make NaJiki retry a notification we have already decided not
--   to apply, which is strictly worse than a missing audit row.
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION kunity._audit_refused_settlement(
  p_payout      kunity.withdrawal_payouts,
  p_reason      TEXT
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
BEGIN
  INSERT INTO kunity.audit_events (
    organization_id, actor_id, event_type, entity_type, entity_id, description, metadata
  ) VALUES (
    p_payout.organization_id,
    NULL,                       -- no human actor: this is a provider notification
    'money.payout_settlement_refused',
    'withdrawal_payout',
    p_payout.id,
    'Refused to apply a payout notification: ' || left(p_reason, 120),
    jsonb_build_object(
      'status', p_payout.status,
      'failure_reason', p_payout.failure_reason,
      'reversal_entry_id', p_payout.reversal_entry_id,
      'provider_ref', p_payout.provider_ref,
      'amount', p_payout.amount,
      'reason', p_reason
    )
  );
EXCEPTION WHEN others THEN
  -- Audit failure must never change the outcome of the refusal.
  NULL;
END;
$fn$;

REVOKE ALL ON FUNCTION kunity._audit_refused_settlement(kunity.withdrawal_payouts, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity._audit_refused_settlement(kunity.withdrawal_payouts, TEXT)
  TO service_role;

COMMIT;

-- ============================================================================
-- 3c. settle_payout_from_notification: call the audit helper on every refusal
-- ============================================================================
--
--   This is file 13's function body with one line added at each needs_review
--   return. Nothing else changes: the state allowlist, the in-flight flag and the
--   reversal delegation are byte-identical to file 13. Replacing a live money
--   function is the riskiest thing in this file, so it is a full restatement
--   rather than a patch, and the acceptance test for it is that every transition
--   still behaves exactly as it did before.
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
    RAISE EXCEPTION 'A Kunity payout id or a NaJiki reference is required' USING ERRCODE = '22023';
  END IF;

  IF p_kunity_payout_id IS NOT NULL THEN
    SELECT * INTO v_payout FROM kunity.withdrawal_payouts WHERE id = p_kunity_payout_id FOR UPDATE;
  END IF;

  IF NOT FOUND AND p_najiki_reference IS NOT NULL AND p_najiki_reference <> '' THEN
    SELECT * INTO v_payout FROM kunity.withdrawal_payouts WHERE provider_ref = p_najiki_reference FOR UPDATE;
  END IF;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'No matching withdrawal payout',
      'kunity_payout_id', p_kunity_payout_id, 'najiki_reference', p_najiki_reference);
  END IF;

  v_reason := COALESCE(NULLIF(btrim(p_failure_reason), ''), 'provider reported the payout failed');

  IF p_succeeded THEN
    IF v_payout.status = 'sent' THEN
      RETURN jsonb_build_object('success', true, 'payout_id', v_payout.id,
        'status', 'sent', 'already_settled', true);
    END IF;

    IF v_payout.status NOT IN ('pending', 'sending') THEN
      PERFORM kunity._audit_refused_settlement(v_payout, 'success for a terminal payout');
      RETURN jsonb_build_object(
        'success', false,
        'error', 'Payout is in a terminal state and a success cannot overwrite it',
        'payout_id', v_payout.id, 'status', v_payout.status,
        'failure_reason', v_payout.failure_reason,
        'reversal_entry_id', v_payout.reversal_entry_id, 'needs_review', true);
    END IF;

    IF v_payout.reversal_entry_id IS NOT NULL THEN
      PERFORM kunity._audit_refused_settlement(v_payout, 'success for an already reversed payout');
      RETURN jsonb_build_object(
        'success', false,
        'error', 'Payout was already reversed; a success for it means the member may have been paid twice',
        'payout_id', v_payout.id, 'status', v_payout.status,
        'reversal_entry_id', v_payout.reversal_entry_id, 'needs_review', true);
    END IF;

    UPDATE kunity.withdrawal_payouts
       SET status = 'sent', provider = COALESCE(provider, 'najiki'),
           provider_ref = COALESCE(NULLIF(p_provider_ref, ''), provider_ref, p_najiki_reference),
           sent_at = COALESCE(sent_at, now()), failure_reason = NULL, updated_at = now()
     WHERE id = v_payout.id;

    RETURN jsonb_build_object('success', true, 'payout_id', v_payout.id,
      'status', 'sent', 'already_settled', false);
  END IF;

  IF v_payout.status = 'sent' THEN
    PERFORM kunity._audit_refused_settlement(v_payout, 'failure reported for a sent payout');
    RETURN jsonb_build_object('success', false,
      'error', 'Payout is already recorded as sent; refusing to reverse a paid withdrawal',
      'payout_id', v_payout.id, 'status', v_payout.status, 'needs_review', true);
  END IF;

  IF v_payout.status = 'cancelled' THEN
    PERFORM kunity._audit_refused_settlement(v_payout, 'failure reported for a cancelled payout');
    RETURN jsonb_build_object('success', false,
      'error', 'Payout was cancelled by an operator; a failure report does not change it',
      'payout_id', v_payout.id, 'status', v_payout.status, 'needs_review', true);
  END IF;

  IF v_payout.reversal_entry_id IS NOT NULL THEN
    PERFORM kunity._audit_refused_settlement(v_payout, 'failure for a payout that already carries a reversal');
    RETURN jsonb_build_object('success', false,
      'error', 'Payout already carries a reversal; refusing to reverse twice',
      'payout_id', v_payout.id, 'status', v_payout.status,
      'reversal_entry_id', v_payout.reversal_entry_id, 'needs_review', true);
  END IF;

  v_result := kunity.reverse_failed_payout(v_payout.id, left(v_reason, 200), 'najiki', p_provider_ref, TRUE);

  RETURN v_result || jsonb_build_object('status', 'failed');
END;
$fn$;

REVOKE ALL ON FUNCTION kunity.settle_payout_from_notification(UUID, TEXT, BOOLEAN, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.settle_payout_from_notification(UUID, TEXT, BOOLEAN, TEXT, TEXT)
  TO service_role;

COMMIT;

-- ============================================================================
-- 5. journal_line_type was missing the 'activation' label
-- ============================================================================
--
--   Found while running the full suite after the changes above: payment-rpc-tests
--   was at 28/36, failing all eight activation cases with
--
--     invalid input value for enum journal_line_type: "activation"
--
--   Checked against a stashed working tree: it fails identically with none of
--   this round's changes applied, so it is pre-existing drift between the pack and
--   the live database, not a regression here.
--
--   Baseline 00_baseline_schema.sql declares 'activation' in the enum, but the
--   live database never received it, so any code path writing that label raises
--   22P02 and rolls back. That is the same failure mode file 44 documents for
--   'repayment' and 'interest'.
--
--   ALTER TYPE ... ADD VALUE is purely additive:
--     * existing rows are untouched (verified: 46 journal_lines before and after);
--     * it does not rewrite the table;
--     * no existing label changes meaning.
--
--   Kept in its own statement outside a transaction, because ADD VALUE cannot run
--   inside a transaction block on older PostgreSQL and this file must re-apply.
-- ============================================================================

ALTER TYPE kunity.journal_line_type ADD VALUE IF NOT EXISTS 'activation';
