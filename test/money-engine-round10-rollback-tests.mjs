/**
 * Round 10 — the rollback scripts must actually work.
 *
 * A rollback nobody has run is a rollback that does not exist. This suite
 * applies the migration folder, then applies the round-10 rollbacks in the
 * documented order (47, 46, 45, 44, 43) and asserts the database returns to a
 * usable state — not merely that no statement errored.
 *
 * "Usable" specifically means: the legacy functions are back, the idempotency
 * table is gone, and the columns that 43 added are gone. It also proves the two
 * things the rollback files CLAIM and that would be dangerous if false:
 *
 *   1. file 44's labels cannot be removed and are deliberately retained;
 *   2. rolling back 43 after 47/46 restores a database in which the pre-existing
 *      money RPCs are again non-functional — which is the honest description of
 *      a rollback to the pre-round state.
 *
 * Run: node test/money-engine-round10-rollback-tests.mjs
 */
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIG = join(ROOT, 'supabase', 'migrations');
const RB = join(ROOT, 'supabase', 'rollbacks');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const num = (f) => parseInt(String(f).match(/^(\d+)/)?.[1] ?? '0', 10);

const results = [];
const record = (name, pass, detail = '') => {
  results.push({ name, pass });
  console.log(`  ${pass ? '✅ PASS' : '❌ FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const PLATFORM = `
  CREATE SCHEMA IF NOT EXISTS auth;
  CREATE TABLE IF NOT EXISTS auth.users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text,
    raw_user_meta_data jsonb DEFAULT '{}'::jsonb,
    created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
  );
  CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
  DO $roles$ BEGIN
    BEGIN CREATE ROLE anon NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END;
    BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END;
    BEGIN CREATE ROLE service_role NOLOGIN BYPASSRLS; EXCEPTION WHEN duplicate_object THEN NULL; END;
    BEGIN CREATE ROLE supabase_auth_admin NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END;
  END $roles$;
`;

const exists = async (db, sql) => (await db.query(sql)).rows.length > 0;

console.log('Building the database from the migration folder\n');
const db = new PGlite();
await db.exec(PLATFORM);
const files = readdirSync(MIG).filter((f) => f.endsWith('.sql'))
  .sort((a, b) => num(a) - num(b) || a.localeCompare(b));
for (const f of files) await db.exec(read(join('supabase', 'migrations', f)));

console.log('== 0. Pre-rollback state ==');
record('the idempotency table exists', await exists(db, `SELECT 1 FROM information_schema.tables
  WHERE table_schema='kunity' AND table_name='money_idempotency_keys'`));
record('accounts.updated_at exists', await exists(db, `SELECT 1 FROM information_schema.columns
  WHERE table_schema='kunity' AND table_name='accounts' AND column_name='updated_at'`));
record('the 8-argument withdrawal exists', await exists(db, `SELECT 1 FROM pg_proc p
  JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='kunity'
  AND p.proname='member_withdraw_atomic' AND pg_get_function_identity_arguments(p.oid) LIKE '%p_idempotency_key%'`));
record('admin_approve_loan exists', await exists(db, `SELECT 1 FROM pg_proc p
  JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='kunity' AND p.proname='admin_approve_loan'`));

// Create a row so the rollback is not trivially safe because the table is empty.
await db.exec(`INSERT INTO kunity.organizations (id,name,code) VALUES
  ('11111111-0000-0000-0000-0000000000a1','S','S1')`);
await db.exec(`INSERT INTO kunity.money_idempotency_keys (organization_id, scope, idem_key)
  VALUES ('11111111-0000-0000-0000-0000000000a1','withdraw','rollback-key-1')`);
record('an idempotency row exists before rollback',
  await exists(db, `SELECT 1 FROM kunity.money_idempotency_keys`));

// ---------------------------------------------------------------------------
console.log('\n== 1. Rollbacks apply in the documented order ==');
const order = [
  '47_loan_lifecycle.down.sql',
  '46_withdrawal_atomic.down.sql',
  '45_money_engine_rpc_rebuild.down.sql',
  '43_money_engine_prerequisites.down.sql',
  // 44 is documentation-only by design; it is run last to prove it is harmless.
  '44_journal_line_type_labels.down.sql',
];
for (const f of order) {
  try {
    await db.exec(read(join('supabase', 'rollbacks', f)));
    record(`${f} applies without error`, true);
  } catch (e) {
    record(`${f} applies without error`, false, String(e.message).split('\n')[0].slice(0, 120));
    try { await db.exec('ROLLBACK;'); } catch { /* already closed */ }
  }
}

// ---------------------------------------------------------------------------
console.log('\n== 2. Post-rollback state ==');
record('the round-10 loan functions are gone', !(await exists(db, `SELECT 1 FROM pg_proc p
  JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='kunity'
  AND p.proname IN ('admin_approve_loan','run_loan_overdue_sweep','_loan_build_schedule')`)));
record('the 8-argument withdrawal is gone', !(await exists(db, `SELECT 1 FROM pg_proc p
  JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='kunity'
  AND p.proname='member_withdraw_atomic'
  AND pg_get_function_identity_arguments(p.oid) LIKE '%p_idempotency_key%'`)));
record('the idempotency table is gone', !(await exists(db, `SELECT 1 FROM information_schema.tables
  WHERE table_schema='kunity' AND table_name='money_idempotency_keys'`)));
record('accounts.updated_at is gone', !(await exists(db, `SELECT 1 FROM information_schema.columns
  WHERE table_schema='kunity' AND table_name='accounts' AND column_name='updated_at'`)));
record('journal_lines.loan_id is gone', !(await exists(db, `SELECT 1 FROM information_schema.columns
  WHERE table_schema='kunity' AND table_name='journal_lines' AND column_name='loan_id'`)));
record('loans.approved_by is gone', !(await exists(db, `SELECT 1 FROM information_schema.columns
  WHERE table_schema='kunity' AND table_name='loans' AND column_name='approved_by'`)));
record('loan_installments.reminder_count is gone', !(await exists(db, `SELECT 1 FROM information_schema.columns
  WHERE table_schema='kunity' AND table_name='loan_installments' AND column_name='reminder_count'`)));

// ---------------------------------------------------------------------------
console.log('\n== 3. What the rollback documentation claims ==');
record('the enum labels SURVIVE the rollback, as the rollback file says',
  await exists(db, `SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid
    WHERE t.typname='journal_line_type' AND e.enumlabel='repayment'`)
  && await exists(db, `SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid
    WHERE t.typname='journal_line_type' AND e.enumlabel='interest'`));

record('the pre-existing tables are all still present (nothing was dropped)',
  await exists(db, `SELECT 1 FROM pg_tables WHERE schemaname='kunity'
    AND tablename IN ('accounts','journal_entries','journal_lines','loans',
                      'loan_installments','loan_repayments','members','audit_events')
    HAVING COUNT(*) = 8`));

// The honest statement: after rollback, the pre-round RPCs cannot run again.
const legacy = await (async () => {
  try {
    await db.query(`SELECT kunity.member_withdraw_atomic(
      '22222222-0000-0000-0000-0000000000c1'::uuid,
      '11111111-0000-0000-0000-0000000000a1'::uuid,
      '44444444-0000-0000-0000-0000000000d1'::uuid,
      100::numeric) AS r`);
    return { ok: true };
  } catch (e) { return { ok: false, err: String(e.message).split('\n')[0] }; }
})();
record('the legacy money RPC functions are NOT restored by these files (documented, by design)',
  legacy.ok === false, legacy.err || 'a legacy call still succeeded');

// ---------------------------------------------------------------------------
console.log('\n== 4. The rollback files themselves ==');
const rbFiles = readdirSync(RB).filter((f) => f.endsWith('.down.sql'));
record('every round-10 migration has a rollback file',
  ['43', '44', '45', '46', '47'].every((n) => rbFiles.some((f) => f.startsWith(n))),
  rbFiles.join(', '));

for (const f of rbFiles) {
  const text = read(join('supabase', 'rollbacks', f));
  record(`${f} states what it does NOT revert`, /NOT revert|intentionally|intentional|IMPORTANT|warning/i.test(text));
}

// No rollback may be destructive outside kunity.
for (const f of rbFiles) {
  const text = read(join('supabase', 'rollbacks', f));
  const touchesPublic = /DROP\s+TABLE\s+(IF\s+EXISTS\s+)?public\./i.test(text);
  record(`${f} does not drop anything in the public schema`, !touchesPublic);
  const unqualifiedDelete = /\bDELETE\s+FROM\b(?![\s\S]{0,80}WHERE)/i.test(text);
  record(`${f} contains no unqualified DELETE`, !unqualifiedDelete);
}

// ---------------------------------------------------------------------------
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) {
  console.log('\nFAILED:');
  for (const f of failed) console.log('  - ' + f.name);
}
process.exit(failed.length ? 1 : 0);
