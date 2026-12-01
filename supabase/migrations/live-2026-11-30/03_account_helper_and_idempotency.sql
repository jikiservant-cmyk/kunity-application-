-- ============================================================================
-- LIVE APPLY PACK — file 03 of 05
--
-- Fixes _org_system_account and introduces the idempotency/audit helpers.
--
-- CORRECTION AGAINST LIVE (this differs from committed migration 45):
--   kunity._org_system_account DOES NOT EXIST on the live database in ANY
--   signature. Verified:
--     SELECT ... FROM pg_proc WHERE proname IN (...)
--   returned only member_apply_loan_for_product. So there is nothing to DROP and
--   no TEXT overload to worry about. Migration 45's DROP block is therefore a
--   no-op here and is not included.
--
-- WHY THE ENUM-TYPED SIGNATURE:
--   accounts.account_category is kunity.account_category. A TEXT parameter
--   compared against it raises 42883. The fix is to type the parameter.
--
-- CORRECTION FOUND DURING LIVE APPLY (23503):
--   kunity.profiles has ZERO rows live, but many columns carry an FK to it:
--     journal_entries.created_by -> kunity.profiles(id)
--     audit_events.actor_id     -> kunity.profiles(id)
--     loans.created_by / approved_by / disbursed_by -> kunity.profiles(id)
--   Member profile_id values are the member's own id (the
--   sync_member_id_to_admin_profile trigger forces profile_id = id); 16 of 18
--   members exist in auth.users, and no trigger mirrors auth.users into
--   kunity.profiles. Writing a raw profile_id therefore aborts every money
--   movement with 23503. _profile_or_null() below coerces any candidate actor
--   to a profile that actually exists, or NULL (all these columns are nullable).
--
-- ROLLBACK: rollback-03.sql
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. FK-safe actor resolver. Returns the id only if kunity.profiles has it.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION kunity._profile_or_null(p_candidate UUID)
RETURNS UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
  SELECT p.id FROM kunity.profiles p WHERE p.id = p_candidate;
$fn$;

