-- ============================================================================
-- 26_admin_profile_self_escalation_fix.sql
--
-- CRITICAL (found 2026-11-30, live project vzvtirgkjvhnnqwmpsbj).
--
-- A signed-in member could make themselves a super_admin. The chain:
--
--   1. `raw_user_meta_data` is CLIENT-WRITABLE. Any account may call
--      supabase.auth.updateUser({ data: { role: 'super_admin' } }).
--   2. Trigger `sync_public_admin_profiles_from_auth_users_trg` fires on
--      `auth.users` AFTER INSERT OR UPDATE OF email, raw_user_meta_data.
--   3. `sync_public_admin_profile_from_auth_users()` copies
--      `raw_user_meta_data->>'role'` into `public.admin_profiles.role`,
--      and `raw_user_meta_data->>'tenant_id'` into `.tenant_id`, with
--      `on conflict (id) do update set role = excluded.role`.
--
--   Result: one self-service metadata write and the caller holds the strongest
--   role the application knows. `verifyAdminAndTenant()` trusts
--   `admin_profiles.role`, so every admin route in the app opens, including
--   withdrawals, loan disbursement, SMS top-up and member approvals.
--
--   `on_auth_user_created` had the same shape at INSERT time: a person could
--   sign up with `options.data.role = 'super_admin'` and be born an admin.
--
-- WHY NOT trust role at INSERT either: nothing that reaches this trigger
-- proves the caller is an officer. The only routes that legitimately create an
-- admin profile are `provision_church_v2` (SECURITY DEFINER, checks
-- `auth.uid() = p_user_id`, hard-codes role 'pastor' and a NEW tenant) and
-- `handle_admin_profile_school_registration` (creates a tenant per account and
-- grants exactly the account's own school). Neither depends on the reported
-- role text, so both keep working unchanged.
--
-- WHAT THIS DOES
--   * A profile created by signup is ALWAYS role 'member', app_type 'sacco',
--     tenant_id NULL. Application membership stays with
--     `handle_sacco_member_signup()` (migration 41), which validates the
--     organisation and never sets an elevated role.
--   * The `on conflict` branch stops copying role/tenant from metadata for
--     members. Existing elevated profiles are not touched by a metadata write:
--     the WHERE guard limits the update to profiles that are still plain,
--     tenant-less members.
--   * Church: a member with app_type 'church' is still not created here (as
--     before); `provision_church_v2` creates the pastor row explicitly.
--
-- SAFE TO RE-RUN. No data is changed by this migration; it replaces a trigger
-- function definition. Existing roles in admin_profiles are left exactly as
-- they are (2 super_admin, 1 sacco_admin, 11 pastor, 8 school_admin at review
-- time are legitimate historical rows; they are not re-derived from metadata).
--
-- ROLLBACK: re-apply the previous `sync_public_admin_profile_from_auth_users()`
-- body from 39_payment_ledger_recovery.sql. Doing so re-opens the escalation.
-- ============================================================================
BEGIN;

CREATE OR REPLACE FUNCTION public.sync_public_admin_profile_from_auth_users()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_app_type text;
  v_role public.admin_role_enum;
BEGIN
  v_app_type := lower(btrim(coalesce(NEW.raw_user_meta_data->>'app_type', '')));

  -- Church profiles are created by the authenticated church provisioning RPC.
  -- If one already exists, sync contact fields only; never overwrite its role
  -- or tenant.
  IF EXISTS (
    SELECT 1
    FROM public.admin_profiles ap
    WHERE ap.id = NEW.id
      AND lower(coalesce(ap.app_type, '')) = 'church'
  ) THEN
    UPDATE public.admin_profiles ap
    SET email = NEW.email,
        full_name = coalesce(NEW.raw_user_meta_data->>'full_name', ap.full_name),
        updated_at = now()
    WHERE ap.id = NEW.id
      AND lower(coalesce(ap.app_type, '')) = 'church';
    RETURN NEW;
  END IF;

  -- Do not pre-create a church placeholder before provision_church_v2/v3 runs.
  IF v_app_type = '' OR v_app_type = 'church' THEN
    RETURN NEW;
  END IF;

  -- SECURITY: the role is NEVER read from user metadata. Metadata is writable
  -- by the account it belongs to, so trusting it is a self-service promotion.
  v_role := 'member'::public.admin_role_enum;

  INSERT INTO public.admin_profiles (
    id,
    role,
    created_at,
    updated_at,
    tenant_id,
    email,
    app_type,
    full_name
  ) VALUES (
    NEW.id,
    v_role,
    now(),
    now(),
    -- Tenant binding comes from the validated signup flow, not from a field
    -- the account can rewrite later. handle_sacco_member_signup() owns this.
    NULL,
    NEW.email,
    coalesce(nullif(v_app_type, ''), 'sacco'),
    NEW.raw_user_meta_data->>'full_name'
  )
  ON CONFLICT (id) DO UPDATE SET
    -- Only a plain member profile may be refreshed. Anything that has been
    -- given a role or a tenant is left alone; that assignment must happen
    -- through an authenticated provisioning RPC, never through this trigger.
    email = excluded.email,
    full_name = coalesce(excluded.full_name, public.admin_profiles.full_name),
    updated_at = now()
  WHERE public.admin_profiles.role = 'member'::public.admin_role_enum
    AND public.admin_profiles.tenant_id IS NULL
    AND lower(coalesce(public.admin_profiles.app_type, '')) = 'sacco';

  RETURN NEW;
END;
$function$;

-- The signup path that writes organisation membership (migration 41) must never
-- set an elevated role either. Re-affirm it in place, so a later duplicate
-- function definition cannot quietly restore metadata-driven roles.
CREATE OR REPLACE FUNCTION public.handle_sacco_member_signup()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'kunity', 'pg_temp'
AS $function$
DECLARE
  v_app_type text;
  v_role text;
  v_tenant_id text;
  v_full_name text;
  v_first_name text;
  v_last_name text;
  v_member_number text;
  v_org_id uuid;
BEGIN
  v_app_type := NEW.raw_user_meta_data->>'app_type';
  v_role     := NEW.raw_user_meta_data->>'role';
  v_tenant_id := NEW.raw_user_meta_data->>'tenant_id';
  v_full_name := NEW.raw_user_meta_data->>'full_name';

  IF coalesce(v_app_type, '') <> 'sacco' THEN
    RETURN NEW;
  END IF;

  -- SECURITY: this trigger only ever creates a MEMBER. A self-declared
  -- 'super_admin' in signup metadata is ignored here; admin roles are granted
  -- by provisioning RPCs, not by the account being created. Anything that is
  -- not a member is simply left alone: no member row, no admin profile, and
  -- therefore no path from metadata to privilege.
  IF coalesce(v_role, '') <> 'member' THEN
    RETURN NEW;
  END IF;

  IF v_tenant_id IS NULL OR btrim(v_tenant_id) = '' THEN
    RAISE EXCEPTION 'Registration failed: your SACCO join link is missing. Ask your SACCO admin for a new link.'
      USING ERRCODE = 'check_violation';
  END IF;

  BEGIN
    v_org_id := btrim(v_tenant_id)::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'Registration failed: your SACCO join link is not valid. Ask your SACCO admin for a new link.'
      USING ERRCODE = 'check_violation';
  END;

  IF NOT EXISTS (SELECT 1 FROM kunity.organizations o WHERE o.id = v_org_id) THEN
    RAISE EXCEPTION 'Registration failed: that SACCO no longer exists. Ask your SACCO admin for a new link.'
      USING ERRCODE = 'check_violation';
  END IF;

  v_first_name := split_part(coalesce(v_full_name, ''), ' ', 1);
  v_last_name  := nullif(regexp_replace(coalesce(v_full_name, ''), '^[^ ]+ ?', ''), '');
  v_member_number := 'M-' || substr(NEW.id::text, 1, 6);

  INSERT INTO kunity.members (
    id, organization_id, member_number, first_name, last_name, email,
    status, created_at, updated_at
  ) VALUES (
    NEW.id, v_org_id, v_member_number,
    nullif(v_first_name, ''), coalesce(v_last_name, ''), NEW.email,
    'pending', now(), now()
  )
  ON CONFLICT (id) DO UPDATE SET
    organization_id = excluded.organization_id,
    first_name      = excluded.first_name,
    last_name       = excluded.last_name,
    updated_at      = now();

  -- Admin profile: 'member' is a literal, never NEW.raw_user_meta_data->>'role'.
  INSERT INTO public.admin_profiles (
    id, tenant_id, role, email, app_type, full_name, created_at, updated_at
  ) VALUES (
    NEW.id, v_org_id::text, 'member'::public.admin_role_enum, NEW.email,
    'sacco', v_full_name, now(), now()
  )
  ON CONFLICT (id) DO UPDATE SET
    tenant_id  = excluded.tenant_id,
    email      = excluded.email,
    app_type   = excluded.app_type,
    full_name  = COALESCE(excluded.full_name, public.admin_profiles.full_name),
    updated_at = now()
  WHERE public.admin_profiles.role = 'member'::public.admin_role_enum;

  RETURN NEW;
END;
$function$;

COMMIT;
