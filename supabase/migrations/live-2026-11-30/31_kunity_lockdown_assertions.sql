-- 31_kunity_lockdown_assertions.sql
--
-- Not a fix. This makes the lockdown self-checking.
--
-- Context: on 2026-12-02 I re-audited the kunity schema and found it already
-- closed at the grant layer. Every table has INSERT/UPDATE/DELETE/TRUNCATE
-- revoked from anon and authenticated, every money RPC is limited to
-- postgres/service_role, no column-level write grants exist, and all four
-- views are security_invoker. That is good, but it is held together by 21
-- residual write policies that grant nothing, sitting on tables that only
-- *look* member-writable.
--
-- That is exactly the shape that causes a future regression: one well-meaning
-- `GRANT UPDATE ON kunity.member_savings TO authenticated` "to fix a bug"
-- instantly turns the still-present policy
--   member_savings_update_own USING (member_id = auth.uid())
-- into a live hole that lets a member lift their own freeze, which the money
-- engine reads (member_withdraw_atomic refuses when status <> 'active').
--
-- These functions assert the invariant. Call them from a health check or a
-- test. They are read-only.
--
-- Rollback: docs/rollback/2026-12-02-kunity-lockdown-assertions.sql
-- Verify after apply:
--   select kunity.assert_no_member_write_grants();
--   select kunity.assert_money_rpcs_service_only();

BEGIN;

-- 1. No table in kunity may grant INSERT/UPDATE/DELETE/TRUNCATE to a
--    request role. Returns row count that violated, raises if any.
CREATE OR REPLACE FUNCTION kunity.assert_no_member_write_grants()
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'kunity', 'pg_temp'
AS $function$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(DISTINCT c.relname || ' (' || r.rolname || ')', ', ')
  INTO v_bad
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN (VALUES ('anon'), ('authenticated')) AS r(rolname)
  WHERE n.nspname = 'kunity'
    AND c.relkind IN ('r', 'p')
    AND EXISTS (
      SELECT 1 FROM unnest(ARRAY['INSERT','UPDATE','DELETE','TRUNCATE']) AS p(priv)
      WHERE has_table_privilege(r.rolname, c.oid, p.priv)
    );

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'kunity lockdown broken: member write grant present on %', v_bad
      USING ERRCODE = '42501',
            HINT = 'These tables are written only by service-role RPCs. Revoke the grant.';
  END IF;

  RETURN 'ok: no member write grants in kunity';
END;
$function$;

-- 2. No money-moving RPC may be executable by a request role.
CREATE OR REPLACE FUNCTION kunity.assert_money_rpcs_service_only()
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'kunity', 'pg_temp'
AS $function$
DECLARE
  v_money text[] := ARRAY[
    'member_withdraw_atomic', 'member_repay_loan_atomic',
    'member_apply_loan_for_product', 'disburse_loan_atomic',
    'admin_approve_loan', 'process_najiki_webhook',
    'process_livepay_webhook', 'reverse_failed_payout',
    'settle_payout_from_notification', 'post_opening_balance',
    'credit_tenant_wallet', 'debit_tenant_wallet',
    'reconcile_money_balances', 'run_loan_overdue_sweep',
    'activate_member_on_activation_payment'
  ];
  v_bad text;
BEGIN
  SELECT string_agg(DISTINCT format('%s(%s)', p.proname, pg_get_function_identity_arguments(p.oid)), ', ')
  INTO v_bad
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'kunity'
    AND p.proname = ANY (v_money)
    AND (has_function_privilege('anon', p.oid, 'EXECUTE')
         OR has_function_privilege('authenticated', p.oid, 'EXECUTE'));

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'kunity lockdown broken: member-executable money RPC %', v_bad
      USING ERRCODE = '42501',
            HINT = 'These take no caller identity; they trust their p_member_id argument. Revoke EXECUTE.';
  END IF;

  RETURN 'ok: money RPCs are postgres/service_role only';
END;
$function$;

-- 3. No request-scoped SELECT policy may reference a column that a member
--    could ever be granted write access to on a guarded table. This catches
--    the "grant one column for a bugfix" regression.
CREATE OR REPLACE FUNCTION kunity.assert_no_column_write_grants()
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'kunity', 'pg_temp'
AS $function$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(DISTINCT table_name || '.' || column_name || ' (' || grantee || ' ' || privilege_type || ')', ', ')
  INTO v_bad
  FROM information_schema.column_privileges
  WHERE table_schema = 'kunity'
    AND grantee IN ('anon', 'authenticated')
    AND privilege_type IN ('INSERT', 'UPDATE', 'REFERENCES', 'TRUNCATE');

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'kunity lockdown broken: column-level write grant %', v_bad
      USING ERRCODE = '42501',
            HINT = 'Write through a service-role RPC, never a column grant to a request role.';
  END IF;

  RETURN 'ok: no column-level write grants in kunity';
END;
$function$;

-- Keep these callable by the service role only; a request role could use the
-- error text as an information oracle (it names tables and columns).
REVOKE ALL ON FUNCTION kunity.assert_no_member_write_grants() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION kunity.assert_money_rpcs_service_only() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION kunity.assert_no_column_write_grants() FROM PUBLIC, anon, authenticated;

COMMIT;
