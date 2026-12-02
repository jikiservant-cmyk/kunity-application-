-- 32_money_rpc_caller_guard.sql
--
-- Structural fix for the last open item in the kunity review (2026-12-02,
-- Round 3).
--
-- THE PROBLEM
--
-- The money RPCs take p_member_id as an argument and act on it:
--
--   kunity.member_withdraw_atomic(..., p_member_id => <someone else>, ...)
--
-- Nothing inside them re-derives who is calling. Today that is safe only
-- because EXECUTE is revoked from anon/authenticated on all 15 of them, and
-- every caller is a server route using the service-role key. So the whole
-- member-isolation boundary is one GRANT away from being nothing: a single
-- mistaken `GRANT EXECUTE ... TO authenticated` would let any member pass
-- another member's id.
--
-- HOW THE CALLER IS DETERMINED (and why NOT from the database role)
--
-- The first draft of this function checked current_user / session_user against
-- a list of server roles. That was wrong, and the test caught it:
--
--   * inside a SECURITY DEFINER function, current_user is the function OWNER
--     (postgres), so the real caller is invisible that way; and
--   * on Supabase's API, session_user is `authenticator` for EVERY API request
--     including a member's browser session, so it does not distinguish either.
--
-- Checking those would have let every cross-member call through while looking
-- correct — a guard that is a no-op in production.
--
-- The trustworthy signal is auth.uid(), which reads request.jwt.claim.sub /
-- request.jwt.claims. PostgREST populates those from the VERIFIED JWT on every
-- request, and a client cannot forge them through the API. So:
--
--   * auth.uid() names a member  -> we know exactly who is calling;
--   * auth.uid() is NULL         -> no end-user identity (service role,
--                                   cron, migration, direct psql).
--
-- THE RULE
--
--   1. auth.uid() = p_member_id                          -> allow (self)
--   2. auth.uid() IS NOT NULL AND <> p_member_id         -> REFUSE (42501)
--   3. auth.uid() IS NULL AND the request role claim is
--      'authenticated' or 'anon'                         -> REFUSE (42501)
--      (a member session should never present a null uid; treat it as hostile)
--   4. auth.uid() IS NULL and no member role claim        -> allow (service role,
--                                                           cron, operator)
--
-- Cases 1 and 4 are what every legitimate caller hits today, so behaviour is
-- unchanged for them. Case 2 is the hole this closes. Case 3 closes the
-- "strip the sub claim" variant.
--
-- WHAT IT BUYS
--
-- If EXECUTE is ever granted to `authenticated` by mistake, the blast radius
-- drops from "any member can move any member's money" to "a member can move
-- their own money" — still wrong, still caught by
-- kunity.assert_money_rpcs_service_only(), but no longer a cross-member
-- breach.
--
-- Rollback: docs/rollback/2026-12-02-money-rpc-caller-guard.sql

BEGIN;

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

-- Server-only. A request role must never be able to call the guard directly.
REVOKE ALL ON FUNCTION kunity._assert_caller_may_act_for(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION kunity._request_role_claim() FROM PUBLIC, anon, authenticated;

COMMIT;
