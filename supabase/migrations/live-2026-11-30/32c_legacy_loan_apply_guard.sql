-- 32c — guard the legacy 4-argument loan-apply overload.
--
-- kunity.member_apply_loan_for_product comes in two signatures. The 4-argument
-- one predates idempotency keys and delegates to the 5-argument version.
--
-- Both are SECURITY DEFINER. Without a guard on the OUTER function, a member
-- calling the 4-argument overload directly would run it as the owner, and the
-- inner 5-argument call would then also run as the owner — where auth.uid() is
-- not a member identity and the caller check passes. So guarding only the
-- 5-argument version leaves a complete bypass.
--
-- Found on 2026-12-02 by kunity.assert_member_rpcs_are_guarded(), which now
-- checks every overload rather than just the primary signature.
--
-- Rollback: docs/rollback/2026-12-02-money-rpc-caller-guard.sql (drops the guard;
-- the overload is otherwise unchanged in behaviour).

CREATE OR REPLACE FUNCTION kunity.member_apply_loan_for_product(
  p_member_id uuid,
  p_organization_id uuid,
  p_product_id uuid,
  p_amount numeric
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'kunity', 'pg_temp'
AS $function$
DECLARE
  v_key text;
BEGIN
  PERFORM kunity._assert_caller_may_act_for(p_member_id);

  v_key := 'legacy_' || md5(
    p_member_id::text || '|' || p_product_id::text || '|' ||
    COALESCE(p_amount, 0)::text || '|' ||
    date_trunc('minute', clock_timestamp())::text
  );
  RETURN kunity.member_apply_loan_for_product(
    p_member_id, p_organization_id, p_product_id, p_amount, v_key
  );
END;
$function$;
