-- ============================================================================
-- 49_registration_permit_tenant_binding.sql
--
-- Close the direct-Supabase-Auth-signup tenant bypass.
--
-- BEFORE: handle_sacco_member_signup() trusted
--   raw_user_meta_data.tenant_id. That field is client-writable, so anyone with
--   the public anon key could call auth.signUp() with an active organization's
--   UUID and be given a pending Kunity membership without possessing the
--   SACCO's join link. Organization UUIDs were also publicly enumerable.
--
-- AFTER:
--   * /api/auth/registration-permit resolves a real join code server-side,
--     binds a short-lived single-use permit to (organization, email), and
--     returns the plaintext token once. Only its SHA-256 hash is stored.
--   * handle_sacco_member_signup() ignores metadata tenant_id entirely. It
--     derives the organization from a valid, unexpired, unconsumed permit and
--     consumes that permit in the same transaction as the Auth user insert.
--   * replaying the permit, using it for another email, or using it after
--     expiry aborts the Auth insert and creates no member/admin profile.
--   * anonymous organization reads are removed. Authenticated members can read
--     only id/name of their own organization (the dashboard's embedded name).
--
-- Service-role-only RPCs/table. Safe to re-run.
-- ============================================================================
BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Short-lived, single-use registration permits.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS kunity.registration_permits (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash      text NOT NULL UNIQUE,
  organization_id uuid NOT NULL REFERENCES kunity.organizations(id) ON DELETE CASCADE,
  email           text NOT NULL,
  expires_at      timestamptz NOT NULL,
  consumed_at     timestamptz,
  consumed_by     uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT registration_permits_token_hash_format
    CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT registration_permits_email_length
    CHECK (char_length(email) BETWEEN 3 AND 320)
);

CREATE INDEX IF NOT EXISTS registration_permits_org_expiry_idx
  ON kunity.registration_permits (organization_id, expires_at);
CREATE INDEX IF NOT EXISTS registration_permits_unconsumed_idx
  ON kunity.registration_permits (expires_at) WHERE consumed_at IS NULL;

ALTER TABLE kunity.registration_permits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE kunity.registration_permits FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE kunity.registration_permits TO service_role;

-- Issue a permit. Only the server (service_role) may call this. The plaintext
-- token is returned once; the database stores only its SHA-256 digest.
CREATE OR REPLACE FUNCTION kunity.issue_registration_permit(
  p_organization_id uuid,
  p_email           text,
  p_ttl_seconds     integer DEFAULT 900
)
RETURNS TABLE (token text, expires_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'kunity', 'pg_temp'
AS $function$
DECLARE
  v_email text;
  v_token text;
  v_expires timestamptz;
  v_ttl integer;
BEGIN
  v_email := lower(btrim(coalesce(p_email, '')));

  IF char_length(v_email) > 320
     OR v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' THEN
    RAISE EXCEPTION 'A valid email address is required.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF p_organization_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM kunity.organizations o
    WHERE o.id = p_organization_id
      AND o.is_active = true
      AND o.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'This SACCO is not accepting registrations.'
      USING ERRCODE = 'check_violation';
  END IF;

  v_ttl := greatest(60, least(coalesce(p_ttl_seconds, 900), 3600));
  v_expires := now() + make_interval(secs => v_ttl);
  -- 244 bits of randomness, expressed as 64 hex characters. Two UUIDv4 values
  -- avoid depending on pgcrypto's gen_random_bytes being on search_path.
  v_token := replace(gen_random_uuid()::text, '-', '')
          || replace(gen_random_uuid()::text, '-', '');

  -- Opportunistic retention: permits are useless after expiry and must not
  -- become an unbounded table.
  DELETE FROM kunity.registration_permits rp
  WHERE rp.expires_at < now() - interval '1 day';

  INSERT INTO kunity.registration_permits AS rp (
    token_hash, organization_id, email, expires_at
  ) VALUES (
    encode(sha256(convert_to(v_token, 'UTF8')), 'hex'),
    p_organization_id,
    v_email,
    v_expires
  );

  RETURN QUERY SELECT v_token, v_expires;
END;
$function$;

REVOKE ALL ON FUNCTION kunity.issue_registration_permit(uuid, text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.issue_registration_permit(uuid, text, integer)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 2. The Auth trigger derives the tenant from the permit, never from metadata.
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
  v_full_name text;
  v_first_name text;
  v_last_name text;
  v_member_number text;
  v_token text;
  v_token_hash text;
  v_permit_id uuid;
  v_org_id uuid;
BEGIN
  v_app_type := lower(btrim(coalesce(NEW.raw_user_meta_data->>'app_type', '')));
  v_role := lower(btrim(coalesce(NEW.raw_user_meta_data->>'role', '')));

  IF v_app_type <> 'sacco' OR v_role <> 'member' THEN
    RETURN NEW;
  END IF;

  -- The old code trusted NEW.raw_user_meta_data->>'tenant_id' here. It is
  -- deliberately never read: only the server-issued permit selects a tenant.
  v_token := lower(btrim(coalesce(NEW.raw_user_meta_data->>'registration_token', '')));
  IF v_token !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Registration failed: your SACCO invite is missing or invalid. Open your join link and try again.'
      USING ERRCODE = 'check_violation';
  END IF;

  v_token_hash := encode(sha256(convert_to(v_token, 'UTF8')), 'hex');

  -- FOR UPDATE makes replay atomic: a concurrent second Auth insert waits,
  -- then sees consumed_at and finds no usable permit.
  SELECT p.id, p.organization_id
    INTO v_permit_id, v_org_id
  FROM kunity.registration_permits p
  JOIN kunity.organizations o ON o.id = p.organization_id
  WHERE p.token_hash = v_token_hash
    AND p.email = lower(btrim(coalesce(NEW.email, '')))
    AND p.consumed_at IS NULL
    AND p.expires_at > now()
    AND o.is_active = true
    AND o.deleted_at IS NULL
  FOR UPDATE OF p;

  IF v_permit_id IS NULL THEN
    RAISE EXCEPTION 'Registration failed: your SACCO invite is invalid, expired, or already used. Open your join link and try again.'
      USING ERRCODE = 'check_violation';
  END IF;

  UPDATE kunity.registration_permits
  SET consumed_at = now(), consumed_by = NEW.id
  WHERE id = v_permit_id AND consumed_at IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Registration failed: your SACCO invite was already used. Open your join link and try again.'
      USING ERRCODE = 'check_violation';
  END IF;

  v_full_name := coalesce(NEW.raw_user_meta_data->>'full_name', '');
  v_first_name := split_part(v_full_name, ' ', 1);
  v_last_name := nullif(regexp_replace(v_full_name, '^[^ ]+ ?', ''), '');
  v_member_number := 'M-' || substr(NEW.id::text, 1, 6);

  -- Never move an existing member to another tenant on conflict.
  INSERT INTO kunity.members (
    id, organization_id, member_number, first_name, last_name, email,
    status, created_at, updated_at
  ) VALUES (
    NEW.id, v_org_id, v_member_number,
    nullif(v_first_name, ''), coalesce(v_last_name, ''), NEW.email,
    'pending', now(), now()
  )
  ON CONFLICT (id) DO UPDATE SET
    first_name = excluded.first_name,
    last_name = excluded.last_name,
    email = excluded.email,
    updated_at = now();

  -- Role remains a literal. Existing elevated profiles are never touched.
  INSERT INTO public.admin_profiles (
    id, tenant_id, role, email, app_type, full_name, created_at, updated_at
  ) VALUES (
    NEW.id, v_org_id::text, 'member'::public.admin_role_enum, NEW.email,
    'sacco', nullif(v_full_name, ''), now(), now()
  )
  ON CONFLICT (id) DO UPDATE SET
    email = excluded.email,
    full_name = coalesce(excluded.full_name, public.admin_profiles.full_name),
    updated_at = now()
  WHERE public.admin_profiles.role = 'member'::public.admin_role_enum;

  RETURN NEW;
END;
$function$;

-- The mirror path must not become a second, weaker tenant-binding route.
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

  IF NEW.tenant_id IS NULL OR btrim(NEW.tenant_id) = '' THEN
    RETURN NEW;
  END IF;

  BEGIN
    v_org_id := btrim(NEW.tenant_id)::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN NEW;
  END;

  IF NOT EXISTS (
    SELECT 1 FROM kunity.organizations o
    WHERE o.id = v_org_id AND o.is_active = true AND o.deleted_at IS NULL
  ) THEN
    RETURN NEW;
  END IF;

  v_name := COALESCE(NEW.full_name, NEW.email, NEW.id::text);
  v_first := COALESCE(NULLIF(split_part(v_name, ' ', 1), ''), 'User');
  v_last := COALESCE(NULLIF(split_part(v_name, ' ', 2), ''), v_first);

  INSERT INTO kunity.members (
    id, organization_id, profile_id, member_number,
    first_name, last_name, other_names, email, status, created_at, updated_at
  ) VALUES (
    NEW.id, v_org_id, NEW.id, NEW.id::text,
    v_first, v_last, NULL, NEW.email, 'pending'::text, now(), now()
  )
  ON CONFLICT (id) DO UPDATE SET
    profile_id = EXCLUDED.profile_id,
    first_name = EXCLUDED.first_name,
    last_name = EXCLUDED.last_name,
    email = EXCLUDED.email,
    other_names = EXCLUDED.other_names,
    updated_at = now();
    -- organization_id intentionally not updated: a mirror must never move a
    -- member between SACCOs.

  RETURN NEW;
END;
$function$;

-- ---------------------------------------------------------------------------
-- 3. Remove the public organization directory; keep the member dashboard's
--    embedded organization name scoped to the member's own row.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION kunity.is_member_of_organization(p_organization_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'kunity', 'pg_temp'
SET row_security TO 'off'
AS $function$
  SELECT p_organization_id IS NOT NULL
     AND auth.uid() IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM kunity.members m
       WHERE m.organization_id = p_organization_id
         AND m.id = auth.uid()
         AND m.deleted_at IS NULL
     );
$function$;

REVOKE ALL ON FUNCTION kunity.is_member_of_organization(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.is_member_of_organization(uuid)
  TO authenticated, service_role;

-- Remove both table-level and historical column-level client grants.
REVOKE ALL ON TABLE kunity.organizations FROM anon, authenticated;
DO $revoke_columns$
DECLARE
  v_column text;
BEGIN
  FOR v_column IN
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'kunity' AND table_name = 'organizations'
  LOOP
    EXECUTE format(
      'REVOKE ALL PRIVILEGES (%I) ON kunity.organizations FROM anon, authenticated',
      v_column
    );
  END LOOP;
END;
$revoke_columns$;

GRANT SELECT (id, name) ON kunity.organizations TO authenticated;

DROP POLICY IF EXISTS organizations_read_active ON kunity.organizations;
DROP POLICY IF EXISTS organizations_select_own ON kunity.organizations;
CREATE POLICY organizations_select_own ON kunity.organizations
  FOR SELECT TO authenticated
  USING (kunity.is_member_of_organization(id));

COMMIT;