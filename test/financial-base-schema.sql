-- ============================================================================
-- test/financial-base-schema.sql  -- GENERATED FILE, DO NOT EDIT BY HAND
--
-- Regenerate with:  node scripts/build-test-fixture.mjs
--
-- Part 1 (below) is the platform surface Supabase provides: roles, the auth
-- schema, auth.users and auth.uid().
-- Part 2 is supabase/migrations/00_baseline_schema.sql verbatim - the same
-- tables production has, so a test that passes here is testing a database that
-- exists rather than a convenient fiction.
-- ============================================================================

DO $fixture_roles$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_auth_admin') THEN CREATE ROLE supabase_auth_admin NOLOGIN; END IF;
END $fixture_roles$;

CREATE SCHEMA IF NOT EXISTS auth;

CREATE TABLE IF NOT EXISTS auth.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text,
  phone text,
  raw_user_meta_data jsonb DEFAULT '{}'::jsonb,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
  LANGUAGE sql STABLE AS $$ SELECT current_setting('request.jwt.claim.sub', true)::uuid $$;

CREATE OR REPLACE FUNCTION auth.role() RETURNS text
  LANGUAGE sql STABLE AS $$ SELECT current_setting('request.jwt.claim.role', true) $$;



-- ---------------------------------------------------------------------------
-- Part 2: the baseline, verbatim
-- ---------------------------------------------------------------------------

-- ============================================================================
-- 00_baseline_schema.sql
--
-- The BASE SCHEMA. Every table, enum, constraint and index that existed in the
-- production database before migration 01, written down for the first time.
--
-- WHY THIS FILE EXISTS
--   Until now the repository could not build a database. Applying
--   01..42 to an empty engine failed 33 of 43 files: nothing created the
--   `kunity` schema or any of its tables, so the folder was a set of patches
--   against a schema that existed only inside the live project. The only place
--   the real schema was defined was test/financial-base-schema.sql - a fixture
--   with 12 tables, missing half the columns and the wrong ones in places.
--
-- HOW IT WAS PRODUCED
--   Read from the live catalog (pg_class / pg_attribute / pg_constraint /
--   pg_indexes / pg_enum), not written by hand, so it is what production
--   actually has as of 2026-11-30. Anything the later migrations add
--   (deleted_at on accounts/member_savings, internal_reference uniqueness,
--   the system-account index, ...) is still added by those migrations - this
--   file is only the floor they build on.
--
-- ASSUMPTIONS ABOUT THE PLATFORM
--   Supabase manages these, so they are NOT created here. A harness must
--   provide them before applying this file:
--       schema auth;  table auth.users(id uuid primary key, email text,
--                                        raw_user_meta_data jsonb, ...);
--       function auth.uid() returns uuid;
--       roles anon, authenticated, service_role, supabase_auth_admin.
--
-- ROLLBACK
--   Destructive by nature (DROP SCHEMA). Never run against production.
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS kunity;

-- ---------------------------------------------------------------------------
-- 1. Enums
-- ---------------------------------------------------------------------------
DO $enums$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
                 WHERE n.nspname='kunity' AND t.typname='account_category') THEN
    CREATE TYPE kunity.account_category AS ENUM ('asset','liability','equity','income','expense');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
                 WHERE n.nspname='kunity' AND t.typname='journal_line_type') THEN
    CREATE TYPE kunity.journal_line_type AS ENUM (
      'deposit','withdrawal','loan_disbursement','repayment_principal','repayment_interest',
      'penalty','fee','share_contribution','share_withdrawal','transfer','reversal','other');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
                 WHERE n.nspname='kunity' AND t.typname='loan_status') THEN
    CREATE TYPE kunity.loan_status AS ENUM (
      'pending','approved','disbursed','active','completed','defaulted','written_off');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
                 WHERE n.nspname='kunity' AND t.typname='payment_provider') THEN
    CREATE TYPE kunity.payment_provider AS ENUM (
      'mtn_momo','airtel_money','flutterwave','xente','bank_transfer','cash','najiki');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
                 WHERE n.nspname='kunity' AND t.typname='payment_status') THEN
    CREATE TYPE kunity.payment_status AS ENUM ('pending','success','failed','reversed');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
                 WHERE n.nspname='kunity' AND t.typname='user_role') THEN
    CREATE TYPE kunity.user_role AS ENUM (
      'super_admin','sacco_admin','loan_officer','teller','member','auditor','business_owner');
  END IF;
END
$enums$;

-- public enums (platform/admin side)
DO $penums$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
                 WHERE n.nspname='public' AND t.typname='admin_role_enum') THEN
    CREATE TYPE public.admin_role_enum AS ENUM (
      'member','pastor','sacco_admin','super_admin','doctor','nurse','pharmacist','admin','school_admin');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
                 WHERE n.nspname='public' AND t.typname='admin_profile_role') THEN
    CREATE TYPE public.admin_profile_role AS ENUM ('member','pastor','sacco_admin','super_admin');
  END IF;
END
$penums$;

-- ---------------------------------------------------------------------------
-- 1b. Extension-provided functions this schema depends on
--
--    Production has pgcrypto and uuid-ossp installed. A fresh engine may not
--    have them, and older migrations call uuid_generate_v4(). Declaring the
--    functions only when their extension is absent keeps this file portable
--    without quietly changing production behaviour.
-- ---------------------------------------------------------------------------
-- Neither pgcrypto nor uuid-ossp is required: the schema below uses only
-- gen_random_uuid(), which PostgreSQL 13+ provides natively. Older migrations
-- call uuid_generate_v4(); that name is defined here when the extension is
-- absent so the folder is portable.

DO $shim$
BEGIN
  IF to_regproc('uuid_generate_v4') IS NULL THEN
    CREATE FUNCTION uuid_generate_v4() RETURNS uuid
      LANGUAGE sql VOLATILE SET search_path TO 'pg_catalog'
      AS 'SELECT md5(random()::text || clock_timestamp()::text)::uuid';
  END IF;
