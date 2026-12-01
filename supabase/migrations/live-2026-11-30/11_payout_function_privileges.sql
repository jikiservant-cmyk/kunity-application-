-- ============================================================================
-- 11. Close the PUBLIC execute grant on payout functions
--
-- THE VULNERABILITY (found by pentest, round 21, and it was MINE)
--
--   CREATE FUNCTION grants EXECUTE to PUBLIC by default. A function with
--   `proacl = NULL` has never had its privileges set, so it keeps that default —
--   which means `anon` and `authenticated` can call it through PostgREST:
--
--     POST /rest/v1/rpc/settle_payout_from_notification
--
--   10_payout_settlement_notification.sql ends with
--
--     REVOKE ALL ON FUNCTION kunity.settle_payout_from_notification(...) FROM PUBLIC;
--
--   ...but when the function was first pushed to the live database by hand the
--   REVOKE was NOT included. The live ACL stayed NULL and the function was open.
--
--   Proven live before this file:
--
--     SET LOCAL ROLE anon;
--     SELECT kunity.settle_payout_from_notification(<a member's real payout id>,
--                                                   'FORGED-BY-ANON', true,
--                                                   NULL, 'FAKE-PROVIDER-REF');
--     -> { "success": true, "status": "sent", "already_settled": false }
--
--   The payout row went to status='sent' with a falsified provider reference.
--   Consequence: a member's withdrawal is marked PAID although no money moved.
--   The member's balance was already debited by member_withdraw_atomic, so the
--   member loses the money; the dispatcher will never send it, because the row
--   is no longer claimable; and the reconciliation poller skips 'sent' rows.
--
--   A second function was exposed the same way:
--   kunity.sync_member_id_to_admin_profile() (a trigger function — trigger
--   functions cannot be invoked via RPC, so it is hygiene rather than an
--   exploit, but it should not be PUBLIC either).
--
-- THE RULE THIS ENCODES
--
--   Every SECURITY DEFINER function in `kunity` must be executable by
--   service_role only. `kunity` is NOT a PostgREST-exposed schema by default,
--   but the app does call `.schema('kunity').rpc(...)` with the service key, and
--   anything reachable is reachable by every role that has the grant. Least
--   privilege, applied explicitly.
--
--   test/payout-pentest-tests.mjs asserts this invariant against the live
--   database, so a future function created without a REVOKE fails the suite
--   instead of quietly shipping another hole.
-- ============================================================================

BEGIN;

-- The money-moving function: service_role only.
REVOKE ALL ON FUNCTION kunity.settle_payout_from_notification(UUID, TEXT, BOOLEAN, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.settle_payout_from_notification(UUID, TEXT, BOOLEAN, TEXT, TEXT)
  TO service_role;

-- Trigger function that was also left on the default PUBLIC grant.
-- Guarded: this function is created by the app's main migration set, not by this
-- live pack, and a REVOKE naming a function that does not exist aborts the whole
-- migration. Applying this file to a database without it must be a no-op, not a
-- failure — the rule is "leave it closed", not "it must exist here".
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_proc p
    WHERE p.pronamespace = 'kunity'::regnamespace
      AND p.proname = 'sync_member_id_to_admin_profile'
      AND p.pronargs = 0
  ) THEN
    EXECUTE 'REVOKE ALL ON FUNCTION kunity.sync_member_id_to_admin_profile() '
         || 'FROM PUBLIC, anon, authenticated';
  END IF;
END $$;

-- Belt and braces: re-assert the payout engine's grants. These were already
-- correct (verified live), but a REVOKE is idempotent and this file is the one
-- place the intent is written down.
REVOKE ALL ON FUNCTION kunity.reverse_failed_payout(UUID, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.reverse_failed_payout(UUID, TEXT, TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION kunity.member_withdraw_atomic(UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION kunity.member_withdraw_atomic(UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT)
  TO service_role;

COMMIT;
