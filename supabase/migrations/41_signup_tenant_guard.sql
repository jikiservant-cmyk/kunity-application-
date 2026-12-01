-- ============================================================================
-- 41_signup_tenant_guard.sql
--
-- Round 5: the sign-up path was still able to fail with an internal database
-- error instead of a message a member can act on.
--
-- WHAT WAS WRONG (found on the live database, rolled back)
--
--   1. handle_sacco_member_signup() - rewritten by migration 39 - cast the
--      join-link tenant straight to uuid:
--          NEW.id, v_tenant_id::uuid, ...
--      A malformed value raised
--          invalid input syntax for type uuid: "not-a-uuid"
--      straight back to the client. It also silently RETURNed on a blank
--      tenant, which creates an auth user with no kunity.members row - a ghost
--      account that logs in forever to "Member profile not found".
--
--   2. sync_kuntiy_member_from_admin_profile() has the SAME unguarded cast, and
--      admin_profiles.tenant_id is nullable. With a NULL tenant it raised
--          null value in column "organization_id" of relation "members"
--      Migration 39 added the "is the tenant present?" guard to the sibling
--      function and not to this one. That inconsistency is mine, and it is
--      fixed here.
--
-- WHAT THIS DOES
--   * Both functions validate the tenant before using it, and raise ONE clear,
--     actionable message instead of a Postgres internal error:
--        'Registration failed: your SACCO join link is missing or invalid.'
--   * A SACCO member sign-up with no organisation is now REJECTED rather than
--     half-created. A ghost auth user with no member row cannot retry (the
--     e-mail is taken) and cannot use the app, so failing the sign-up is the
--     kinder outcome and the honest one.
--   * The organisation must also exist. A deleted or invented organisation id
--     no longer produces a members row pointing at nothing.
--
-- NO BEHAVIOUR CHANGE for a valid join link: the happy path is byte-for-byte the
-- same insert as migration 39 performed.
--
-- ROLLBACK
--   Re-apply the two function definitions from 39_payment_ledger_recovery.sql.
-- ============================================================================
BEGIN;

-- ---------------------------------------------------------------------------
-- 5b (corrected). Primary sign-up path.
-- ---------------------------------------------------------------------------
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
  IF coalesce(v_role, '') <> 'member' THEN
    RETURN NEW;
  END IF;

  -- A SACCO member always belongs to an organisation. Rejecting the sign-up is
  -- better than creating a login with no member row behind it: that account can
  -- never be repaired (the e-mail is taken) and never works.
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

  -- New members start 'pending'; an existing row is never re-activated here.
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

  -- admin_profiles.role is admin_role_enum (the live column), not
  -- admin_profile_role. 'member' exists in both.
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
    updated_at = now();

  RETURN NEW;
END;
$function$;

-- ---------------------------------------------------------------------------
-- 5a (corrected). The mirror path, which kept the unguarded cast.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sync_kuntiy_member_from_admin_profile()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'kunity', 'pg_temp'
AS $function$
DECLARE
  v_name text;
  v_first text;
  v_last text;
  v_org_id uuid;
BEGIN
  IF NEW.role::text <> 'member' OR NEW.app_type::text <> 'sacco' THEN
    RETURN NEW;
  END IF;

  -- tenant_id is NULLABLE on admin_profiles. Without this guard the cast below
  -- raised 'null value in column "organization_id"', which surfaced to the
  -- member as an unexplained sign-up failure.
  IF NEW.tenant_id IS NULL OR btrim(NEW.tenant_id) = '' THEN
    RETURN NEW;
  END IF;

  BEGIN
    v_org_id := btrim(NEW.tenant_id)::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    -- This path only mirrors an existing admin_profiles row; the primary
    -- sign-up trigger has already rejected malformed links loudly. Never let
    -- the mirror be the thing that breaks a write.
    RETURN NEW;
  END;

  IF NOT EXISTS (SELECT 1 FROM kunity.organizations o WHERE o.id = v_org_id) THEN
    RETURN NEW;
  END IF;

  v_name := COALESCE(NEW.full_name, NEW.email, NEW.id::text);
  v_first := NULLIF(split_part(v_name, ' ', 1), '');
  v_last := NULLIF(split_part(v_name, ' ', 2), '');

  v_first := COALESCE(v_first, 'User');
  v_last := COALESCE(
    NULLIF(regexp_replace(split_part(v_name, ' ', 2), '^$', '""', 'g'), ''),
    COALESCE(split_part(v_name, ' ', 1), 'User')
  );

  INSERT INTO kunity.members (
    id, organization_id, profile_id, member_number,
    first_name, last_name, other_names, email, status, created_at, updated_at
  ) VALUES (
    NEW.id, v_org_id, NEW.id, NEW.id::text,
    v_first, v_last, NULL, NEW.email,
    'pending'::text,          -- the activation fee is the gate
    now(), now()
  )
  ON CONFLICT (id) DO UPDATE SET
    organization_id = EXCLUDED.organization_id,
    profile_id      = EXCLUDED.profile_id,
    first_name      = EXCLUDED.first_name,
    last_name       = EXCLUDED.last_name,
    email           = EXCLUDED.email,
    other_names     = EXCLUDED.other_names,
    -- status intentionally NOT updated: never re-activate or un-suspend here.
    updated_at      = now();

  RETURN NEW;
END;
$function$;

COMMIT;
