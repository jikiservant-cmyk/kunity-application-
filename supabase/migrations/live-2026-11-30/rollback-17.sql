-- Restore member_withdraw_atomic without the destination-phone parameter.
--
-- The 9-argument version is dropped rather than replaced: leaving it in place
-- next to the 8-argument one creates an overload, and a later 8-argument caller
-- would silently keep the new behaviour.
DROP FUNCTION IF EXISTS kunity.member_withdraw_atomic(UUID, UUID, UUID, NUMERIC, TEXT, UUID, INET, TEXT, TEXT);
-- 06_withdrawal_settings.sql then recreates the 8-argument version.