REVOKE ALL ON FUNCTION kunity._profile_or_null(UUID) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 1. _org_system_account, enum-typed.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION kunity._org_system_account(
  p_organization_id UUID,
  p_code            TEXT,
  p_name            TEXT,
  p_category        kunity.account_category,
  -- No defaults on the extended form, deliberately. With defaults, a 5-argument
  -- call matches BOTH this function and the legacy wrapper below, and Postgres
  -- refuses it as ambiguous (42725). Making all seven required keeps every
  -- arity resolvable, and forces each caller to state what it is opting into.
  p_deprecated_pattern TEXT,
  p_allow_provision    BOOLEAN,
  p_allow_fuzzy        BOOLEAN
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
DECLARE
  v_id UUID;
BEGIN
  IF p_organization_id IS NULL THEN
    RAISE EXCEPTION 'Organization is required to resolve a system account';
  END IF;

  -- 1. Exact code, organisational accounts only (member_id IS NULL).
  SELECT id INTO v_id
  FROM kunity.accounts
  WHERE organization_id = p_organization_id
    AND member_id IS NULL
    AND code = p_code
  ORDER BY is_system DESC, created_at ASC
  LIMIT 1;

  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;

  -- 2. Fuzzy match -- OFF BY DEFAULT, and opt-in per call site.
  --
  --    This used to run for every caller. In a money path a pattern match is how
  --    cash silently posts to the wrong account: '%INTEREST%' would happily
  --    return an account called "Interest Payable", and '%LOAN%' could return a
  --    member-facing "Loan Interest" expense account. The loan RPCs now pass
  --    p_allow_fuzzy := false and rely on exact codes only. A missing system
  --    account is an operator problem and should surface as an error, not be
  --    guessed at.
  --    p_deprecated_pattern is kept only so the argument list stays stable for
  --    existing callers; it is ignored unless p_allow_fuzzy is true.
  IF p_allow_fuzzy IS TRUE AND p_deprecated_pattern IS NOT NULL
     AND p_deprecated_pattern <> '' THEN
    SELECT id INTO v_id
    FROM kunity.accounts
    WHERE organization_id = p_organization_id
      AND member_id IS NULL
      AND account_category = p_category
      AND (code ILIKE p_deprecated_pattern OR name ILIKE p_deprecated_pattern)
    ORDER BY is_system DESC, created_at ASC
    LIMIT 1;

    IF v_id IS NOT NULL THEN
      RETURN v_id;
    END IF;
  END IF;

  -- 2b. Provisioning is opt-in too. A read-only "give me the loan receivable
  --     account" must never CREATE one as a side effect.
  IF p_allow_provision IS NOT TRUE THEN
    RETURN NULL;
  END IF;

  -- 3. Self-provision.
  --    accounts has NO unique constraint on (organization_id, code) live —
  --    verified. So a concurrent caller can create a duplicate silently; take a
  --    transaction-scoped advisory lock per (org, code) to serialise.
  PERFORM pg_advisory_xact_lock(
    hashtext('kunity.accounts:' || p_organization_id::text || ':' || p_code)
  );

  SELECT id INTO v_id
  FROM kunity.accounts
  WHERE organization_id = p_organization_id
    AND member_id IS NULL
    AND code = p_code
  ORDER BY is_system DESC, created_at ASC
  LIMIT 1;

  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;

  -- REFUSE to invent an income or equity account. A provisioned income account
  -- has no rate, no schedule and no owner: posting interest into a brand-new
  -- zero-configuration account silently changes where revenue lands, and nobody
  -- can reconcile it later. Only balance-sheet holding accounts (asset,
  -- liability) may be provisioned.
  IF p_category NOT IN ('asset', 'liability') THEN
    RAISE EXCEPTION
      'System account % (%) does not exist and cannot be auto-created in category %; create it in the chart of accounts first',
      p_code, p_name, p_category
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO kunity.accounts (
    organization_id, member_id, name, code, account_category,
    currency, cached_balance, is_active, is_system, created_at
  ) VALUES (
    p_organization_id, NULL, p_name, p_code, p_category,
    'UGX', 0, true, true, NOW()
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$fn$;

-- The 5-argument form is kept as a delegating wrapper so a caller that has not
-- been redeployed does not break on a missing function. It gets the SAFE
-- defaults: exact code only (the pattern argument is ignored), provisioning on
-- for asset/liability, fuzzy off. It cannot reach the old fuzzy behaviour at all.
CREATE OR REPLACE FUNCTION kunity._org_system_account(
  p_organization_id    UUID,
  p_code               TEXT,
  p_name               TEXT,
  p_category           kunity.account_category,
  p_pattern            TEXT
)
RETURNS UUID
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
  SELECT kunity._org_system_account(
    p_organization_id, p_code, p_name, p_category,
    p_deprecated_pattern => p_pattern,
    p_allow_provision    => true,
    p_allow_fuzzy        => false
  );
$fn$;

REVOKE ALL ON FUNCTION kunity._org_system_account(UUID, TEXT, TEXT, kunity.account_category, TEXT)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION kunity._org_system_account(UUID, TEXT, TEXT, kunity.account_category, TEXT, BOOLEAN, BOOLEAN)
  FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. Idempotency claim / complete.
--
-- The signature gains a 5th parameter (p_request). On the live database the
-- 4-argument version already exists, and CREATE OR REPLACE CANNOT change a
-- signature — it would create a second function, and the loan REPCs that call it
-- with four arguments would keep resolving to the OLD body, silently skipping
-- the member-match and request-fingerprint guards added here. Verified live:
-- both signatures ended up present. So drop it explicitly first.
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS kunity._money_claim_idempotency(UUID, UUID, TEXT, TEXT);

CREATE OR REPLACE FUNCTION kunity._money_claim_idempotency(
  p_organization_id UUID,
  p_member_id       UUID,
  p_scope           TEXT,
  p_key             TEXT,
  p_request         JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
DECLARE
  v_row kunity.money_idempotency_keys%ROWTYPE;
BEGIN
  -- Bounds must match money_idempotency_keys_key_chk exactly. Without the
  -- upper bound a 250-character key escaped this check and surfaced as a raw
  -- CHECK CONSTRAINT violation (23514), which the API maps to a 500.
  IF p_key IS NULL OR length(trim(p_key)) < 8 THEN
    RAISE EXCEPTION 'A valid idempotency key is required for this operation'
      USING ERRCODE = '22023';
  END IF;

  IF length(p_key) > 200 THEN
    RAISE EXCEPTION 'A valid idempotency key is required for this operation'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_row
  FROM kunity.money_idempotency_keys
  WHERE organization_id = p_organization_id
    AND scope = p_scope
    AND idem_key = p_key
  FOR UPDATE;

  IF FOUND THEN
    -- The unique key is (organization, scope, key) with NO member, so member B
    -- presenting member A's key would otherwise be handed A's stored result —
    -- including A's balance and journal entry id. Refuse with the same message
    -- used for an unknown member, so it is not an ownership oracle either.
    IF v_row.member_id IS DISTINCT FROM p_member_id THEN
      RAISE EXCEPTION 'Member not found in this organization' USING ERRCODE = '42501';
    END IF;

    -- A key must mean one request. Replaying it with a different amount or a
    -- different account used to return the ORIGINAL result, so the caller could
    -- believe a 10,000 withdrawal went through when 200,000 had left, or the
    -- reverse. The request fingerprint is stored with the claim.
    IF p_request IS NOT NULL AND v_row.request IS NOT NULL
       AND v_row.request IS DISTINCT FROM p_request THEN
      RAISE EXCEPTION 'This idempotency key was already used for a different request'
        USING ERRCODE = '22023';
    END IF;

    IF v_row.status = 'completed' THEN
      RETURN COALESCE(v_row.result, '{}'::jsonb) || jsonb_build_object('replayed', true);
    ELSIF v_row.status = 'in_progress' THEN
      RAISE EXCEPTION 'A request with this idempotency key is still in progress'
        USING ERRCODE = '55P03';
    ELSE
      RAISE EXCEPTION 'This idempotency key belongs to a failed attempt; use a new key to retry'
        USING ERRCODE = '23505';
    END IF;
  END IF;

  -- The claim row carries a foreign key to kunity.members and to
  -- kunity.organizations. A caller that passes a member or organization id that
  -- does not exist would otherwise surface a raw FK violation (23503) naming
  -- "money_idempotency_keys_member_fkey", which the API maps to a 500. Refuse it
  -- as an authorization failure instead: the caller has no business knowing
  -- which ids exist.
  IF NOT EXISTS (SELECT 1 FROM kunity.members m WHERE m.id = p_member_id) THEN
    RAISE EXCEPTION 'Member not found in this organization' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM kunity.organizations o WHERE o.id = p_organization_id) THEN
    RAISE EXCEPTION 'Member not found in this organization' USING ERRCODE = '42501';
  END IF;

  INSERT INTO kunity.money_idempotency_keys (
    organization_id, member_id, scope, idem_key, status, request
  ) VALUES (
    p_organization_id, p_member_id, p_scope, p_key, 'in_progress', p_request
  );

  RETURN NULL;
EXCEPTION
  WHEN unique_violation THEN
    SELECT * INTO v_row
    FROM kunity.money_idempotency_keys
    WHERE organization_id = p_organization_id
      AND scope = p_scope
      AND idem_key = p_key;

    IF v_row.member_id IS DISTINCT FROM p_member_id THEN
      RAISE EXCEPTION 'Member not found in this organization' USING ERRCODE = '42501';
    END IF;

    IF p_request IS NOT NULL AND v_row.request IS NOT NULL
       AND v_row.request IS DISTINCT FROM p_request THEN
      RAISE EXCEPTION 'This idempotency key was already used for a different request'
        USING ERRCODE = '22023';
    END IF;

    IF v_row.status = 'completed' THEN
      RETURN COALESCE(v_row.result, '{}'::jsonb) || jsonb_build_object('replayed', true);
    END IF;

    RAISE EXCEPTION 'A request with this idempotency key is still in progress'
      USING ERRCODE = '55P03';
END;
$fn$;

CREATE OR REPLACE FUNCTION kunity._money_complete_idempotency(
  p_organization_id UUID,
  p_scope           TEXT,
  p_key             TEXT,
  p_result          JSONB
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
BEGIN
  IF p_key IS NULL THEN
    RETURN;
  END IF;

  UPDATE kunity.money_idempotency_keys
  SET status = 'completed', result = p_result, completed_at = NOW()
  WHERE organization_id = p_organization_id
    AND scope = p_scope
    AND idem_key = p_key;
END;
$fn$;

-- ---------------------------------------------------------------------------
-- 3. Audit writer. Called INSIDE the money transaction so an unaudited
--    movement is impossible.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION kunity._money_audit(
  p_organization_id UUID,
  p_actor_id        UUID,
  p_event_type      TEXT,
  p_entity_type     TEXT,
  p_entity_id       UUID,
  p_description     TEXT,
  p_metadata        JSONB,
  p_ip_address      INET DEFAULT NULL,
  p_user_agent      TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, kunity, pg_temp
AS $fn$
DECLARE
  v_actor UUID;
  v_meta  JSONB;
BEGIN
  v_actor := kunity._profile_or_null(p_actor_id);

  -- kunity.profiles references auth.users(id) and is EMPTY live, so actor_id
  -- collapses to NULL on every row and the audit trail cannot say who moved the
  -- money. The raw candidate id is therefore recorded inside metadata as
  -- actor_raw, on every single audit row, whether or not it resolved. That is
  -- what lets the trail be repaired once profiles is populated: the truth was
  -- always kept, it just was not in a column.
  v_meta := COALESCE(p_metadata, '{}'::jsonb);
  IF p_actor_id IS NOT NULL AND NOT (v_meta ? 'actor_raw') THEN
    v_meta := v_meta || jsonb_build_object(
      'actor_raw',       p_actor_id,
      'actor_resolved',  (v_actor IS NOT NULL)
    );
  END IF;
  IF v_meta ? 'actor_raw' AND NOT (v_meta ? 'actor_resolved') THEN
    v_meta := v_meta || jsonb_build_object('actor_resolved', (v_actor IS NOT NULL));
  END IF;

  INSERT INTO kunity.audit_events (
    organization_id, actor_id, event_type, entity_type, entity_id,
    description, metadata, ip_address, user_agent
  ) VALUES (
    p_organization_id, v_actor, p_event_type, p_entity_type, p_entity_id,
    p_description, v_meta, p_ip_address, p_user_agent
  );
END;
$fn$;

REVOKE ALL ON FUNCTION kunity._money_claim_idempotency(UUID, UUID, TEXT, TEXT, JSONB)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION kunity._money_complete_idempotency(UUID, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION kunity._money_audit(UUID, UUID, TEXT, TEXT, UUID, TEXT, JSONB, INET, TEXT) FROM PUBLIC, anon, authenticated;

COMMIT;
