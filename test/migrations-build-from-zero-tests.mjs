/**
 * Can this repository build its own database?
 *
 * The question no test in this repo asked until now. It takes an EMPTY
 * PostgreSQL engine, provides only what Supabase itself provides (auth schema,
 * auth.users, auth.uid(), the standard roles), and applies every migration in
 * supabase/migrations in numeric order.
 *
 * Before 00_baseline_schema.sql this failed 33 of 43 files - nothing created the
 * kunity schema or its tables, so the folder was a set of patches against a
 * schema that existed only inside the live project.
 *
 * Run: node_modules/.bin/tsx test/migrations-build-from-zero-tests.mjs
 */
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIG = join(ROOT, 'supabase', 'migrations');
const read = (p) => readFileSync(p, 'utf8');
const num = (f) => parseInt(String(f).match(/^(\d+)/)?.[1] ?? '0', 10);

const files = readdirSync(MIG)
  .filter((f) => f.endsWith('.sql'))
  .sort((a, b) => num(a) - num(b) || a.localeCompare(b));

const results = [];
function record(label, ok, detail = '') {
  results.push(ok);
  console.log(`  ${ok ? '✅ PASS' : '❌ FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
}

/** Only what the Supabase platform itself guarantees. */
const PLATFORM = `
  CREATE SCHEMA IF NOT EXISTS auth;
  CREATE TABLE IF NOT EXISTS auth.users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email text,
    raw_user_meta_data jsonb DEFAULT '{}'::jsonb,
    created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now()
  );
  CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
  DO $roles$ BEGIN
    BEGIN CREATE ROLE anon NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END;
    BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END;
    BEGIN CREATE ROLE service_role NOLOGIN BYPASSRLS; EXCEPTION WHEN duplicate_object THEN NULL; END;
    BEGIN CREATE ROLE supabase_auth_admin NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END;
  END $roles$;
`;

async function buildFresh() {
  const db = new PGlite();
  await db.exec(PLATFORM);
  const failures = [];
  for (const f of files) {
    try {
      await db.exec(read(join(MIG, f)));
    } catch (e) {
      failures.push([f, String(e.message).split('\n')[0].slice(0, 120)]);
      try { await db.exec('ROLLBACK;'); } catch { /* already closed */ }
    }
  }
  return { db, failures };
}

console.log('Building the database from zero\n');
const { db, failures } = await buildFresh();

// ---------------------------------------------------------------------------
console.log('== 1. Every migration applies to an empty database ==');
record(
  'all migrations apply with no failures',
  failures.length === 0,
  failures.length ? `${failures.length}/${files.length} failed: ` +
      failures.slice(0, 4).map(([f, m]) => `${f}: ${m}`).join(' | ') : `${files.length} files`);

// ---------------------------------------------------------------------------
console.log('\n== 2. The resulting schema is the real one ==');
const tables = (await db.query(
  `SELECT table_schema||'.'||table_name AS t FROM information_schema.tables
   WHERE table_schema IN ('kunity','public') AND table_type='BASE TABLE'`)).rows.map((r) => r.t);

for (const required of [
  'kunity.organizations', 'kunity.members', 'kunity.accounts', 'kunity.journal_entries',
  'kunity.journal_lines', 'kunity.payment_requests', 'kunity.member_savings',
  'kunity.savings_products', 'kunity.loans', 'kunity.loan_repayments',
  'public.admin_profiles', 'public.applications', 'public.tenants', 'public.wallets',
]) {
  record(`table ${required} exists`, tables.includes(required));
}

// ---------------------------------------------------------------------------
console.log('\n== 3. The money constraints survive the rebuild ==');
async function hasIndex(sql) {
  return (await db.query(`SELECT count(*)::int c FROM pg_indexes WHERE ${sql}`)).rows[0].c > 0;
}
record('payment references are unique', await hasIndex(
  `schemaname='kunity' AND indexname='payment_requests_internal_reference_key'`));
record('one ACTIVE system account per (org, code)', await hasIndex(
  `schemaname='kunity' AND indexname='accounts_one_system_per_code'`));
record('one active savings plan per (member, product)', await hasIndex(
  `schemaname='kunity' AND indexname='member_savings_one_active_per_product'`));

const fns = (await db.query(
  `SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname IN ('kunity','public')`)).rows.map((r) => r.proname);
for (const fn of ['process_najiki_webhook', 'process_najiki_webhook_pre_currency_hardening',
                  '_org_cash_account', '_org_income_account',
                  'handle_sacco_member_signup', 'activate_member_on_activation_payment']) {
  record(`function ${fn} exists`, fns.includes(fn));
}

// ---------------------------------------------------------------------------
console.log('\n== 4. The rebuilt database actually processes a payment ==');
{
  const ORG = '44444444-0000-0000-0000-000000000001';
  const MEM = '55555555-0000-0000-0000-000000000001';
  let ok = true, detail = '';
  try {
    await db.exec(`
      INSERT INTO kunity.organizations (id,name,code) VALUES ('${ORG}','Rebuilt','RBLT');
      INSERT INTO kunity.members (id,organization_id,member_number,first_name,last_name,status)
        VALUES ('${MEM}','${ORG}','R-1','Re','Built','active');
      INSERT INTO kunity.accounts (organization_id,member_id,name,code,account_category,is_active,is_system)
        VALUES ('${ORG}','${MEM}','Savings','SAV-R','liability',true,false);
      INSERT INTO kunity.payment_requests
        (organization_id,member_id,internal_reference,amount,currency,payment_type,direction,provider,status,idempotency_key)
        VALUES ('${ORG}','${MEM}','RBLT-DEP-1',1200,'UGX','deposit','inbound','najiki','pending','rblt-1');
    `);
    const r = (await db.query(
      `SELECT kunity.process_najiki_webhook('RBLT-DEP-1','success',1200,NULL,'deposit','{"currency":"UGX"}'::jsonb,0) AS r`)).rows[0].r;
    detail = JSON.stringify(r).slice(0, 110);
    ok = r && r.message === 'Success recorded. Journal entries created.';
    const bal = (await db.query(
      `SELECT cached_balance FROM kunity.accounts WHERE code='SAV-R'`)).rows[0].cached_balance;
    record('a deposit posts through the rebuilt schema', ok, detail);
    record('the member is credited the full amount', Number(bal) === 1200, `balance=${bal}`);
    const balanced = (await db.query(
      `SELECT sum(debit)=sum(credit) AS b FROM kunity.journal_lines jl
       JOIN kunity.journal_entries je ON je.id=jl.journal_entry_id WHERE je.reference='RBLT-DEP-1'`)).rows[0].b;
    record('the entry balances', balanced === true);
  } catch (e) {
    record('a deposit posts through the rebuilt schema', false, String(e.message).slice(0, 120));
  }
}

await db.close();

const passed = results.filter(Boolean).length;
console.log(`\nRESULTS: ${passed}/${results.length} passed`);
if (failures.length) {
  console.log('\nFiles that still fail from an empty database:');
  for (const [f, m] of failures) console.log(`  ${f.padEnd(46)} ${m}`);
}
if (passed === results.length) console.log('THE REPOSITORY BUILDS ITS OWN DATABASE');
else process.exitCode = 1;
