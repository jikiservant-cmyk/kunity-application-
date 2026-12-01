-- ============================================================================
-- 42_payment_reference_uniqueness.sql
--
-- Round 6. Two defects, one of which loses money.
--
-- DEFECT 1 - a payment reference was not unique, and the engine trusts it.
--
--   kunity.payment_requests.internal_reference had only a NON-UNIQUE index, and
--   the money engine looks a payment up with:
--
--       SELECT * INTO v_pr
--       FROM kunity.payment_requests
--       WHERE internal_reference = p_reference
--       FOR UPDATE;
--
--   With two rows sharing a reference that returns an ARBITRARY one. If the
--   wrong row is selected the engine compares the gateway's amount against the
--   wrong intent and returns "Amount mismatch". Nothing is posted, the member is
--   not credited, and every retry fails the same way - the payment is
--   permanently unpostable even though the money was collected. Reproduced on
--   the live database (rolled back): member B's real 2000 payment was refused
--   forever because member A held a 1000 intent with the same reference.
--
--   The application generates unique references today (a random idempotency
--   key), so this is latent rather than active. It is still one gateway
--   behaviour away from a silent, permanent money loss, and the database is the
--   right place to make it impossible.
--
--   Scope: GLOBAL, not per organization. The engine's lookup has NO organization
--   filter, so a reference reused across two SACCOs is worse than a mismatch: the
--   engine would take the OTHER tenant's row and post this payment into the wrong
--   SACCO's books. Per-organization uniqueness would leave that open, so the
--   constraint is global - which is also what this repository's own schema
--   declares (test/financial-base-schema.sql: `internal_reference TEXT UNIQUE`).
--   Production was missing the constraint the repo asked for; this restores it.
--   NULLs remain allowed and are treated as distinct, for any legacy row.
--
-- DEFECT 2 - 'pending_approval' was a dead end I created.
--
--   Migration 39 widened members_status_check to include 'pending_approval', but
--   kunity.activate_member_on_activation_payment() only promotes a member
--   WHERE status = 'pending'. So a member parked in 'pending_approval' - the
--   natural state for "approved by the SACCO, activation fee not yet paid" -
--   could pay the fee, have it booked as income, and never be activated.
--   Nothing in the application sets that status yet, which is why nobody has hit
--   it; adding it to the vocabulary without teaching the activation trigger about
--   it was an incomplete change, and this closes it.
--
-- WHAT THIS DOES
--   * Adds a global UNIQUE index on internal_reference when the existing data
--     already satisfies it; otherwise raises, naming the offending references,
--     rather than pretending the database is clean.
--   * Replaces activate_member_on_activation_payment() so an approved-pending
--     member activates on a qualifying payment, exactly like a pending one.
--
-- ROLLBACK
--   DROP INDEX kunity.payment_requests_internal_reference_key; and re-apply
--   the previous trigger function from the live definition.
-- ============================================================================
BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Refuse to build the constraint on dirty data, and say exactly why.
-- ---------------------------------------------------------------------------
DO $guard$
DECLARE
  v_bad text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'kunity' AND indexname = 'payment_requests_internal_reference_key'
  ) THEN
    SELECT string_agg(format('%s x%s', internal_reference, n), ', ')
      INTO v_bad
    FROM (
      SELECT internal_reference, count(*) AS n
      FROM kunity.payment_requests
      WHERE internal_reference IS NOT NULL
      GROUP BY internal_reference
      HAVING count(*) > 1
    ) d;

    IF v_bad IS NOT NULL THEN
      RAISE EXCEPTION
        'Cannot make payment references unique - duplicate references exist: %. Resolve these manually first.', v_bad;
    END IF;

    -- Name matches the constraint name the repo schema would have produced.
    CREATE UNIQUE INDEX payment_requests_internal_reference_key
      ON kunity.payment_requests (internal_reference);
  END IF;
END
$guard$;

-- ---------------------------------------------------------------------------
-- 2. 'pending_approval' must be able to activate.
--    Otherwise identical to the live definition.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION kunity.activate_member_on_activation_payment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'kunity', 'pg_temp'
AS $function$
BEGIN
  IF (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM NEW.status)
     AND kunity.is_qualifying_activation_payment(
           NEW.payment_type,
           NEW.internal_reference,
           NEW.direction,
           NEW.currency,
           NEW.amount,
           NEW.status::text
         )
  THEN
    UPDATE kunity.members
    SET status = 'active', updated_at = CURRENT_TIMESTAMP
    WHERE id = NEW.member_id
      AND organization_id = NEW.organization_id
      -- 'pending_approval' means the SACCO has approved but the fee is unpaid.
      -- Paying it must complete the activation; previously that member paid and
      -- stayed unactivated forever.
      AND status IN ('pending', 'pending_approval');
  END IF;
  RETURN NEW;
END;
$function$;

COMMIT;