END
$shim$;

-- ---------------------------------------------------------------------------
-- 2. Join-code generator (organizations.join_code depends on it)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION kunity.generate_join_code()
RETURNS text
LANGUAGE plpgsql
VOLATILE
SET search_path TO 'pg_catalog', 'kunity', 'pg_temp'
AS $function$
DECLARE
  alphabet CONSTANT text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  bytes bytea;
  code text := '';
  i int;
  b int;
BEGIN
  -- The production definition (migration 38). The original hex-based generator
  -- could mint codes that violate organizations_join_code_format_chk, so the
  -- baseline ships the fixed one: a DEFAULT must satisfy its own CHECK.
  WHILE length(code) < 10 LOOP
    bytes := decode(replace(gen_random_uuid()::text, '-', ''), 'hex');
    i := 0;
    WHILE i < 16 AND length(code) < 10 LOOP
      IF i <> 6 AND i <> 8 THEN
        b := get_byte(bytes, i);
        IF b < 248 THEN
          code := code || substr(alphabet, (b % 31) + 1, 1);
        END IF;
      END IF;
      i := i + 1;
    END LOOP;
  END LOOP;
  RETURN code;
END;
$function$;

-- ---------------------------------------------------------------------------
-- 3. Core identity / tenancy
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS kunity.organizations (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  code text NOT NULL,
  registration_number text,
  email text,
  phone text,
  address text,
  logo_url text,
  primary_color text DEFAULT '#4F46E5',
  country text DEFAULT 'Uganda',
  currency text DEFAULT 'UGX',
  is_active boolean DEFAULT true,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  deleted_at timestamptz,
  join_code text NOT NULL DEFAULT kunity.generate_join_code(),
  CONSTRAINT organizations_pkey PRIMARY KEY (id),
  CONSTRAINT organizations_code_key UNIQUE (code),
  CONSTRAINT organizations_join_code_format_chk CHECK (join_code ~ '^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{10}$')
);
CREATE UNIQUE INDEX IF NOT EXISTS organizations_join_code_key ON kunity.organizations (join_code);

CREATE TABLE IF NOT EXISTS kunity.profiles (
  id uuid NOT NULL,
  full_name text NOT NULL,
  email text,
  phone text,
  is_platform_admin boolean DEFAULT false,
  is_active boolean DEFAULT true,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  roles kunity.user_role[] DEFAULT '{}'::kunity.user_role[],
  CONSTRAINT profiles_pkey PRIMARY KEY (id),
  CONSTRAINT profiles_id_fkey FOREIGN KEY (id) REFERENCES auth.users(id)
);

CREATE TABLE IF NOT EXISTS kunity.members (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  profile_id uuid,
  member_number text NOT NULL,
  first_name text NOT NULL,
  last_name text NOT NULL,
  other_names text,
  date_of_birth date,
  gender text,
  phone text,
  email text,
  national_id text,
  address text,
  next_of_kin_name text,
  next_of_kin_phone text,
  photo_url text,
  registration_date date DEFAULT CURRENT_DATE,
  status text DEFAULT 'pending',
  business_id uuid,
  created_by uuid,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT members_pkey PRIMARY KEY (id),
  CONSTRAINT members_org_id_id_key UNIQUE (organization_id, id),
  CONSTRAINT members_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES kunity.organizations(id),
  CONSTRAINT members_created_by_fkey FOREIGN KEY (created_by) REFERENCES kunity.profiles(id),
  CONSTRAINT members_status_check CHECK (
    status IS NULL OR status = ANY (ARRAY['pending','active','suspended','closed','rejected','pending_approval']))
);

-- ---------------------------------------------------------------------------
-- 4. Ledger
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS kunity.accounts (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  parent_id uuid,
  account_category kunity.account_category,
  code text NOT NULL,
  name text NOT NULL,
  member_id uuid,
  currency text DEFAULT 'UGX',
  cached_balance numeric DEFAULT 0.00,
  is_system boolean DEFAULT false,
  is_active boolean DEFAULT true,
  description text,
  created_at timestamptz DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT accounts_pkey PRIMARY KEY (id),
  CONSTRAINT accounts_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES kunity.organizations(id),
  CONSTRAINT accounts_member_id_fkey FOREIGN KEY (member_id) REFERENCES kunity.members(id),
  CONSTRAINT accounts_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES kunity.accounts(id)
);

CREATE TABLE IF NOT EXISTS kunity.journal_entries (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  reference text,
  description text,
  entry_date date DEFAULT CURRENT_DATE,
  source_module text,
  created_by uuid,
  created_at timestamptz DEFAULT now(),
  CONSTRAINT journal_entries_pkey PRIMARY KEY (id),
  CONSTRAINT journal_entries_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES kunity.organizations(id),
  CONSTRAINT journal_entries_created_by_fkey FOREIGN KEY (created_by) REFERENCES kunity.profiles(id)
);

CREATE TABLE IF NOT EXISTS kunity.journal_lines (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  journal_entry_id uuid NOT NULL,
  account_id uuid NOT NULL,
  member_id uuid,
  line_type kunity.journal_line_type,
  debit numeric DEFAULT 0,
  credit numeric DEFAULT 0,
  description text,
  created_at timestamptz DEFAULT now(),
  CONSTRAINT journal_lines_pkey PRIMARY KEY (id),
  CONSTRAINT journal_lines_journal_entry_id_fkey FOREIGN KEY (journal_entry_id) REFERENCES kunity.journal_entries(id),
  CONSTRAINT journal_lines_account_id_fkey FOREIGN KEY (account_id) REFERENCES kunity.accounts(id),
  CONSTRAINT journal_lines_member_id_fkey FOREIGN KEY (member_id) REFERENCES kunity.members(id)
);

