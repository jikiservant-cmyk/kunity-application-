-- Rollback for 32, 32b, 32c and 33.
--
-- Removes the caller guard and restores the member-facing RPCs to their
-- pre-32 bodies. This RE-OPENS the cross-member path if EXECUTE is ever
-- mis-granted, so only run it if the guard itself causes a problem.
--
-- Pre-32 digests (verify after restore):
--   member_withdraw_atomic         md5 5c6dd3fcb009f22d7288c8bffcdbd7ab  len 10923
--   member_repay_loan_atomic       md5 1fb5226ead7282ca4c89eae3fbcbf382  len  8746
--   member_apply_loan_for_product  md5 64392303004fceb81d6939ac59f2b0a9  len  3603  (5-arg)
--
-- How to restore the bodies: take 32b_member_rpc_caller_guard.sql and
-- 32c_legacy_loan_apply_guard.sql and delete the single line
--   PERFORM kunity._assert_caller_may_act_for(p_member_id);
-- from each function, then re-apply. The md5s above must match.

BEGIN;

-- 33: drop the assertion
DROP FUNCTION IF EXISTS kunity.assert_member_rpcs_are_guarded();

-- 32: drop the helpers (only safe once no function body references them)
DROP FUNCTION IF EXISTS kunity._assert_caller_may_act_for(uuid);
DROP FUNCTION IF EXISTS kunity._request_role_claim();

COMMIT;
