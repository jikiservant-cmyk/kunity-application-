// Isolated PostgreSQL test for migrations 52 and 53. No live database.
// Run: node test/loan-form-schema-tests.mjs
//
// Proves three things that must hold before this is applied anywhere:
//
//   1. migration 52 makes 'rejected' a valid kunity.loan_status (the live bug)
//   2. migration 53 is additive: existing rows and existing loans are untouched
//   3. both files are re-runnable (idempotent) and their rollbacks work
//
// The fixture is the project's existing test/financial-base-schema.sql, whose
// kunity.loan_status enum is IDENTICAL to the live database's (verified
// 2026-12-10), so it reproduces the real defect rather than a simplification of
// it. Only the base fixture is used: the live-2026-11-30 pack is deliberately
// not loaded here because one of its files refuses to apply to this fixture
// (the same pre-existing gap that makes loan-rules-lifecycle-tests a known
// failure). This file does NOT touch that test — it is a separate database.

import { PGlite } from '@electric-sql/pglite';
import { readFileSync, existsSync } from 'node:fs';
import assert from 'node:assert/strict';

const db = new PGlite();
const org = '11111111-0000-0000-0000-0000000000a1';
const member = '22222222-0000-0000-0000-0000000000c1';
const loan = '33333333-0000-0000-0000-0000000000b1';

const ran = [];
const step = async (name, fn) => {
  await fn();
  ran.push(name);
  console.log(`  ✅ PASS  ${name}`);
};

