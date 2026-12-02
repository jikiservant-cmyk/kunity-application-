-- Preparation only: do not deploy without full provider/recovery testing.
-- Legacy requests have NULL savings_membership_id and retain their old routing.
BEGIN;
ALTER TABLE kunity.payment_requests ADD COLUMN IF NOT EXISTS savings_membership_id uuid
  REFERENCES kunity.member_savings(id);

-- Patch only the exact production engine inspected at preflight. Refuse to
-- overwrite a newer version or a changed financial function. A targeted plan
-- that no longer belongs to the member is held rather than silently rerouted.
DO $migration$
DECLARE
  def text;
  signature regprocedure := 'kunity.process_najiki_webhook_pre_currency_hardening(text,text,numeric,text,text,jsonb,numeric)'::regprocedure;
  old_fragment text := $old$    SELECT a.id INTO v_member_account_id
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

    IF v_member_account_id IS NULL THEN$old$;
  new_fragment text := $new$    -- PLAN_SPECIFIC_DEPOSIT_V1: explicit selection never falls back.
    IF v_pr.savings_membership_id IS NOT NULL THEN
      SELECT a.id INTO v_member_account_id
      FROM kunity.member_savings ms
      JOIN kunity.accounts a ON a.id = ms.account_id
      WHERE ms.id = v_pr.savings_membership_id
        AND ms.organization_id = v_pr.organization_id
        AND ms.member_id = v_pr.member_id
        AND ms.deleted_at IS NULL
        AND a.organization_id = v_pr.organization_id
        AND a.member_id = v_pr.member_id
        AND a.account_category IN ('liability', 'asset', 'equity')
        AND a.deleted_at IS NULL;
      IF v_member_account_id IS NULL THEN
        RAISE EXCEPTION 'Selected savings membership unavailable for payment request %', v_pr.id;
      END IF;
    ELSE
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
    END IF;

    IF v_member_account_id IS NULL THEN$new$;
BEGIN
  def := pg_get_functiondef(signature);
  IF position('PLAN_SPECIFIC_DEPOSIT_V1' in def) > 0 THEN RETURN; END IF;
  IF md5(def) <> '37d724fea2b97cefa8ec9683b369349f' THEN
    RAISE EXCEPTION 'Payment engine differs from reviewed version; refusing to replace it';
  END IF;
  IF position(old_fragment in def) = 0 OR length(def) - length(replace(def, old_fragment, '')) <> length(old_fragment) THEN
    RAISE EXCEPTION 'Payment engine target fragment missing or not unique';
  END IF;
  EXECUTE replace(def, old_fragment, new_fragment);
END;
$migration$;
COMMIT;
