-- ============================================================================
-- ROLLBACK for 27_revoke_member_financial_write_policies.sql
--
-- Captured 2026-11-30 from the live project before the migration was applied.
-- Every statement is EXACTLY as read from pg_policies at that time.
--
-- WARNING: applying this restores the ten attacks listed in migration 27.
-- Use only if 27 breaks something that cannot be fixed forward.
-- ============================================================================
BEGIN;

CREATE POLICY journal_lines_delete_own ON kunity.journal_lines
  AS PERMISSIVE FOR DELETE TO authenticated USING (member_id = auth.uid());
CREATE POLICY journal_lines_insert_own ON kunity.journal_lines
  AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK (member_id = auth.uid());
CREATE POLICY journal_lines_update_own ON kunity.journal_lines
  AS PERMISSIVE FOR UPDATE TO authenticated USING (member_id = auth.uid()) WITH CHECK (member_id = auth.uid());

CREATE POLICY journal_entries_delete_member_org ON kunity.journal_entries
  AS PERMISSIVE FOR DELETE TO authenticated USING (EXISTS (SELECT 1 FROM kunity.members m WHERE m.organization_id = journal_entries.organization_id AND m.id = auth.uid()));
CREATE POLICY journal_entries_insert_member_org ON kunity.journal_entries
  AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK (EXISTS (SELECT 1 FROM kunity.members m WHERE m.organization_id = journal_entries.organization_id AND m.id = auth.uid()));
CREATE POLICY journal_entries_update_member_org ON kunity.journal_entries
  AS PERMISSIVE FOR UPDATE TO authenticated USING (EXISTS (SELECT 1 FROM kunity.members m WHERE m.organization_id = journal_entries.organization_id AND m.id = auth.uid()));

CREATE POLICY accounts_delete_own ON kunity.accounts
  AS PERMISSIVE FOR DELETE TO authenticated USING (member_id = auth.uid());
CREATE POLICY accounts_insert_own ON kunity.accounts
  AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK (member_id = auth.uid());
CREATE POLICY accounts_update_own ON kunity.accounts
  AS PERMISSIVE FOR UPDATE TO authenticated USING (member_id = auth.uid()) WITH CHECK (member_id = auth.uid());

CREATE POLICY audit_events_delete_own ON kunity.audit_events
  AS PERMISSIVE FOR DELETE TO authenticated USING (actor_id = auth.uid());
CREATE POLICY audit_events_insert_own ON kunity.audit_events
  AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK (actor_id = auth.uid());
CREATE POLICY audit_events_update_own ON kunity.audit_events
  AS PERMISSIVE FOR UPDATE TO authenticated USING (actor_id = auth.uid()) WITH CHECK (actor_id = auth.uid());

CREATE POLICY org_settings_delete_own ON kunity.org_settings
  AS PERMISSIVE FOR DELETE TO authenticated USING (EXISTS (SELECT 1 FROM kunity.members m WHERE m.organization_id = org_settings.organization_id AND m.id = auth.uid()));
CREATE POLICY org_settings_insert_own ON kunity.org_settings
  AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK (EXISTS (SELECT 1 FROM kunity.members m WHERE m.organization_id = org_settings.organization_id AND m.id = auth.uid()));
CREATE POLICY org_settings_update_own ON kunity.org_settings
  AS PERMISSIVE FOR UPDATE TO authenticated USING (EXISTS (SELECT 1 FROM kunity.members m WHERE m.organization_id = org_settings.organization_id AND m.id = auth.uid()));

CREATE POLICY sacco_wallets_delete_own ON kunity.sacco_wallets
  AS PERMISSIVE FOR DELETE TO authenticated USING (owner_profile_id = auth.uid());
CREATE POLICY sacco_wallets_insert_own ON kunity.sacco_wallets
  AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK (owner_profile_id = auth.uid());
CREATE POLICY sacco_wallets_update_own ON kunity.sacco_wallets
  AS PERMISSIVE FOR UPDATE TO authenticated USING (owner_profile_id = auth.uid()) WITH CHECK (owner_profile_id = auth.uid());

CREATE POLICY loan_applications_delete_own ON kunity.loan_applications
  AS PERMISSIVE FOR DELETE TO authenticated USING (member_id = auth.uid());
CREATE POLICY loan_applications_insert_own ON kunity.loan_applications
  AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK (member_id = auth.uid());
CREATE POLICY loan_applications_update_own ON kunity.loan_applications
  AS PERMISSIVE FOR UPDATE TO authenticated USING (member_id = auth.uid()) WITH CHECK (member_id = auth.uid());

CREATE POLICY reconciliation_sessions_delete_own ON kunity.reconciliation_sessions
  AS PERMISSIVE FOR DELETE TO authenticated USING (created_by = auth.uid());
CREATE POLICY reconciliation_sessions_insert_own ON kunity.reconciliation_sessions
  AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK (created_by = auth.uid());
CREATE POLICY reconciliation_sessions_update_own ON kunity.reconciliation_sessions
  AS PERMISSIVE FOR UPDATE TO authenticated USING (created_by = auth.uid()) WITH CHECK (created_by = auth.uid());

-- Verified verbatim from pg_policies: the predicate is an equality against a
-- scalar subquery, NOT an IN (SELECT ...).
CREATE POLICY wallets_delete_own ON public.wallets
  AS PERMISSIVE FOR DELETE TO authenticated
  USING (tenant_id = (SELECT ap.tenant_id FROM public.admin_profiles ap WHERE ap.id = auth.uid()));
CREATE POLICY wallets_insert_own ON public.wallets
  AS PERMISSIVE FOR INSERT TO authenticated
  WITH CHECK (tenant_id = (SELECT ap.tenant_id FROM public.admin_profiles ap WHERE ap.id = auth.uid()));
CREATE POLICY wallets_update_own ON public.wallets
  AS PERMISSIVE FOR UPDATE TO authenticated
  USING (tenant_id = (SELECT ap.tenant_id FROM public.admin_profiles ap WHERE ap.id = auth.uid()))
  WITH CHECK (tenant_id = (SELECT ap.tenant_id FROM public.admin_profiles ap WHERE ap.id = auth.uid()));

GRANT INSERT, UPDATE, DELETE ON
  kunity.journal_lines, kunity.journal_entries, kunity.accounts,
  kunity.audit_events, kunity.org_settings, kunity.sacco_wallets,
  kunity.loan_applications, kunity.reconciliation_sessions
  TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.wallets TO authenticated;

COMMIT;
