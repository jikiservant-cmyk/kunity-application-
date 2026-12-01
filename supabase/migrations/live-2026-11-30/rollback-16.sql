-- ============================================================================
-- rollback-16 — restore the anonymous EXECUTE grant on the school-registration RPC
--
-- Only do this if something genuinely needs to call
-- public.rp_create_school_from_admin_profile from a client session. Nothing in
-- the Kunity app does, and the function performs no authorization check of its
-- own, so restoring this re-opens an anonymous write primitive.
-- ============================================================================

BEGIN;

GRANT EXECUTE ON FUNCTION public.rp_create_school_from_admin_profile(uuid)
  TO PUBLIC, anon, authenticated;

COMMIT;
