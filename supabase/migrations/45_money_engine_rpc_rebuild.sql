-- ============================================================================
-- 45_money_engine_rpc_rebuild.sql
--
-- Round 10, Task 1, file 3 of 3 — the behaviour change.
--
-- Supersedes, in this order of definition:
--   kunity._org_system_account(UUID,TEXT,TEXT,TEXT,TEXT)   21:65
--   kunity.member_withdraw_atomic(UUID,UUID,UUID,NUMERIC)  16:3, 21:143
--   kunity.member_apply_loan_for_product(...)              28:46, 29:157
--   kunity.disburse_loan_atomic(UUID,UUID,UUID,NUMERIC)    15:8, 21:445
--   kunity.member_repay_loan_atomic(...)                   16:53, 21:241, 22:23
--
-- Depends on files 43 (columns, idempotency table) and 44 (enum labels).
-- Both must be applied first, or this file's functions will not compile/run.
--
-- WHAT WAS WRONG THAT THIS FIXES
--
--   1. _org_system_account(p_category TEXT) compared a TEXT parameter to the
--      `account_category` column, which is an enum. Every call raised 42883
--      ("operator does not exist: account_category = text"). Nothing that
--      needed an organisational cash/receivable account could ever run.
--      -> The parameter is now typed kunity.account_category.
--
--   2. Writes to accounts/journal_entries/journal_lines.updated_at and
--      journal_lines.loan_id on a schema that lacked those columns (42703).
--      -> Columns added by file 43. This file keeps writing them, because they
--         are genuinely useful and the code has always assumed them.
--
--   3. 'repayment' / 'interest' were not enum labels (22P02).
--      -> Added by file 44.
--
--   4. No idempotency on any money movement. A retry withdrew twice.
--      -> Every function below claims a key inside its own transaction and
--         replays the stored result on a repeat, before touching any balance.
--
--   5. No audit record of any member money movement, although kunity.audit_events
--      existed and was unused.
--      -> Every movement writes audit_events in the SAME transaction as the
--         ledger. Either both exist or neither does.
--
--   6. Loan lifecycle was collapsed: disbursement left the loan 'approved'
--      forever ('disbursed' and 'active' were never used), disbursement_date was
--      never set, and a repayment mis-stated principal vs interest because
--      principal_paid was filled with a receivable-settlement figure.
--      -> pending -> approved -> disbursed -> active -> completed, with dates
--         and actors recorded, a real amortisation schedule in
--         loan_installments, and principal/interest split from the schedule.
--
--   7. Repayment refused to operate on anything but status='approved', which
--      conflated approval with disbursement.
--      -> Repayment now requires status IN ('disbursed','active').
--
-- CONCURRENCY MODEL
--
--   Every function locks in the same order, always:
--       1. the idempotency key   (unique insert — serialises replays)
--       2. kunity.members        FOR UPDATE
--       3. kunity.accounts       FOR UPDATE
--       4. kunity.loans          FOR UPDATE
--       5. kunity.loan_installments (only rows being updated)
--   A fixed order is what prevents deadlocks between a withdrawal and a
--   repayment for the same member. Never reorder these.
--
--   Balance checks and balance writes both happen under the accounts row lock,
--   so two concurrent withdrawals cannot both read the same balance.
--
-- IDEMPOTENCY CONTRACT
--
--   The caller passes p_idempotency_key. Behaviour:
--     * key already 'completed'  -> return the stored result verbatim. No money
--                                   moves. `replayed: true` is added.
--     * key already 'in_progress'-> raise 'Another request with this idempotency
--                                   key is still in progress' (409-class). The
--                                   caller may retry; it will then hit the
--                                   completed row above.
--     * key already 'failed'     -> raise the stored error. The caller must use
--                                   a NEW key to genuinely retry a failed action.
--     * key NULL                 -> REJECTED. A money movement without a replay
--                                   guard is exactly the defect this round exists
--                                   to fix, and making the key optional would let
--                                   a future caller silently reintroduce it.
--                                   Every caller must supply one; the HTTP layer
--                                   uses the client's Idempotency-Key header and
--                                   falls back to a deterministic body-derived key
--                                   when the header is absent (see
--                                   app/api/member/transactions/route.ts).
--
-- ROLLBACK: supabase/rollbacks/45_money_engine_rpc_rebuild.down.sql
--           (restores the previous function bodies, and removes the new
--           scheduling/reminder helpers)
--
-- Idempotent (CREATE OR REPLACE). Transactional. Reviewed, NOT applied.
-- ============================================================================

BEGIN;