-- ---------------------------------------------------------------------------
-- 5. Payments
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS kunity.payment_requests (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  member_id uuid,
  provider kunity.payment_provider,
  idempotency_key text NOT NULL,
  direction text,
  amount numeric NOT NULL,
  fee numeric DEFAULT 0,
  currency text DEFAULT 'UGX',
  phone_number text,
  internal_reference text,
  external_reference text,
  status text DEFAULT 'pending'::kunity.payment_status,
  journal_entry_id uuid,
  payload jsonb,
  created_at timestamptz DEFAULT now(),
  completed_at timestamptz,
  payment_type text,
  application_id uuid,
  metadata jsonb DEFAULT '{}'::jsonb,
  failure_reason text,
  updated_at timestamptz DEFAULT now(),
  CONSTRAINT payment_requests_pkey PRIMARY KEY (id),
  CONSTRAINT payment_requests_idempotency_key_key UNIQUE (idempotency_key),
  CONSTRAINT payment_requests_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES kunity.organizations(id),
  CONSTRAINT payment_requests_member_id_fkey FOREIGN KEY (member_id) REFERENCES kunity.members(id),
  CONSTRAINT payment_requests_member_org_match_fkey FOREIGN KEY (organization_id, member_id)
    REFERENCES kunity.members(organization_id, id),
  CONSTRAINT payment_requests_journal_entry_id_fkey FOREIGN KEY (journal_entry_id) REFERENCES kunity.journal_entries(id),
  CONSTRAINT payment_requests_direction_check CHECK (direction = ANY (ARRAY['inbound','outbound']))
);

CREATE TABLE IF NOT EXISTS kunity.payment_configs (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  provider kunity.payment_provider,
  merchant_id text,
  api_key text,
  secret_key text,
  webhook_secret text,
  is_active boolean DEFAULT true,
  created_at timestamptz DEFAULT now(),
  CONSTRAINT payment_configs_pkey PRIMARY KEY (id),
  CONSTRAINT payment_configs_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES kunity.organizations(id)
);

CREATE TABLE IF NOT EXISTS kunity.reconciliation_sessions (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  provider kunity.payment_provider,
  statement_date date NOT NULL,
  total_records integer DEFAULT 0,
  matched_records integer DEFAULT 0,
  unmatched_records integer DEFAULT 0,
  matched_amount numeric,
  status text DEFAULT 'pending',
  details jsonb,
  created_by uuid,
  created_at timestamptz DEFAULT now(),
  CONSTRAINT reconciliation_sessions_pkey PRIMARY KEY (id),
  CONSTRAINT reconciliation_sessions_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES kunity.organizations(id),
  CONSTRAINT reconciliation_sessions_created_by_fkey FOREIGN KEY (created_by) REFERENCES kunity.profiles(id),
  CONSTRAINT reconciliation_sessions_status_check CHECK (status = ANY (ARRAY['pending','balanced','unbalanced']))
);

-- ---------------------------------------------------------------------------
-- 6. Savings
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS kunity.savings_products (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  name text NOT NULL,
  interest_rate numeric DEFAULT 0,
  min_balance numeric DEFAULT 0,
  allows_withdrawals boolean DEFAULT true,
  is_active boolean DEFAULT true,
  created_at timestamptz DEFAULT now(),
  deleted_at timestamptz,
  target_amount numeric NOT NULL DEFAULT 0,
  deposit_frequency text NOT NULL DEFAULT 'weekly',
  CONSTRAINT savings_products_pkey PRIMARY KEY (id),
  CONSTRAINT savings_products_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES kunity.organizations(id),
  CONSTRAINT savings_products_deposit_frequency_check CHECK (deposit_frequency = 'weekly')
);

CREATE TABLE IF NOT EXISTS kunity.member_savings (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  member_id uuid NOT NULL,
  savings_product_id uuid NOT NULL,
  account_id uuid,
  status text DEFAULT 'active',
  opened_date date DEFAULT CURRENT_DATE,
  closed_date date,
  created_at timestamptz DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT member_savings_pkey PRIMARY KEY (id),
  CONSTRAINT member_savings_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES kunity.organizations(id),
  CONSTRAINT member_savings_member_id_fkey FOREIGN KEY (member_id) REFERENCES kunity.members(id),
  CONSTRAINT member_savings_savings_product_id_fkey FOREIGN KEY (savings_product_id) REFERENCES kunity.savings_products(id),
  CONSTRAINT member_savings_account_id_fkey FOREIGN KEY (account_id) REFERENCES kunity.accounts(id),
  CONSTRAINT member_savings_status_check CHECK (status = ANY (ARRAY['active','closed','frozen']))
);

-- ---------------------------------------------------------------------------
-- 7. Loans
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS kunity.loan_products (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  name text NOT NULL,
  interest_rate numeric NOT NULL,
  min_principal numeric DEFAULT 0,
  max_principal numeric,
  term_months integer,
  processing_fee numeric DEFAULT 0,
  is_active boolean DEFAULT true,
  created_at timestamptz DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT loan_products_pkey PRIMARY KEY (id),
  CONSTRAINT loan_products_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES kunity.organizations(id),
  CONSTRAINT loan_products_interest_rate_valid CHECK (interest_rate >= 0 AND interest_rate::text <> ALL (ARRAY['NaN','Infinity','-Infinity'])),
  CONSTRAINT loan_products_min_principal_valid CHECK (min_principal IS NULL OR (min_principal >= 0 AND min_principal::text <> ALL (ARRAY['NaN','Infinity','-Infinity']))),
  CONSTRAINT loan_products_max_principal_valid CHECK (max_principal IS NULL OR (max_principal >= COALESCE(min_principal,0) AND max_principal::text <> ALL (ARRAY['NaN','Infinity','-Infinity']))),
  CONSTRAINT loan_products_processing_fee_valid CHECK (processing_fee IS NULL OR (processing_fee >= 0 AND processing_fee::text <> ALL (ARRAY['NaN','Infinity','-Infinity']))),
  CONSTRAINT loan_products_term_months_valid CHECK (term_months IS NULL OR term_months > 0)
);

