// Isolated PostgreSQL test: no live database or provider calls.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import assert from 'node:assert/strict';

const db = new PGlite();
const org = '11111111-0000-0000-0000-0000000000a1';
const member = '22222222-0000-0000-0000-0000000000c1';
const account = '44444444-0000-0000-0000-0000000000d1';
const product = '55555555-0000-0000-0000-0000000000e1';
const broken = '55555555-0000-0000-0000-0000000000e2';
try {
  await db.exec(`CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY, email text, raw_user_meta_data jsonb DEFAULT '{}'::jsonb, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS; CREATE ROLE supabase_auth_admin;`);
  await db.exec(readFileSync('test/financial-base-schema.sql', 'utf8'));
  const dir = 'supabase/migrations/live-2026-11-30';
  const files = readdirSync(dir).filter(f => /^\d+.*\.sql$/.test(f)).sort();
  // These are production-state patches, not generic loan migrations: 25
  // requires a reviewed production function/hash and 28/29 revoke objects in
  // the legacy sacco schema. Their dedicated migration/security suites cover
  // them; applying them to this kunity-only loan fixture would be invalid.
  const productionOnly = new Set([
    '25_plan_specific_deposit_settlement.sql',
    '28_revoke_inherited_schema_escalation.sql',
    '29_revoke_sacco_balance_helper.sql',
  ]);
  for (const file of files) {
    if (productionOnly.has(file)) continue;
    await db.exec(readFileSync(`${dir}/${file}`, 'utf8'));
  }
  // Reapplying the guard must not create duplicate triggers.
  await db.exec(readFileSync(`${dir}/20_require_loan_product_term.sql`, 'utf8'));
  const guardCount = (await db.query("SELECT count(*)::int n FROM pg_trigger WHERE tgname='require_product_loan_term' AND NOT tgisinternal")).rows[0].n;
  assert.equal(guardCount, 1);
  await db.exec(`
    INSERT INTO kunity.organizations (id,name,code) VALUES ('${org}','Test SACCO','TST');
    INSERT INTO kunity.members (id,organization_id,member_number,first_name,last_name,status,phone) VALUES ('${member}','${org}','M1','Test','Member','active','0771000001');
    INSERT INTO kunity.accounts (id,organization_id,member_id,name,code,account_category,currency,cached_balance,is_active,is_system) VALUES ('${account}','${org}','${member}','Savings','SAV-1','liability','UGX',1000,true,false);
    INSERT INTO kunity.loan_products (id,organization_id,name,interest_rate,min_principal,max_principal,term_months,is_active) VALUES
      ('${product}','${org}','Valid',10,100,1000,6,true), ('${broken}','${org}','Missing term',10,100,1000,NULL,true);
  `);
  await assert.rejects(db.query(`SELECT kunity.member_apply_loan_for_product($1,$2,$3,500,'missing-term')`, [member, org, broken]), /no valid repayment term/i);
  assert.equal((await db.query('SELECT count(*)::int n FROM kunity.loans')).rows[0].n, 0);
  await assert.rejects(db.query(`SELECT kunity.member_apply_loan_for_product($1,$2,$3,99,'below-min')`, [member, org, product]), /product minimum|at least/i);
  const applied = (await db.query(`SELECT kunity.member_apply_loan_for_product($1,$2,$3,500,'apply-key-0001') AS r`, [member, org, product])).rows[0].r;
  const loan = applied.loan_id;
  assert.equal(applied.term_months, 6);
  let balance = (await db.query('SELECT cached_balance FROM kunity.accounts WHERE id=$1', [account])).rows[0].cached_balance;
  await assert.rejects(db.query(`SELECT kunity.disburse_loan_atomic($1,$2,$3,500,'early-key-0001',NULL,NULL,NULL)`, [loan, org, member]), /approved first/i);
  await db.query('SELECT kunity.admin_approve_loan($1,$2,NULL,NULL,NULL)', [loan, org]);
  assert.equal((await db.query('SELECT status::text s FROM kunity.loans WHERE id=$1', [loan])).rows[0].s, 'approved');
  assert.equal((await db.query('SELECT cached_balance FROM kunity.accounts WHERE id=$1', [account])).rows[0].cached_balance, balance, 'approval must not move money');
  await db.query(`SELECT kunity.disburse_loan_atomic($1,$2,$3,500,'pay-once-0001',NULL,NULL,NULL)`, [loan, org, member]);
  assert.equal(Number((await db.query('SELECT cached_balance FROM kunity.accounts WHERE id=$1', [account])).rows[0].cached_balance), Number(balance) + 500);
  assert.equal((await db.query('SELECT count(*)::int n FROM kunity.loan_installments WHERE loan_id=$1', [loan])).rows[0].n, 6);
  await db.query(`SELECT kunity.disburse_loan_atomic($1,$2,$3,500,'pay-once-0001',NULL,NULL,NULL)`, [loan, org, member]);
  assert.equal(Number((await db.query('SELECT cached_balance FROM kunity.accounts WHERE id=$1', [account])).rows[0].cached_balance), Number(balance) + 500, 'replay must not credit twice');
  await assert.rejects(db.query(`SELECT kunity.disburse_loan_atomic($1,$2,$3,500,'another-key-0001',NULL,NULL,NULL)`, [loan, org, member]), /already been disbursed/i);
  await db.query('UPDATE kunity.loan_products SET term_months=12 WHERE id=$1', [product]);
  assert.equal((await db.query('SELECT term_months FROM kunity.loans WHERE id=$1', [loan])).rows[0].term_months, 6, 'existing contract must not change with product');
  console.log('PASS: term guard, loan limits, approval, explicit disbursement, schedule, replay protection and unchanged existing terms');
} finally { await db.close(); }
