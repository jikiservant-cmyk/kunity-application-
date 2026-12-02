-- Rollback for 31_kunity_lockdown_assertions.sql
-- These are read-only assertion helpers; dropping them restores the exact
-- prior state (they did not exist). No data is touched.

BEGIN;

DROP FUNCTION IF EXISTS kunity.assert_no_member_write_grants();
DROP FUNCTION IF EXISTS kunity.assert_money_rpcs_service_only();
DROP FUNCTION IF EXISTS kunity.assert_no_column_write_grants();

COMMIT;