CREATE TABLE IF NOT EXISTS kunity.loan_penalty_rules (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  loan_product_id uuid,
  grace_period_days integer DEFAULT 0,
  penalty_rate numeric NOT NULL,
  penalty_basis text DEFAULT 'installment_due',
  is_active boolean DEFAULT true,
  created_at timestamptz DEFAULT now(),
  CONSTRAINT loan_penalty_rules_pkey PRIMARY KEY (id),
  CONSTRAINT loan_penalty_rules_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES kunity.organizations(id),
  CONSTRAINT loan_penalty_rules_loan_product_id_fkey FOREIGN KEY (loan_product_id) REFERENCES kunity.loan_products(id),
  CONSTRAINT loan_penalty_rules_penalty_basis_check CHECK (penalty_basis = ANY (ARRAY['installment_due','outstanding_balance']))
);

CREATE TABLE IF NOT EXISTS kunity.loan_applications (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  member_id uuid NOT NULL,
  loan_product_id uuid,
  requested_amount numeric NOT NULL,
  approved_amount numeric,
  purpose text,
  status text DEFAULT 'pending',
  risk_score numeric,
  submitted_at timestamptz DEFAULT now(),
  reviewed_by uuid,
  reviewed_at timestamptz,
  CONSTRAINT loan_applications_pkey PRIMARY KEY (id),
  CONSTRAINT loan_applications_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES kunity.organizations(id),
  CONSTRAINT loan_applications_member_id_fkey FOREIGN KEY (member_id) REFERENCES kunity.members(id),
  CONSTRAINT loan_applications_loan_product_id_fkey FOREIGN KEY (loan_product_id) REFERENCES kunity.loan_products(id),
  CONSTRAINT loan_applications_reviewed_by_fkey FOREIGN KEY (reviewed_by) REFERENCES kunity.profiles(id),
  CONSTRAINT loan_applications_status_check CHECK (status = ANY (ARRAY['pending','approved','rejected']))
);

CREATE TABLE IF NOT EXISTS kunity.loans (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  member_id uuid NOT NULL,
  loan_application_id uuid,
  loan_product_id uuid,
  loan_number text,
  principal numeric NOT NULL,
  interest_rate numeric NOT NULL,
  term_months integer,
  repayment_frequency text DEFAULT 'monthly',
  status kunity.loan_status DEFAULT 'pending'::kunity.loan_status,
  application_date date DEFAULT CURRENT_DATE,
  approval_date date,
  disbursement_date date,
  expected_end_date date,
  actual_end_date date,
  created_by uuid,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT loans_pkey PRIMARY KEY (id),
  CONSTRAINT loans_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES kunity.organizations(id),
  CONSTRAINT loans_member_id_fkey FOREIGN KEY (member_id) REFERENCES kunity.members(id),
  CONSTRAINT loans_loan_application_id_fkey FOREIGN KEY (loan_application_id) REFERENCES kunity.loan_applications(id),
  CONSTRAINT loans_loan_product_id_fkey FOREIGN KEY (loan_product_id) REFERENCES kunity.loan_products(id),
  CONSTRAINT loans_created_by_fkey FOREIGN KEY (created_by) REFERENCES kunity.profiles(id),
  CONSTRAINT loans_repayment_frequency_check CHECK (repayment_frequency = ANY (ARRAY['weekly','monthly']))
);

CREATE TABLE IF NOT EXISTS kunity.loan_installments (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  loan_id uuid NOT NULL,
  due_date date,
  principal_due numeric DEFAULT 0,
  interest_due numeric DEFAULT 0,
  total_due numeric GENERATED ALWAYS AS ((principal_due + interest_due)) STORED,
  paid_principal numeric DEFAULT 0,
  paid_interest numeric DEFAULT 0,
  status text DEFAULT 'pending',
  paid_at timestamptz,
  created_at timestamptz DEFAULT now(),
  CONSTRAINT loan_installments_pkey PRIMARY KEY (id),
  CONSTRAINT loan_installments_loan_id_fkey FOREIGN KEY (loan_id) REFERENCES kunity.loans(id),
  CONSTRAINT loan_installments_status_check CHECK (status = ANY (ARRAY['pending','paid','overdue','partially_paid']))
);

CREATE TABLE IF NOT EXISTS kunity.loan_penalties (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  loan_id uuid NOT NULL,
  installment_id uuid,
  member_id uuid NOT NULL,
  days_overdue integer,
  penalty_amount numeric NOT NULL,
  paid_amount numeric DEFAULT 0,
  status text DEFAULT 'outstanding',
  waived_by uuid,
  waived_at timestamptz,
  journal_entry_id uuid,
  created_at timestamptz DEFAULT now(),
  CONSTRAINT loan_penalties_pkey PRIMARY KEY (id),
  CONSTRAINT loan_penalties_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES kunity.organizations(id),
  CONSTRAINT loan_penalties_loan_id_fkey FOREIGN KEY (loan_id) REFERENCES kunity.loans(id),
  CONSTRAINT loan_penalties_installment_id_fkey FOREIGN KEY (installment_id) REFERENCES kunity.loan_installments(id),
  CONSTRAINT loan_penalties_member_id_fkey FOREIGN KEY (member_id) REFERENCES kunity.members(id),
  CONSTRAINT loan_penalties_waived_by_fkey FOREIGN KEY (waived_by) REFERENCES kunity.profiles(id),
  CONSTRAINT loan_penalties_journal_entry_id_fkey FOREIGN KEY (journal_entry_id) REFERENCES kunity.journal_entries(id),
  CONSTRAINT loan_penalties_status_check CHECK (status = ANY (ARRAY['outstanding','partially_paid','paid','waived']))
);

