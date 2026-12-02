-- 33_assert_caller_guard_present.sql
--
-- Extends the lockdown assertions (31) to cover 32: every overload of every
-- member-facing money RPC must keep calling the caller guard.
--
-- Why this matters: 32 adds
--     PERFORM kunity._assert_caller_may_act_for(p_member_id);
-- to those functions. They are redefined across several files in the pack
-- (04, 06, 17 for withdraw; 05, 09 for repay). If anyone later re-applies an
-- older definition — which is exactly what a rebuild or a "restore from
-- migration" does — the guard silently disappears.
--
-- A body check is the only way to catch that: the signature and the ACL are
-- unchanged either way.
--
-- Overloads matter. kunity.member_apply_loan_for_product has two signatures.
-- The 4-argument one delegates to the 5-argument one, and because both are
-- SECURITY DEFINER the inner call runs as the owner — so an unguarded
-- overload is a complete bypass even when the main signature is guarded.
-- That is not hypothetical: this assertion found exactly that on 2026-12-02,
-- after the first pass had guarded only the 5-argument version.
--
-- Rollback: docs/rollback/2026-12-02-summary.sql

BEGIN;

CREATE OR REPLACE FUNCTION kunity.assert_member_rpcs_are_guarded()
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'kunity', 'pg_temp'
AS $function$
DECLARE
  v_guarded CONSTANT text[] := ARRAY[
    'member_withdraw_atomic',
    'member_repay_loan_atomic',
    'member_apply_loan_for_product'
  ];
  v_bad   text;
  v_found int;
BEGIN
  SELECT count(*) INTO v_found
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'kunity' AND p.proname = ANY (v_guarded);

  IF v_found < 3 THEN
    RAISE EXCEPTION 'caller-guard check could not find all member money RPCs (found %)', v_found
      USING ERRCODE = '42501';
  END IF;

  SELECT string_agg(DISTINCT p.oid::regprocedure::text, ', ')
  INTO v_bad
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'kunity'
    AND p.proname = ANY (v_guarded)
    AND p.prosrc NOT LIKE '%_assert_caller_may_act_for(p_member_id)%';

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'caller guard missing from %', v_bad
      USING ERRCODE = '42501',
            HINT = 'A newer migration redefined this function without the guard. Re-apply 32b/32c.';
  END IF;

  RETURN 'ok: all member money RPC overloads verify the caller';
END;
$function$;

REVOKE ALL ON FUNCTION kunity.assert_member_rpcs_are_guarded() FROM PUBLIC, anon, authenticated;

COMMIT;
