-- ============================================================================
-- 51_staff_roles_and_account_security.sql
--
-- Adds the staff positions Kunity SACCOs can assign from Admin > Settings:
--   loan_officer : reviews/approves/rejects loan applications
--   cashier      : disburses already-approved loans
--   auditor      : read-only reports/export access
--
-- Authorization remains anchored in public.admin_profiles.role. The new labels
-- are deliberately NOT full administrators; verifyAdminAndTenant() only lets
-- them through routes that explicitly request their capability.
--
-- Also adds:
--   * is_active     : a SACCO admin can revoke staff access without deleting
--                     the Auth account or any financial audit history.
--   * invited_by/at : basic staff-account provenance.
--   * a narrow Auth-email -> admin_profiles.email synchronizer. This copies the
--     CONFIRMED auth email only. It never copies role, tenant, or metadata, so
--     it cannot become the self-escalation path fixed in live migration 26.
--
-- Safe to re-run. The enum labels are added outside the transaction and are not
-- used by any statement in this file (PostgreSQL cannot use a new enum label
-- until the transaction that added it commits).
-- ============================================================================

ALTER TYPE public.admin_role_enum ADD VALUE IF NOT EXISTS 'loan_officer';
ALTER TYPE public.admin_role_enum ADD VALUE IF NOT EXISTS 'cashier';
ALTER TYPE public.admin_role_enum ADD VALUE IF NOT EXISTS 'auditor';

BEGIN;

ALTER TABLE public.admin_profiles
  ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true;
ALTER TABLE public.admin_profiles
  ADD COLUMN IF NOT EXISTS invited_by uuid;
ALTER TABLE public.admin_profiles
  ADD COLUMN IF NOT EXISTS invited_at timestamptz;
ALTER TABLE public.admin_profiles
  ADD COLUMN IF NOT EXISTS password_initialized_at timestamptz;

CREATE INDEX IF NOT EXISTS admin_profiles_tenant_staff_idx
  ON public.admin_profiles (tenant_id, role, is_active);

CREATE OR REPLACE FUNCTION public.sync_admin_profile_email_from_auth_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
BEGIN
  -- Contact synchronization only. Role and tenant are managed exclusively by
  -- trusted server-side provisioning paths, never by this trigger.
  IF NEW.email IS NOT NULL AND NEW.email IS DISTINCT FROM OLD.email THEN
    UPDATE public.admin_profiles ap
    SET email = NEW.email,
        updated_at = now()
    WHERE ap.id = NEW.id
      AND lower(coalesce(ap.app_type, '')) = 'sacco'
      AND ap.email IS DISTINCT FROM NEW.email;
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.sync_admin_profile_email_from_auth_user()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS sync_admin_profile_email_from_auth_user_trg ON auth.users;
CREATE TRIGGER sync_admin_profile_email_from_auth_user_trg
  AFTER UPDATE OF email ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_admin_profile_email_from_auth_user();

COMMIT;