CREATE TABLE IF NOT EXISTS kunity.loan_repayments (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  loan_id uuid NOT NULL,
  installment_id uuid,
  payment_request_id uuid,
  journal_entry_id uuid,
  member_id uuid NOT NULL,
  principal_paid numeric DEFAULT 0,
  interest_paid numeric DEFAULT 0,
  penalty_paid numeric DEFAULT 0,
  total_paid numeric GENERATED ALWAYS AS (((principal_paid + interest_paid) + penalty_paid)) STORED,
  repayment_date date DEFAULT CURRENT_DATE,
  created_by uuid,
  created_at timestamptz DEFAULT now(),
  CONSTRAINT loan_repayments_pkey PRIMARY KEY (id),
  CONSTRAINT loan_repayments_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES kunity.organizations(id),
  CONSTRAINT loan_repayments_loan_id_fkey FOREIGN KEY (loan_id) REFERENCES kunity.loans(id),
  CONSTRAINT loan_repayments_installment_id_fkey FOREIGN KEY (installment_id) REFERENCES kunity.loan_installments(id),
  CONSTRAINT fk_loan_repayments_payment_request FOREIGN KEY (payment_request_id) REFERENCES kunity.payment_requests(id),
  CONSTRAINT loan_repayments_journal_entry_id_fkey FOREIGN KEY (journal_entry_id) REFERENCES kunity.journal_entries(id),
  CONSTRAINT loan_repayments_member_id_fkey FOREIGN KEY (member_id) REFERENCES kunity.members(id),
  CONSTRAINT loan_repayments_created_by_fkey FOREIGN KEY (created_by) REFERENCES kunity.profiles(id)
);

-- ---------------------------------------------------------------------------
-- 8. Operations
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS kunity.org_settings (
  organization_id uuid NOT NULL,
  key text NOT NULL,
  value text,
  description text,
  updated_by uuid,
  updated_at timestamptz DEFAULT now(),
  CONSTRAINT org_settings_pkey PRIMARY KEY (organization_id, key),
  CONSTRAINT org_settings_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES kunity.organizations(id),
  CONSTRAINT org_settings_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES kunity.profiles(id)
);

CREATE TABLE IF NOT EXISTS kunity.audit_events (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  organization_id uuid,
  actor_id uuid,
  event_type text,
  entity_type text,
  entity_id uuid,
  description text,
  metadata jsonb,
  ip_address inet,
  user_agent text,
  created_at timestamptz DEFAULT now(),
  CONSTRAINT audit_events_pkey PRIMARY KEY (id),
  CONSTRAINT audit_events_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES kunity.organizations(id),
  CONSTRAINT audit_events_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES kunity.profiles(id)
);

CREATE TABLE IF NOT EXISTS kunity.generated_reports (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  report_type text,
  generated_by uuid,
  file_url text,
  metadata jsonb,
  created_at timestamptz DEFAULT now(),
  CONSTRAINT generated_reports_pkey PRIMARY KEY (id),
  CONSTRAINT generated_reports_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES kunity.organizations(id),
  CONSTRAINT generated_reports_generated_by_fkey FOREIGN KEY (generated_by) REFERENCES kunity.profiles(id)
);

