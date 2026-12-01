-- ============================================================================
-- ROLLBACK for file 09.
--
-- This restores the PREVIOUS process_najiki_webhook behaviour, which REJECTS
-- loan_repayment. That means a member who pays a loan by mobile money will be
-- charged by NaJiki and Kunity will answer 409, recording nothing. Only run this
-- if you are also prepared to stop accepting loan_repayment collections.
--
-- Dropping reverse_failed_payout removes the only way to return a refused
-- withdrawal to the member's wallet. Rows already marked failed keep their
-- money back; nothing un-credits. Future failures will strand the debit.
-- ============================================================================

BEGIN;

-- The live function has FIVE arguments (p_confirm_not_sent was added later).
-- `DROP FUNCTION IF EXISTS` matches on the exact argument list, so naming the
-- old four-argument signature is a SILENT NO-OP: the rollback reported success
-- while leaving reverse_failed_payout in place. Name the real signature, and
-- keep them both so a database at either revision rolls back.
DROP FUNCTION IF EXISTS kunity.reverse_failed_payout(UUID, TEXT, TEXT, TEXT, BOOLEAN);
DROP FUNCTION IF EXISTS kunity.reverse_failed_payout(UUID, TEXT, TEXT, TEXT);

-- Restore the currency-hardening wrapper, verbatim from migration 39.
CREATE OR REPLACE FUNCTION kunity.process_najiki_webhook(
  p_reference          TEXT,
  p_status             TEXT,
  p_amount             NUMERIC DEFAULT NULL,
  p_external_entity_id TEXT DEFAULT NULL,
  p_payment_type       TEXT DEFAULT NULL,
  p_payload            JSONB DEFAULT NULL,
  p_fee                NUMERIC DEFAULT 0
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
DECLARE
  v_payload jsonb := COALESCE(p_payload, '{}'::jsonb);
BEGIN
  IF jsonb_typeof(v_payload->'data') = 'object'
     AND (v_payload->'data') ? 'currency' THEN
    v_payload := jsonb_set(v_payload, '{currency}', v_payload->'data'->'currency', true);
  END IF;
  RETURN kunity.process_najiki_webhook_pre_currency_hardening(
    p_reference, p_status, p_amount, p_external_entity_id, p_payment_type, v_payload, p_fee
  );
END;
$fn$;

-- The loan_id link is a plain nullable column; dropping it loses the mapping
-- between a loan_repayment collection and the loan it was for.
DROP INDEX IF EXISTS kunity.idx_payment_requests_loan;
ALTER TABLE kunity.payment_requests DROP CONSTRAINT IF EXISTS payment_requests_loan_fkey;
ALTER TABLE kunity.payment_requests DROP COLUMN IF EXISTS loan_id;

COMMIT;
