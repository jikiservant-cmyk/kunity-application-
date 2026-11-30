-- supabase/migrations/01_indexes_and_rls.sql
-- Run this script in your Supabase SQL editor to scale to 10k+ users

-- ==============================================================================
-- 1. DATABASE INDEXES FOR SCALABILITY
-- Essential for speeding up lookups with 10k+ users.
-- ==============================================================================

-- Profiles indexes
-- NOTE (2026-11-30): kunity.profiles has no organization_id column - a profile is
-- a login, a member is the tenant-bound record. The index is created only when
-- the column exists so this file applies to a database built from 00_baseline.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema='kunity' AND table_name='profiles' AND column_name='organization_id') THEN
    CREATE INDEX IF NOT EXISTS idx_profiles_organization_id ON kunity.profiles (organization_id);
  END IF;
END $$;

-- Accounts indexes
CREATE INDEX IF NOT EXISTS idx_accounts_member_id ON kunity.accounts (member_id);
CREATE INDEX IF NOT EXISTS idx_accounts_organization_id ON kunity.accounts (organization_id);
CREATE INDEX IF NOT EXISTS idx_member_savings_savings_product_id ON kunity.member_savings (savings_product_id);

-- Journal Entries & Lines indexes
CREATE INDEX IF NOT EXISTS idx_journal_entries_organization_id ON kunity.journal_entries (organization_id);
CREATE INDEX IF NOT EXISTS idx_journal_entries_created_at ON kunity.journal_entries (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_journal_lines_account_id ON kunity.journal_lines (account_id);
CREATE INDEX IF NOT EXISTS idx_journal_lines_journal_entry_id ON kunity.journal_lines (journal_entry_id);
CREATE INDEX IF NOT EXISTS idx_journal_lines_created_at ON kunity.journal_lines (created_at DESC);

-- Loans indexes
CREATE INDEX IF NOT EXISTS idx_loans_member_id ON kunity.loans (member_id);
CREATE INDEX IF NOT EXISTS idx_loans_organization_id ON kunity.loans (organization_id);
CREATE INDEX IF NOT EXISTS idx_loans_status ON kunity.loans (status);

-- Loan Installments indexes
CREATE INDEX IF NOT EXISTS idx_loan_installments_loan_id ON kunity.loan_installments (loan_id);
CREATE INDEX IF NOT EXISTS idx_loan_installments_due_date ON kunity.loan_installments (due_date ASC);

-- ==============================================================================
-- 2. ROW LEVEL SECURITY (RLS) POLICIES
-- Prevents Organization A from seeing Organization B's data!
-- ==============================================================================

-- Enable RLS on all tables
ALTER TABLE kunity.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE kunity.accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE kunity.savings_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE kunity.journal_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE kunity.journal_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE kunity.loans ENABLE ROW LEVEL SECURITY;
ALTER TABLE kunity.loan_installments ENABLE ROW LEVEL SECURITY;

-- Helper function to get current user's organization_id securely
-- Rewritten 2026-11-30: the original read kunity.profiles.organization_id, a
-- column that does not exist, so on a correctly built database the function
-- (and every policy using it) could not be created. The tenant binding lives on
-- kunity.members: auth.uid() = members.id, as migrations 19 and 23 assume.
CREATE OR REPLACE FUNCTION kunity.get_user_organization_id()
RETURNS UUID AS $$
  SELECT organization_id FROM kunity.members WHERE id = auth.uid() LIMIT 1;
$$ LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, kunity, pg_temp;

-- --- Policies for Profiles ---
-- Rewritten 2026-11-30: kunity.profiles has no organization_id, so this policy
-- could never be created against a correctly built database. A profile is a
-- login; the row is readable only by its owner here, and migration 23 replaces
-- it with profiles_select_own_or_admin (owner, or an admin of the org).
CREATE POLICY "Users can view members of their own organization"
ON kunity.profiles FOR SELECT
USING (id = auth.uid());

CREATE POLICY "Users can update their own profile" 
ON kunity.profiles FOR UPDATE 
USING (id = auth.uid());

-- --- Policies for Accounts ---
CREATE POLICY "Users can view accounts in their organization"
ON kunity.accounts FOR SELECT
USING (organization_id = kunity.get_user_organization_id());

CREATE POLICY "Users can create accounts for themselves"
ON kunity.accounts FOR INSERT
WITH CHECK (member_id = auth.uid() AND organization_id = kunity.get_user_organization_id());

-- --- Policies for Journal Entries / Lines ---
CREATE POLICY "Users can view journal entries in their organization"
ON kunity.journal_entries FOR SELECT
USING (organization_id = kunity.get_user_organization_id());

CREATE POLICY "Users can view journal lines of their accounts"
ON kunity.journal_lines FOR SELECT
USING (account_id IN (SELECT id FROM kunity.accounts WHERE member_id = auth.uid()));

-- --- Policies for Loans ---
CREATE POLICY "Users can view their own loans"
ON kunity.loans FOR SELECT
USING (member_id = auth.uid());

CREATE POLICY "Organization admins can view all loans in org"
ON kunity.loans FOR SELECT
USING (organization_id = kunity.get_user_organization_id()); 
-- Note: You'd want to add a role-check function here to ensure the user is 'sacco_admin'.

CREATE POLICY "Users can view their own loan installments"
ON kunity.loan_installments FOR SELECT
USING (loan_id IN (SELECT id FROM kunity.loans WHERE member_id = auth.uid()));

-- Note: In a production app, INSERT/UPDATE permissions on financial records
-- should only be done securely via backend functions or by sacco admins!
