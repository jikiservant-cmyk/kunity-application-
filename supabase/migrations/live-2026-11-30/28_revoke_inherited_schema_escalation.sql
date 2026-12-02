-- 28_revoke_inherited_schema_escalation.sql
--
-- Closes two self-service privilege-escalation grants found on 2026-11-30
-- while re-auditing the live project after migration 27.
--
-- These are NOT the kunity money tables. They are self-provisioning grants in
-- leftover schemas that no code in this repository touches (verified: zero
-- references to schema('sacco') / schema('business') / schema('church') /
-- schema('hospital') anywhere under app/, lib/, components/ or hooks/).
--
-- WHY THESE TWO, AND ONLY THESE TWO
--
--   Both are pure "grant yourself a role" holes: the only predicate is
--   "this row is me", with no check that anyone ever authorised it. There is
--   no legitimate client flow that relies on them: profile rows are created
--   at signup by SECURITY DEFINER functions, and platform-admin membership is
--   an operator action, never self-service. Closing them cannot remove a
--   working feature.
--
--   1. sacco.profiles  ("own: insert", "own: update": id = auth.uid())
--      A signed-in user inserts a row for themselves with
--      is_platform_admin = true, or updates their existing row to it.
--      sacco.is_platform_admin() reads exactly that column, and 35 policies
--      in the sacco schema are written as
--      "SA: all ... using (sacco.is_platform_admin())".
--      Result: the whole sacco schema, journal_lines included, is open to a
--      plain member. 68 profile rows exist today.
--
--   2. business.platform_admins ("platform_admins_insert_own":
--      auth_user_id = auth.uid())
--      business.auth_is_platform_admin() trusts this table, 38 policies call
--      it, and business.auth_is_admin() is a thin wrapper over it. The table
--      is empty today, so the first row an attacker writes would be the first
--      platform admin.
--
-- WHAT IS DELIBERATELY NOT TOUCHED HERE
--
--   church.members (members_insert / members_rw_update / members_delete) and
--   hospital.hospital_members (hospital_members_insert_self /
--   hospital_members_update_own) have the same shape but are plausibly the
--   live write path for the separate church and hospital frontends, which are
--   not in this repository. Revoking them could break another product's
--   member management, so they are reported for owner sign-off instead of
--   being changed blind. See SECURITY_PENTEST_REPORT.md, 2026-12-02 addendum.
--
-- Safety:
--   * No table or row is dropped or modified.
--   * SELECT policies are left alone; every read path keeps working.
--   * Every admin / staff write policy in those schemas is untouched. Only
--     the two self-service policies are dropped.
--   * Signup is unaffected: profile rows are written by SECURITY DEFINER
--     functions (public.sync_public_admin_profile_from_auth_users,
--     public.handle_sacco_member_signup, sacco.handle_new_auth_user,
--     public.provision_church_v2), which run as the owner and do not need
--     these table privileges. Proven in
--     test/pentest-inherited-schema-escalation-tests.mjs.
--   * Privileges are revoked at the table level as well as by dropping the
--     policy, so a policy added later by mistake cannot silently reopen it.
--
-- Rollback: docs/rollback/2026-11-30-inherited-schema-escalation.sql
--
-- Verification after apply (both must be false):
--   select has_table_privilege('authenticated','sacco.profiles','INSERT');
--   select has_table_privilege('authenticated','business.platform_admins','INSERT');
--
-- Related, applied separately in 29:
--   REVOKE EXECUTE ON FUNCTION sacco.update_account_cached_balance()
--   -- SECURITY INVOKER trigger fn with no legitimate client caller.

BEGIN;

-- 1. sacco.profiles: close self-service write, keep "own: read".
DROP POLICY IF EXISTS "own: insert" ON sacco.profiles;
DROP POLICY IF EXISTS "own: update" ON sacco.profiles;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON sacco.profiles FROM anon, authenticated;

-- 2. business.platform_admins: platform admin membership is server-only.
DROP POLICY IF EXISTS platform_admins_insert_own ON business.platform_admins;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON business.platform_admins FROM anon, authenticated;

COMMIT;
