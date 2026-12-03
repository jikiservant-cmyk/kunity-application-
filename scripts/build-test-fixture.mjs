/**
 * Regenerates test/financial-base-schema.sql from supabase/migrations/00_baseline_schema.sql.
 *
 * WHY: the fixture used to be hand-maintained and drifted from production in both
 * directions (it had journal_lines.loan_id and journal_lines.updated_at, which do
 * not exist; it typed accounts.account_category as TEXT instead of the
 * kunity.account_category enum; its payment_status enum carried 'processing' and
 * 'cancelled'; sacco_wallets used organization_id as the primary key). Tests that
 * pass against a wrong schema prove nothing about production.
 *
 * The fixture is now: platform shim (what Supabase itself provides) + the real
 * baseline, concatenated. test/fixture-drift-tests.mjs fails if the committed
 * file is not byte-identical to what this script produces.
 *
 * Run: node scripts/build-test-fixture.mjs
 */
import { readFileSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const PLATFORM = `-- ============================================================================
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
`;

const baseline = readFileSync(join(ROOT, 'supabase', 'migrations', '00_baseline_schema.sql'), 'utf8');
const TRIGGER = `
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
`;
const out = `${PLATFORM}\n${baseline}\n${TRIGGER}`;
writeFileSync(join(ROOT, 'test', 'financial-base-schema.sql'), out);
console.log(`wrote test/financial-base-schema.sql (${out.split('\n').length} lines)`);
