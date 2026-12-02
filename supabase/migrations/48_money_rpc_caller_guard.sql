-- 48_money_rpc_caller_guard.sql
--
-- WHY THIS FILE EXISTS
--
--   The money RPCs take p_member_id as an argument and act on it. Until now,
--   member isolation rested entirely on EXECUTE being revoked: if anyone ever
--   issued a mistaken GRANT, one member could move another member's money.
--
--   These functions now verify the caller themselves, using auth.uid() — which
--   PostgREST sets from the verified JWT and a client cannot forge.
--
-- ORDER MATTERS
--
--   This file must run BEFORE 46_withdrawal_atomic.sql and 47_loan_lifecycle.sql,
--   which call the helper. Number 48 sorts after both, so if you are rebuilding
--   from scratch, apply this file first:
--       psql -f 48_money_rpc_caller_guard.sql
--       psql -f 46_withdrawal_atomic.sql
--       psql -f 47_loan_lifecycle.sql
--
--   (Alternatively the bodies are safe to re-run in either order once this has
--   been applied once — the helper is idempotent.)
--
-- NOTE ON THE NUMBERING
--
--   This mirrors live-2026-11-30/32_money_rpc_caller_guard.sql. That pack and
--   this one are separate, diverged lineages: the live database matches
--   live-2026-11-30/, and these root migrations rebuild it from scratch. Both
--   must carry the guard, or a rebuild silently drops it.

CREATE OR REPLACE FUNCTION kunity._request_role_claim()
RETURNS text
LANGUAGE sql
STABLE
AS $function$
  SELECT COALESCE(
    NULLIF(current_setting('request.jwt.claim.role', true), ''),
    CASE
      WHEN NULLIF(current_setting('request.jwt.claims', true), '') IS NOT NULL
      THEN (NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role')
      ELSE NULL
    END
  );
$function$;

CREATE OR REPLACE FUNCTION kunity._assert_caller_may_act_for(p_member_id uuid)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'kunity', 'pg_temp'
AS $function$
DECLARE
  v_uid  uuid;
  v_role text;
BEGIN
  v_uid := auth.uid();

  -- Case 1: a known member identity, acting on itself.
  IF v_uid IS NOT NULL AND p_member_id IS NOT DISTINCT FROM v_uid THEN
    RETURN;
  END IF;

  -- Case 2: a known member identity, acting on someone else. Refuse.
  IF v_uid IS NOT NULL THEN
    RAISE EXCEPTION 'You can only act on your own account'
      USING ERRCODE = '42501',
            HINT = 'This operation was requested for a different member id than the one signed in.';
  END IF;

  -- auth.uid() is NULL from here.
  v_role := kunity._request_role_claim();

  -- Case 3: a request-role claim with no user identity is not a legitimate
  -- member session. Refuse rather than fall through to the service path.
  IF v_role IN ('authenticated', 'anon') THEN
    RAISE EXCEPTION 'This operation requires a signed-in member'
      USING ERRCODE = '42501';
  END IF;

  -- Case 4: no end-user identity at all (service_role, cron, migration,
  -- direct psql). Every live caller is in this bucket.
  RETURN;
END;
$function$;

COMMENT ON FUNCTION kunity._assert_caller_may_act_for(uuid) IS
  'Refuses when a member JWT is present and p_member_id is not that member. Allows service-role and identity-less sessions.';

-- Neither helper may be reachable from a request role: they are internal.
REVOKE ALL ON FUNCTION kunity._request_role_claim() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION kunity._assert_caller_may_act_for(uuid) FROM PUBLIC, anon, authenticated;

-- Assertion: fails if a later migration redefines a member RPC without the guard.
-- These functions are redefined in several places; a rebuild or a re-applied
-- older file would drop the guard while leaving the signature and ACL unchanged,
-- which nothing else would catch.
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

  -- Every overload must be guarded: an unguarded overload is a bypass even
  -- when the main signature is guarded.
  SELECT string_agg(DISTINCT p.oid::regprocedure::text, ', ')
  INTO v_bad
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'kunity'
    AND p.proname = ANY (v_guarded)
    AND p.prosrc NOT LIKE '%_assert_caller_may_act_for(p_member_id)%';

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'caller guard missing from %', v_bad
      USING ERRCODE = '42501',
            HINT = 'A migration redefined this function without the guard. Re-apply 48.';
  END IF;

  RETURN 'ok: all member money RPC overloads verify the caller';
END;
$function$;

REVOKE ALL ON FUNCTION kunity.assert_member_rpcs_are_guarded() FROM PUBLIC, anon, authenticated;