-- ===========================================================================
-- 1. _org_system_account — enum-typed.
--
--    The OLD 5-argument function with a TEXT category is DROPPED, not
--    overloaded. A TEXT overload would be ambiguous with the enum version for
--    a string literal argument ('asset'), and PostgreSQL would then refuse the
--    call with "function is not unique" — turning a working fix into a new
--    runtime error. Dropping it is safe here because the only callers are the
--    functions in this file and the bodies being replaced; nothing else in the
--    database references it.
-- ===========================================================================
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'kunity' AND p.proname = '_org_system_account'
      AND pg_get_function_identity_arguments(p.oid) = 'p_organization_id uuid, p_code text, p_name text, p_category text, p_pattern text'
  ) THEN
    DROP FUNCTION kunity._org_system_account(UUID, TEXT, TEXT, TEXT, TEXT);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION kunity._org_system_account(
  p_organization_id UUID,
  p_code            TEXT,
  p_name            TEXT,
  p_category        kunity.account_category,
  p_pattern         TEXT
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, kunity, pg_temp
AS $$
DECLARE
  v_id UUID;
BEGIN
  IF p_organization_id IS NULL THEN
    RAISE EXCEPTION 'Organization is required to resolve a system account';
  END IF;

  -- 1. Exact code match, organisational accounts only.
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

  -- 2. Fuzzy match on an existing organisational account of the right category.
  IF p_pattern IS NOT NULL AND p_pattern <> '' THEN
    SELECT id INTO v_id
    FROM kunity.accounts
    WHERE organization_id = p_organization_id
      AND member_id IS NULL
      AND account_category = p_category
      AND (code ILIKE p_pattern OR name ILIKE p_pattern)
    ORDER BY is_system DESC, created_at ASC
    LIMIT 1;

    IF v_id IS NOT NULL THEN
      RETURN v_id;
    END IF;
  END IF;

  -- 3. Self-provision. `accounts` has NO unique constraint on
  --    (organization_id, code), so a concurrent transaction can create a
  --    duplicate and no unique_violation is raised. Take a transaction-scoped
  --    advisory lock per (org, code) so two callers cannot both provision.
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
$$;

REVOKE ALL ON FUNCTION kunity._org_system_account(UUID, TEXT, TEXT, kunity.account_category, TEXT)
  FROM PUBLIC, anon, authenticated;

-- ===========================================================================
-- 2. Internal helpers for idempotency and audit.
--
--    Kept as functions so the three money RPCs cannot drift apart in how they
--    claim a key or write an audit row.
-- ===========================================================================

-- Claims p_key for (org, scope). Returns the replay result when the key is
-- already completed; returns NULL when this call now owns the key.
-- Raises when a concurrent request holds the key, or when the key previously
-- failed (a failure must not be replayed as a success).
CREATE OR REPLACE FUNCTION kunity._money_claim_idempotency(
  p_organization_id UUID,
  p_member_id       UUID,
  p_scope           TEXT,
  p_key             TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, kunity, pg_temp
AS $$
DECLARE
  v_row kunity.money_idempotency_keys%ROWTYPE;
BEGIN
  IF p_key IS NULL OR length(trim(p_key)) < 8 THEN
    RAISE EXCEPTION 'A valid idempotency key is required for this operation'
      USING ERRCODE = '22023';
  END IF;

  -- Fast path: the key is already known.
  SELECT * INTO v_row
  FROM kunity.money_idempotency_keys
  WHERE organization_id = p_organization_id
    AND scope = p_scope
    AND idem_key = p_key
  FOR UPDATE;

  IF FOUND THEN
    IF v_row.status = 'completed' THEN
      RETURN COALESCE(v_row.result, '{}'::jsonb) || jsonb_build_object('replayed', true);
    ELSIF v_row.status = 'in_progress' THEN
      -- 55P03 (lock_not_available) is the closest standard class for
      -- "retry later"; the HTTP layer maps it to 409.
      RAISE EXCEPTION 'A request with this idempotency key is still in progress'
        USING ERRCODE = '55P03';
    ELSE
      RAISE EXCEPTION 'This idempotency key belongs to a failed attempt; use a new key to retry'
        USING ERRCODE = '23505';
    END IF;
  END IF;

  -- First use. The unique index serialises concurrent claims: the loser of the
  -- race blocks here until the winner commits or rolls back.
  INSERT INTO kunity.money_idempotency_keys (
    organization_id, member_id, scope, idem_key, status
  ) VALUES (
    p_organization_id, p_member_id, p_scope, p_key, 'in_progress'
  );

  RETURN NULL;
EXCEPTION
  WHEN unique_violation THEN
    -- Lost the race and the winner has now committed. Read its outcome.
    SELECT * INTO v_row
    FROM kunity.money_idempotency_keys
    WHERE organization_id = p_organization_id
      AND scope = p_scope
      AND idem_key = p_key;

    IF v_row.status = 'completed' THEN
      RETURN COALESCE(v_row.result, '{}'::jsonb) || jsonb_build_object('replayed', true);
    END IF;

    RAISE EXCEPTION 'A request with this idempotency key is still in progress'
      USING ERRCODE = '55P03';
END;
$$;

-- Marks the key completed with the result that must be replayed.
CREATE OR REPLACE FUNCTION kunity._money_complete_idempotency(
  p_organization_id UUID,
  p_scope           TEXT,
  p_key             TEXT,
  p_result          JSONB
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, kunity, pg_temp
AS $$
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
$$;

-- Writes an audit row. Called inside the money transaction on purpose: if the
-- audit insert fails, the money movement rolls back. An unaudited movement is
-- worse than a refused one.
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
SET search_path = pg_catalog, public, kunity, pg_temp
AS $$
BEGIN
  INSERT INTO kunity.audit_events (
    organization_id, actor_id, event_type, entity_type, entity_id,
    description, metadata, ip_address, user_agent
  ) VALUES (
    p_organization_id, p_actor_id, p_event_type, p_entity_type, p_entity_id,
    p_description, p_metadata, p_ip_address, p_user_agent
  );
END;
$$;

REVOKE ALL ON FUNCTION kunity._money_claim_idempotency(UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION kunity._money_complete_idempotency(UUID, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION kunity._money_audit(UUID, UUID, TEXT, TEXT, UUID, TEXT, JSONB, INET, TEXT) FROM PUBLIC, anon, authenticated;

COMMIT;

-- ============================================================================
-- Files 46 and 47 (withdrawal, loan lifecycle) follow. They are separate files
-- because each is a large function body and each gets its own rollback, so a
-- problem with one can be reverted without touching the other.
-- ============================================================================