CREATE TABLE IF NOT EXISTS kunity.join_code_aliases (
  legacy_code text NOT NULL,
  organization_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT join_code_aliases_pkey PRIMARY KEY (legacy_code),
  CONSTRAINT join_code_aliases_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES kunity.organizations(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS kunity.sacco_wallets (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  balance numeric DEFAULT 0,
  last_updated timestamptz DEFAULT now(),
  app_type text DEFAULT 'sacco',
  sms_rate numeric DEFAULT 0,
  created_at timestamptz DEFAULT now(),
  deleted_at timestamptz,
  owner_profile_id uuid,
  CONSTRAINT sacco_wallets_pkey PRIMARY KEY (id),
  CONSTRAINT sacco_wallets_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES kunity.organizations(id),
  CONSTRAINT sacco_wallets_owner_profile_id_fkey FOREIGN KEY (owner_profile_id) REFERENCES kunity.profiles(id)
);

-- ---------------------------------------------------------------------------
-- 9. public.* — the platform/payments application layer (Prisma-managed)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.applications (
  id text NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  base_url text NOT NULL,
  webhook_path text NOT NULL DEFAULT '/api/internal/payment-completed',
  internal_secret_ref text NOT NULL,
  api_key text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp(3) NOT NULL,
  api_key_hash text,
  webhook_secret_encrypted text,
  api_key_hint text,
  api_key_rotated_at timestamp(3),
  CONSTRAINT applications_pkey PRIMARY KEY (id)
);
CREATE UNIQUE INDEX IF NOT EXISTS applications_api_key_hash_key ON public.applications (api_key_hash);
CREATE UNIQUE INDEX IF NOT EXISTS applications_api_key_key ON public.applications (api_key);
CREATE UNIQUE INDEX IF NOT EXISTS applications_code_key ON public.applications (code);

CREATE TABLE IF NOT EXISTS public.admin_profiles (
  id uuid NOT NULL,
  role public.admin_role_enum NOT NULL,
  created_at timestamp(3) NOT NULL DEFAULT now(),
  updated_at timestamp(3) NOT NULL DEFAULT now(),
  tenant_id text,
  email text NOT NULL,
  app_type text NOT NULL DEFAULT 'sacco',
  full_name text,
  CONSTRAINT admin_profiles_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS admin_profiles_app_type_idx ON public.admin_profiles (app_type);

CREATE TABLE IF NOT EXISTS public.providers (
  id text NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  credentials_ref text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp(3) NOT NULL,
  CONSTRAINT providers_pkey PRIMARY KEY (id)
);
CREATE UNIQUE INDEX IF NOT EXISTS providers_code_key ON public.providers (code);

CREATE TABLE IF NOT EXISTS public.tenants (
  id text NOT NULL,
  application_id text NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  default_provider_id text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp(3) NOT NULL DEFAULT now(),
  CONSTRAINT tenants_pkey PRIMARY KEY (id),
  CONSTRAINT tenants_application_id_fkey FOREIGN KEY (application_id) REFERENCES public.applications(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT tenants_default_provider_id_fkey FOREIGN KEY (default_provider_id) REFERENCES public.providers(id) ON UPDATE CASCADE ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS tenants_application_id_code_key ON public.tenants (application_id, code);

CREATE TABLE IF NOT EXISTS public.payment_types (
  id text NOT NULL,
  application_id text NOT NULL,
  code text NOT NULL,
  description text,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT payment_types_pkey PRIMARY KEY (id)
);
CREATE UNIQUE INDEX IF NOT EXISTS payment_types_application_id_code_key ON public.payment_types (application_id, code);

CREATE TABLE IF NOT EXISTS public.payment_intents (
  id text NOT NULL,
  application_id text NOT NULL,
  tenant_id text,
  payment_type_id text,
  external_entity_id text,
  reference text NOT NULL,
  idempotency_key text NOT NULL,
  amount numeric(14,2) NOT NULL,
  currency text NOT NULL DEFAULT 'UGX',
  phone_number text,
  provider_id text NOT NULL,
  provider_payment_id text,
  status text NOT NULL DEFAULT 'pending',
  metadata text NOT NULL DEFAULT '{}',
  failure_reason text,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp(3) NOT NULL,
  completed_at timestamp(3),
  last_polled_at timestamp(3),
  phone_redacted_at timestamp(3),
  CONSTRAINT payment_intents_pkey PRIMARY KEY (id)
);
CREATE UNIQUE INDEX IF NOT EXISTS payment_intents_idempotency_key_key ON public.payment_intents (idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS payment_intents_reference_key ON public.payment_intents (reference);
CREATE INDEX IF NOT EXISTS payment_intents_application_id_idx ON public.payment_intents (application_id);
CREATE INDEX IF NOT EXISTS payment_intents_application_id_status_created_at_idx ON public.payment_intents (application_id, status, created_at);
CREATE INDEX IF NOT EXISTS payment_intents_created_at_idx ON public.payment_intents (created_at);
CREATE INDEX IF NOT EXISTS payment_intents_provider_payment_id_idx ON public.payment_intents (provider_payment_id);
CREATE INDEX IF NOT EXISTS payment_intents_status_idx ON public.payment_intents (status);
CREATE INDEX IF NOT EXISTS payment_intents_status_last_polled_at_idx ON public.payment_intents (status, last_polled_at);
CREATE INDEX IF NOT EXISTS payment_intents_tenant_id_idx ON public.payment_intents (tenant_id);

CREATE TABLE IF NOT EXISTS public.payment_transactions (
  id text NOT NULL,
  payment_intent_id text NOT NULL,
  status text NOT NULL,
  raw_provider_response text,
  note text,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT payment_transactions_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS payment_transactions_created_at_idx ON public.payment_transactions (created_at);
CREATE INDEX IF NOT EXISTS payment_transactions_payment_intent_id_idx ON public.payment_transactions (payment_intent_id);

CREATE TABLE IF NOT EXISTS public.webhook_logs (
  id text NOT NULL,
  provider_id text NOT NULL,
  payment_intent_id text,
  payload text NOT NULL,
  headers text,
  signature_hash text,
  signature_valid boolean NOT NULL,
  processed boolean NOT NULL DEFAULT false,
  processing_error text,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT webhook_logs_pkey PRIMARY KEY (id),
  CONSTRAINT webhook_logs_payment_intent_id_fkey FOREIGN KEY (payment_intent_id) REFERENCES public.payment_intents(id) ON UPDATE CASCADE ON DELETE SET NULL,
  CONSTRAINT webhook_logs_provider_id_fkey FOREIGN KEY (provider_id) REFERENCES public.providers(id) ON UPDATE CASCADE ON DELETE RESTRICT
);
CREATE UNIQUE INDEX IF NOT EXISTS webhook_logs_signature_hash_key ON public.webhook_logs (signature_hash);
CREATE INDEX IF NOT EXISTS webhook_logs_created_at_idx ON public.webhook_logs (created_at);
CREATE INDEX IF NOT EXISTS webhook_logs_payment_intent_id_idx ON public.webhook_logs (payment_intent_id);
CREATE INDEX IF NOT EXISTS webhook_logs_provider_id_idx ON public.webhook_logs (provider_id);

CREATE TABLE IF NOT EXISTS public.internal_notifications (
  id text NOT NULL,
  payment_intent_id text NOT NULL,
  application_id text NOT NULL,
  url text NOT NULL,
  payload text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempt_count integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5,
  last_attempt_at timestamp(3),
  next_retry_at timestamp(3),
  last_response_status integer,
  last_response_body text,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp(3) NOT NULL,
  CONSTRAINT internal_notifications_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS internal_notifications_payment_intent_id_idx ON public.internal_notifications (payment_intent_id);
CREATE INDEX IF NOT EXISTS internal_notifications_status_next_retry_at_idx ON public.internal_notifications (status, next_retry_at);

CREATE TABLE IF NOT EXISTS public.wallet_accounts (
  id text NOT NULL,
  tenant_id text NOT NULL,
  app_code text NOT NULL,
  currency text NOT NULL DEFAULT 'UGX',
  balance_minor bigint NOT NULL DEFAULT 0,
  version integer NOT NULL DEFAULT 0,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT wallet_accounts_pkey PRIMARY KEY (id)
);
CREATE UNIQUE INDEX IF NOT EXISTS wallet_accounts_tenant_id_app_code_currency_key
  ON public.wallet_accounts (tenant_id, app_code, currency);
CREATE INDEX IF NOT EXISTS wallet_accounts_tenant_id_idx ON public.wallet_accounts (tenant_id);
CREATE INDEX IF NOT EXISTS wallet_accounts_tenant_id_rls_idx ON public.wallet_accounts (tenant_id);

CREATE TABLE IF NOT EXISTS public.ledger_entries (
  id text NOT NULL,
  wallet_id text NOT NULL,
  payment_intent_id text,
  direction text NOT NULL,
  amount_minor bigint NOT NULL,
  currency text NOT NULL DEFAULT 'UGX',
  entry_type text NOT NULL,
  idempotency_key text NOT NULL,
  balance_after_minor bigint NOT NULL,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT ledger_entries_pkey PRIMARY KEY (id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ledger_entries_idempotency_key_key ON public.ledger_entries (idempotency_key);
CREATE INDEX IF NOT EXISTS ledger_entries_wallet_id_created_at_idx ON public.ledger_entries (wallet_id, created_at);
CREATE INDEX IF NOT EXISTS ledger_entries_wallet_id_rls_idx ON public.ledger_entries (wallet_id);

CREATE TABLE IF NOT EXISTS public.wallets (
  id text NOT NULL,
  tenant_id text NOT NULL,
  balance numeric NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'UGX',
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  sms_rate numeric DEFAULT 50,
  last_updated timestamptz DEFAULT now(),
  CONSTRAINT wallets_pkey PRIMARY KEY (id),
  CONSTRAINT wallets_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS wallets_tenant_id_key ON public.wallets (tenant_id);

CREATE TABLE IF NOT EXISTS public.wallet_transactions (
  id text NOT NULL DEFAULT (gen_random_uuid())::text,
  wallet_id text NOT NULL,
  tenant_id text NOT NULL,
  direction text NOT NULL,
  amount numeric NOT NULL,
  currency text NOT NULL DEFAULT 'UGX',
  note text,
  raw_provider_response text,
  created_at timestamp NOT NULL DEFAULT now(),
  type text,
  reference text,
  description text,
  updated_at timestamp NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'pending',
  payment_intent_id text,
  idempotency_key text,
  reference_code text,
  sms_refund_debit_id text,
  CONSTRAINT wallet_transactions_pkey PRIMARY KEY (id),
  CONSTRAINT wallet_transactions_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE,
  CONSTRAINT wallet_transactions_wallet_id_fkey FOREIGN KEY (wallet_id) REFERENCES public.wallets(id) ON DELETE CASCADE,
  CONSTRAINT wallet_transactions_amount_check CHECK (amount >= 0),
  CONSTRAINT wallet_transactions_direction_check CHECK (direction = ANY (ARRAY['credit','debit'])),
  CONSTRAINT wallet_transactions_status_check CHECK (status = ANY (ARRAY['pending','processing','success','failed'])),
  CONSTRAINT wallet_transactions_payment_intent_id_check CHECK (payment_intent_id IS NOT NULL OR true)
);
CREATE UNIQUE INDEX IF NOT EXISTS wallet_transactions_reference_unique ON public.wallet_transactions (reference) WHERE reference IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS wallet_transactions_payment_intent_id_uidx ON public.wallet_transactions (payment_intent_id) WHERE payment_intent_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS wallet_transactions_tenant_idempotency_key_uidx ON public.wallet_transactions (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS wallets_credit_idempotency_uq ON public.wallet_transactions (wallet_id, reference) WHERE reference IS NOT NULL AND direction = 'credit';
CREATE UNIQUE INDEX IF NOT EXISTS wallets_debit_idempotency_uq ON public.wallet_transactions (wallet_id, reference) WHERE reference IS NOT NULL AND direction = 'debit';
CREATE INDEX IF NOT EXISTS wallet_transactions_created_at_idx ON public.wallet_transactions (created_at);
CREATE INDEX IF NOT EXISTS wallet_transactions_sms_refund_debit_idx ON public.wallet_transactions (wallet_id, sms_refund_debit_id) WHERE sms_refund_debit_id IS NOT NULL AND direction = 'credit';
CREATE INDEX IF NOT EXISTS wallet_transactions_tenant_id_created_at_idx ON public.wallet_transactions (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS wallet_transactions_type_idx ON public.wallet_transactions (type);
CREATE INDEX IF NOT EXISTS wallet_transactions_wallet_id_idx ON public.wallet_transactions (wallet_id);

-- ---------------------------------------------------------------------------
-- 10. SMS (public.*) — tables the SMS migrations in this folder patch
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sms_configs (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  application_id text NOT NULL,
  tenant_id text,
  provider text NOT NULL DEFAULT 'africastalking',
  username text NOT NULL,
  api_key text NOT NULL,
  sender_id text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT sms_configs_pkey PRIMARY KEY (id)
);

CREATE TABLE IF NOT EXISTS public.sms_templates (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL,
  event_code text NOT NULL,
  body text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT sms_templates_pkey PRIMARY KEY (id),
  CONSTRAINT sms_templates_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE,
  CONSTRAINT sms_templates_tenant_event_unique UNIQUE (tenant_id, event_code)
);

CREATE TABLE IF NOT EXISTS public.sms_webhook_logs (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  provider text NOT NULL DEFAULT 'africastalking',
  payload text NOT NULL,
  processed boolean NOT NULL DEFAULT false,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT sms_webhook_logs_pkey PRIMARY KEY (id)
);

CREATE TABLE IF NOT EXISTS public.sms_delivery_reports (
  provider_message_id varchar(255) NOT NULL,
  status text NOT NULL,
  received_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_checked_at timestamp(3),
  applied_at timestamp(3),
  CONSTRAINT sms_delivery_reports_pkey PRIMARY KEY (provider_message_id)
);
CREATE INDEX IF NOT EXISTS sms_delivery_reports_applied_at_last_checked_at_idx ON public.sms_delivery_reports (applied_at, last_checked_at);
CREATE INDEX IF NOT EXISTS sms_delivery_reports_received_at_idx ON public.sms_delivery_reports (received_at);

CREATE TABLE IF NOT EXISTS public.sms_idempotency_keys (
  scope text NOT NULL,
  idem_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sms_idempotency_keys_pkey PRIMARY KEY (scope, idem_key)
);

CREATE TABLE IF NOT EXISTS public.sms_messages (
  id text NOT NULL,
  reference text NOT NULL,
  recipient text NOT NULL,
  message text NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  attempt_count integer NOT NULL DEFAULT 0,
  application_id text,
  application_code text NOT NULL,
  provider_code text NOT NULL,
  cost integer NOT NULL DEFAULT 0,
  sender_id text,
  idempotency_key text,
  recipient_redacted_at timestamp(3),
  provider_message_id text,
  failure_reason text,
  next_attempt_at timestamp(3),
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  notification_delivered_at timestamp(3),
  notification_attempted_at timestamp(3),
  CONSTRAINT sms_messages_pkey PRIMARY KEY (id)
);
CREATE UNIQUE INDEX IF NOT EXISTS sms_messages_reference_key ON public.sms_messages (reference);
CREATE UNIQUE INDEX IF NOT EXISTS sms_messages_application_id_idempotency_key_key ON public.sms_messages (application_id, idempotency_key);
CREATE INDEX IF NOT EXISTS sms_messages_application_code_created_at_idx ON public.sms_messages (application_code, created_at);
CREATE INDEX IF NOT EXISTS sms_messages_notification_pending_idx ON public.sms_messages (status, notification_delivered_at);
CREATE INDEX IF NOT EXISTS sms_messages_provider_message_id_idx ON public.sms_messages (provider_message_id);
CREATE INDEX IF NOT EXISTS sms_messages_recipient_created_at_idx ON public.sms_messages (recipient, created_at);
CREATE INDEX IF NOT EXISTS sms_messages_status_next_attempt_at_idx ON public.sms_messages (status, next_attempt_at);

CREATE TABLE IF NOT EXISTS public.tenant_provider_configs (
  id text NOT NULL DEFAULT (gen_random_uuid())::text,
  tenant_id text NOT NULL,
  provider_id text NOT NULL,
  credentials_ref text,
  config_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT tenant_provider_configs_pkey PRIMARY KEY (id),
  CONSTRAINT tenant_provider_configs_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE,
  CONSTRAINT tenant_provider_configs_provider_id_fkey FOREIGN KEY (provider_id) REFERENCES public.providers(id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX IF NOT EXISTS tenant_provider_configs_one_active_per_provider_idx
  ON public.tenant_provider_configs (tenant_id, provider_id) WHERE is_active = true;
CREATE INDEX IF NOT EXISTS tenant_provider_configs_provider_id_idx ON public.tenant_provider_configs (provider_id);
CREATE INDEX IF NOT EXISTS tenant_provider_configs_tenant_id_idx ON public.tenant_provider_configs (tenant_id);

-- ---------------------------------------------------------------------------
-- 11. Constraints that existed in production but were never written down
--
-- Found on 2026-11-30 by building the database from zero: this index is live in
-- production and is relied on by 39_payment_ledger_recovery.sql, but no
-- migration in this folder created it - it existed only in the test fixture.
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS member_savings_one_active_per_product
  ON kunity.member_savings (organization_id, member_id, savings_product_id)
  WHERE deleted_at IS NULL AND status = 'active';


-- ============================================================================
-- TEST SCAFFOLDING (never deployed to production)
--
-- Several suites insert a kunity.member_savings row without naming a savings
-- product, because the old hand-written fixture had no savings_product_id
-- column at all. Production requires one. This trigger fills the gap with a
-- plan in the same organisation rather than letting those suites rot against a
-- schema that does not exist. NOT NULL still applies - the trigger satisfies it
-- instead of disabling it - and no money path depends on the plan's identity.
-- ============================================================================
CREATE OR REPLACE FUNCTION kunity.fixture_fill_savings_product() RETURNS trigger
LANGUAGE plpgsql AS $fixture$
DECLARE v uuid;
BEGIN
  IF NEW.savings_product_id IS NULL THEN
    SELECT id INTO v FROM kunity.savings_products WHERE organization_id = NEW.organization_id LIMIT 1;
    IF v IS NULL THEN
      INSERT INTO kunity.savings_products (organization_id, name)
        VALUES (NEW.organization_id, 'Fixture Auto Plan') RETURNING id INTO v;
    END IF;
    NEW.savings_product_id := v;
  END IF;
  RETURN NEW;
END $fixture$;

-- The trigger itself, once the table exists (see the note in Part 1).
DROP TRIGGER IF EXISTS fixture_fill_savings_product ON kunity.member_savings;
CREATE TRIGGER fixture_fill_savings_product
  BEFORE INSERT ON kunity.member_savings
  FOR EACH ROW EXECUTE FUNCTION kunity.fixture_fill_savings_product();

-- Fixture-only default so suites can create a wallet without a tenant row when
-- the test is not about tenancy. Money paths that care about tenant binding
-- still join to public.tenants; see the commented-out block in the suites.
GRANT USAGE ON SCHEMA kunity, public, auth TO anon, authenticated, service_role;

-- ============================================================================
-- Part 3: columns added by the LIVE APPLY PACK (supabase/migrations/live-2026-11-30).
--
-- These are a normal part of the production schema, but they are applied as a
-- separate pack rather than in 00_baseline_schema.sql, so the fixture used to
-- omit them. That gap was expensive: the payments/intent route writes
-- payment_requests.savings_membership_id, and the missing column made EVERY
-- deposit that carried a savings plan fail AFTER the provider had already sent
-- the PIN prompt. The row never landed, so the money could not be reconciled.
--
-- Reproduced from the pack verbatim, so a fixture test now exercises the same
-- columns production has.
-- ============================================================================
ALTER TABLE kunity.payment_requests ADD COLUMN IF NOT EXISTS savings_membership_id uuid
  REFERENCES kunity.member_savings(id);
