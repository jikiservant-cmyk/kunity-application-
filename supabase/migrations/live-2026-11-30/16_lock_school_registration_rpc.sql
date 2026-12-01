-- ============================================================================
-- 16 — close an anonymous write primitive: public.rp_create_school_from_admin_profile
--
-- WHY THIS EXISTS
--
--   public.rp_create_school_from_admin_profile(p_admin_profile_id uuid) is
--   SECURITY DEFINER (owner: postgres) and, measured live on 2026-12-01:
--
--     has_function_privilege('anon',          ..., 'EXECUTE') = TRUE
--     has_function_privilege('authenticated', ..., 'EXECUTE') = TRUE
--     pg_get_function_result(...) = 'void'      (callable over RPC)
--
--   Its body contains NO authorization check — no auth.uid(), no role test,
--   no current_setting. It takes any p_admin_profile_id and:
--
--     * UPDATEs public.admin_profiles, minting a tenant_id when one is missing
--     * INSERTs / UPDATEs public.tenants
--     * INSERTs / UPDATEs school.schools
--     * INSERTs / UPDATEs school.people
--     * INSERTs / UPDATEs school.staff_users   <-- role 'school_admin'
--
--   So an unauthenticated caller holding the anon key could grant themselves a
--   school-admin identity by naming a profile id. Live tables were not empty
--   (admin_profiles 77, school.schools 24, school.staff_users 39).
--
-- WHY REVOKING IS SAFE
--
--   * It is NOT a trigger function (it returns void, not trigger), so no
--     trigger depends on it.
--   * Nothing else in the database calls it:
--       SELECT count(*) FROM pg_proc WHERE prosrc ILIKE '%rp_create_school%' = 0
--       (excluding itself)
--   * The live trigger trg_admin_profiles_school points at
--     public.handle_admin_profile_school_registration, which does its own
--     INSERTs and does NOT call this function.
--   * Nothing in the Kunity application source references it.
--
--   Registration therefore keeps working exactly as it does now; only the
--   direct RPC path disappears. service_role keeps EXECUTE, so an admin backend
--   can still create a school deliberately.
--
-- WHY IT IS GUARDED
--
--   The function belongs to the 2025 school release and is NOT created by this
--   migration pack. A bare REVOKE/ALTER naming a missing function aborts the
--   whole file (and, in a single-transaction pack, everything after it), so the
--   statements run only when the function is actually present. In the offline
--   pack this file is deliberately a no-op; against the live database it acts.
--
-- REVERSIBLE: see rollback-16.sql.
-- ============================================================================

BEGIN;

DO $do$
DECLARE
  v_args text;
BEGIN
  SELECT pg_get_function_identity_arguments(p.oid)
    INTO v_args
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'rp_create_school_from_admin_profile'
    AND p.pronargs = 1;

  IF v_args IS NULL THEN
    RAISE NOTICE '16: public.rp_create_school_from_admin_profile(uuid) absent; nothing to lock down.';
    RETURN;
  END IF;

  -- Belt-and-braces: this file exists because the argument list bit us before.
  IF v_args <> 'p_admin_profile_id uuid' THEN
    RAISE EXCEPTION '16: unexpected signature for rp_create_school_from_admin_profile: %', v_args;
  END IF;

  EXECUTE 'REVOKE EXECUTE ON FUNCTION public.rp_create_school_from_admin_profile(uuid) FROM PUBLIC, anon, authenticated';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.rp_create_school_from_admin_profile(uuid) TO service_role';
  -- The function already declares this path; restated so the hardening travels
  -- with the privilege change and a later CREATE OR REPLACE cannot regress it.
  EXECUTE 'ALTER FUNCTION public.rp_create_school_from_admin_profile(uuid) SET search_path = pg_catalog, public, kunity, pg_temp';
END
$do$;

COMMIT;