try {
  await db.exec(`
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY, email text, raw_user_meta_data jsonb DEFAULT '{}'::jsonb, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS; CREATE ROLE supabase_auth_admin;
  `);

  await db.exec(readFileSync('test/financial-base-schema.sql', 'utf8'));

  // Minimal, realistic pre-existing data.
  await db.exec(`
    INSERT INTO kunity.organizations (id,name,code) VALUES ('${org}','Test SACCO','TST');
    INSERT INTO kunity.members (id,organization_id,member_number,first_name,last_name,status,phone)
      VALUES ('${member}','${org}','M1','Test','Member','active','0771000001');
  `);

  // ---------------------------------------------------------------------
  console.log('\n-- migration 52: rejected becomes a valid loan status --');
  // ---------------------------------------------------------------------

  await step("'rejected' is rejected by the enum BEFORE migration 52", async () => {
    await assert.rejects(
      db.query(`SELECT 'rejected'::kunity.loan_status AS x`),
      /invalid input value for enum/i
    );
  });

  await step('migration 52 applies cleanly', async () => {
    await db.exec(readFileSync('supabase/migrations/52_loan_status_rejected.sql', 'utf8'));
  });

  await step("'rejected' is now a valid kunity.loan_status", async () => {
    const r = await db.query(`SELECT 'rejected'::kunity.loan_status::text AS x`);
    assert.equal(r.rows[0].x, 'rejected');
  });

  await step('every previously valid status still casts', async () => {
    for (const s of ['pending', 'approved', 'disbursed', 'active', 'completed', 'defaulted', 'written_off']) {
      const r = await db.query(`SELECT $1::kunity.loan_status::text AS x`, [s]);
      assert.equal(r.rows[0].x, s);
    }
  });

  await step('rejected is appended LAST, so enum sort order of existing values is unchanged', async () => {
    const r = await db.query(`
      SELECT e.enumlabel AS label
      FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
      JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname='kunity' AND t.typname='loan_status'
      ORDER BY e.enumsortorder
    `);
    const labels = r.rows.map((x) => x.label);
    assert.equal(labels[labels.length - 1], 'rejected');
    assert.deepEqual(labels.slice(0, 7), ['pending', 'approved', 'disbursed', 'active', 'completed', 'defaulted', 'written_off']);
  });

  await step('migration 52 is idempotent (re-running changes nothing)', async () => {
    await db.exec(readFileSync('supabase/migrations/52_loan_status_rejected.sql', 'utf8'));
    const r = await db.query(`
      SELECT count(*)::int AS n FROM pg_enum e
      JOIN pg_type t ON t.oid=e.enumtypid JOIN pg_namespace n ON n.oid=t.typnamespace
      WHERE n.nspname='kunity' AND t.typname='loan_status' AND e.enumlabel='rejected'
    `);
    assert.equal(r.rows[0].n, 1);
  });

  await step('a loan can actually be written as rejected (the live 500)', async () => {
    await db.exec(`INSERT INTO kunity.loans (id,organization_id,member_id,principal,interest_rate,status,term_months)
      VALUES ('${loan}','${org}','${member}',5000,10,'pending',6)`);
    await db.query(`UPDATE kunity.loans SET status='rejected' WHERE id=$1`, [loan]);
    const r = await db.query(`SELECT status::text AS s FROM kunity.loans WHERE id=$1`, [loan]);
    assert.equal(r.rows[0].s, 'rejected');
  });

  // ---------------------------------------------------------------------
  console.log('\n-- migration 53: form fields are additive --');
  // ---------------------------------------------------------------------

  const before = await db.query(`SELECT count(*)::int AS n FROM kunity.loans`);
  const beforeCols = await db.query(`
    SELECT column_name FROM information_schema.columns
    WHERE table_schema='kunity' AND table_name='loans' ORDER BY ordinal_position
  `);

  await step('migration 53 applies cleanly', async () => {
    await db.exec(readFileSync('supabase/migrations/53_loan_application_form_fields.sql', 'utf8'));
  });

  await step('no loan row was added or removed', async () => {
    const after = await db.query(`SELECT count(*)::int AS n FROM kunity.loans`);
    assert.equal(after.rows[0].n, before.rows[0].n);
  });

  await step('every pre-existing loans column survives', async () => {
    const after = await db.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema='kunity' AND table_name='loans'
    `);
    const names = new Set(after.rows.map((r) => r.column_name));
    for (const row of beforeCols.rows) assert.ok(names.has(row.column_name), row.column_name);
  });

  await step('the new columns exist and are all nullable', async () => {
    const r = await db.query(`
      SELECT column_name, is_nullable FROM information_schema.columns
      WHERE table_schema='kunity' AND table_name='loans'
        AND column_name IN ('amount_requested','purpose','source_of_repayment','decision_notes','loan_number')
    `);
    assert.equal(r.rows.length, 5);
    for (const row of r.rows) assert.equal(row.is_nullable, 'YES', row.column_name);
  });

  await step('the pre-existing loan keeps its principal and gains a matching amount_requested', async () => {
    const r = await db.query(`SELECT principal, amount_requested FROM kunity.loans WHERE id=$1`, [loan]);
    assert.equal(Number(r.rows[0].principal), 5000);
    assert.equal(Number(r.rows[0].amount_requested), 5000, 'nullable backfill of an identical amount is safe');
  });

  await step('an approval for less than requested preserves the original request', async () => {
    await db.query(`UPDATE kunity.loans SET principal=3000 WHERE id=$1`, [loan]);
    const r = await db.query(`SELECT principal, amount_requested FROM kunity.loans WHERE id=$1`, [loan]);
    assert.equal(Number(r.rows[0].principal), 3000);
    assert.equal(Number(r.rows[0].amount_requested), 5000, 'amount_requested must not follow an approval');
  });

  await step('an absurd amount_requested is refused', async () => {
    for (const bad of ['0', '-1', 'NaN']) {
      await assert.rejects(
        db.query(`UPDATE kunity.loans SET amount_requested=$1::numeric WHERE id=$2`, [bad, loan]),
        /loans_amount_requested_valid|violates/i
      );
    }
  });

  await step('guarantors and collateral tables are created', async () => {
    const r = await db.query(`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema='kunity' AND table_name IN ('loan_guarantors','loan_collateral')
      ORDER BY table_name
    `);
    assert.deepEqual(r.rows.map((x) => x.table_name), ['loan_collateral', 'loan_guarantors']);
  });

  await step('two guarantors can be stored for one loan', async () => {
    await db.exec(`
      INSERT INTO kunity.loan_guarantors (organization_id,loan_id,full_name,phone,position)
        VALUES ('${org}','${loan}','Jane Doe','0772123456',1),
               ('${org}','${loan}','John Doe','0772123457',2);
    `);
    const r = await db.query(`SELECT count(*)::int AS n FROM kunity.loan_guarantors WHERE loan_id=$1`, [loan]);
    assert.equal(r.rows[0].n, 2);
  });

  await step('a third guarantor is refused (the form asks for two)', async () => {
    await assert.rejects(
      db.exec(`INSERT INTO kunity.loan_guarantors (organization_id,loan_id,full_name,position)
               VALUES ('${org}','${loan}','Third Person',3)`),
      /loan_guarantors_position_check|violates/i
    );
  });

  await step('a duplicate guarantor position is refused', async () => {
    await assert.rejects(
      db.exec(`INSERT INTO kunity.loan_guarantors (organization_id,loan_id,full_name,position)
               VALUES ('${org}','${loan}','Another Person',1)`),
      /loan_guarantors_one_per_position|duplicate/i
    );
  });

  await step('a blank guarantor name is refused', async () => {
    await assert.rejects(
      db.query(`UPDATE kunity.loan_guarantors SET full_name='   ' WHERE loan_id=$1 AND position=1`, [loan]),
      /loan_guarantors_name_not_blank|violates/i
    );
  });

  await step('only one collateral row per loan', async () => {
    await db.exec(`INSERT INTO kunity.loan_collateral (organization_id,loan_id,collateral_type,description,estimated_value)
      VALUES ('${org}','${loan}','Motorcycle','Bajaj Boxer, UFH 123A',1500000)`);
    await assert.rejects(
      db.exec(`INSERT INTO kunity.loan_collateral (organization_id,loan_id,collateral_type,description)
               VALUES ('${org}','${loan}','Land','Plot 7')`),
      /loan_collateral_one_per_loan|duplicate/i
    );
  });

  await step('a negative collateral value is refused', async () => {
    await assert.rejects(
      db.query(`UPDATE kunity.loan_collateral SET estimated_value=-5 WHERE loan_id=$1`, [loan]),
      /loan_collateral_value_valid|violates/i
    );
  });

  await step('deleting a loan cascades to its guarantors and collateral', async () => {
    await db.exec(`INSERT INTO kunity.loans (id,organization_id,member_id,principal,interest_rate,status,term_months)
      VALUES ('99999999-0000-0000-0000-0000000000f1','${org}','${member}',1000,10,'pending',6)`);
    await db.exec(`
      INSERT INTO kunity.loan_guarantors (organization_id,loan_id,full_name,position)
        VALUES ('${org}','99999999-0000-0000-0000-0000000000f1','Temp Person',1);
      INSERT INTO kunity.loan_collateral (organization_id,loan_id,collateral_type,description)
        VALUES ('${org}','99999999-0000-0000-0000-0000000000f1','Land','Temp plot');
    `);
    await db.exec(`DELETE FROM kunity.loans WHERE id='99999999-0000-0000-0000-0000000000f1'`);
    const g = await db.query(`SELECT count(*)::int AS n FROM kunity.loan_guarantors WHERE loan_id='99999999-0000-0000-0000-0000000000f1'`);
    const c = await db.query(`SELECT count(*)::int AS n FROM kunity.loan_collateral WHERE loan_id='99999999-0000-0000-0000-0000000000f1'`);
    assert.equal(g.rows[0].n, 0);
    assert.equal(c.rows[0].n, 0);
  });

  await step('the guarantor/collateral tables are server-only', async () => {
    const r = await db.query(`
      SELECT c.relname AS table_name, c.relrowsecurity AS rls
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='kunity' AND c.relname IN ('loan_guarantors','loan_collateral')
      ORDER BY c.relname
    `);
    assert.equal(r.rows.length, 2);
    for (const row of r.rows) assert.equal(row.rls, true, `${row.table_name} must have RLS on`);
  });

  await step('migration 53 is idempotent (re-running changes nothing)', async () => {
    await db.exec(readFileSync('supabase/migrations/53_loan_application_form_fields.sql', 'utf8'));
    const r = await db.query(`
      SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_schema='kunity' AND table_name='loans' AND column_name='purpose'
    `);
    assert.equal(r.rows[0].n, 1);
    const g = await db.query(`SELECT count(*)::int AS n FROM kunity.loan_guarantors WHERE loan_id=$1`, [loan]);
    assert.equal(g.rows[0].n, 2, 're-running must not duplicate rows');
  });

  // ---------------------------------------------------------------------
  console.log('\n-- rollback 53 --');
  // ---------------------------------------------------------------------

  await step('the 53 rollback file exists', async () => {
    assert.ok(existsSync('supabase/rollbacks/53_loan_application_form_fields.down.sql'));
  });

  await step('applying the 53 rollback removes only the new objects', async () => {
    await db.exec(readFileSync('supabase/rollbacks/53_loan_application_form_fields.down.sql', 'utf8'));
    const cols = await db.query(`
      SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_schema='kunity' AND table_name='loans'
        AND column_name IN ('amount_requested','purpose','source_of_repayment','decision_notes','loan_number')
    `);
    assert.equal(cols.rows[0].n, 0);
    const tables = await db.query(`
      SELECT count(*)::int AS n FROM information_schema.tables
      WHERE table_schema='kunity' AND table_name IN ('loan_guarantors','loan_collateral')
    `);
    assert.equal(tables.rows[0].n, 0);
  });

  await step('after rollback the pre-existing loan columns and the loan itself survive', async () => {
    const r = await db.query(`SELECT id::text AS id, principal, status::text AS s FROM kunity.loans WHERE id=$1`, [loan]);
    assert.equal(r.rows.length, 1);
    assert.equal(Number(r.rows[0].principal), 3000);
    assert.equal(r.rows[0].s, 'rejected', 'the enum value is a catalog change and is intentionally left in place');
  });

  await step('the 52 rollback file is documentation-only and runs harmlessly', async () => {
    await db.exec(readFileSync('supabase/rollbacks/52_loan_status_rejected.down.sql', 'utf8'));
    const r = await db.query(`SELECT 'rejected'::kunity.loan_status::text AS x`);
    assert.equal(r.rows[0].x, 'rejected');
  });

  console.log(`\n${ran.length} checks passed`);
  console.log('PASS: loan schema — rejected status works, form fields are additive, rollbacks are clean');
} catch (err) {
  console.error('\n❌ FAILED');
  console.error(err);
  process.exit(1);
}
