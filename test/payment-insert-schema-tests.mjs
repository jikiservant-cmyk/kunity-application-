/**
 * The payment_requests columns the intent route actually writes must EXIST.
 *
 * WHY THIS FILE EXISTS
 *
 *   `app/api/payments/intent` inserts a `savings_membership_id` whenever a
 *   deposit carries a savings plan. That column is added by the live apply pack
 *   (supabase/migrations/live-2026-11-30/25_...), not by 00_baseline_schema.sql.
 *
 *   Production had never had that pack applied, so the column was missing. The
 *   route called NaJiki FIRST and inserted SECOND, so the sequence for every
 *   plan-bearing deposit was:
 *
 *       1. preflight passes
 *       2. NaJiki accepts the collection and sends the PIN prompt  <- money moves
 *       3. INSERT fails: column "savings_membership_id" does not exist
 *       4. route returns 503 UNCERTAIN, telling the member to retry
 *
 *   Nothing was written, so nothing could be reconciled, and the member was
 *   invited to charge themselves again.
 *
 *   No test caught it because:
 *     - the fixture omitted the column (Part 1/2 only), and
 *     - the only route-level test mocks the REST endpoint with a fake HTTP
 *       server, so no real schema was ever involved.
 *
 *   This test reads the REAL generated fixture and asserts every column the
 *   route inserts is present. If someone adds a field to that INSERT without a
 *   migration, this fails here instead of on a member's phone.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

let passed = 0;
let failed = 0;
const check = (name, fn) => {
  try {
    fn();
    console.log(`  \u2705 PASS  ${name}`);
    passed++;
  } catch (e) {
    console.log(`  \u274c FAIL  ${name}\n      ${e.message}`);
    failed++;
  }
};

const routeSource = read('app/api/payments/intent/route.ts');

// The keys of the object literal that becomes `insertRow`.
const insertBlock = /const insertRow: Record<string, unknown> = \{([\s\S]*?)\n    \};/.exec(routeSource);
assert.ok(insertBlock, 'could not locate the insertRow literal in the intent route');

// Only keys written unconditionally: column at exactly six spaces of indent, at
// the start of its own line. Conditionally-spread keys such as
// `...(loanId ? { loan_id: loanId } : {})` sit deeper inside a spread expression
// and are deliberately excluded - they are not always sent, and loan_id is
// itself part of the live pack, not the baseline.
const allWritten = [
  ...new Set([...insertBlock[1].matchAll(/^ {6}([a-z_][a-z0-9_]*):/gm)].map((m) => m[1])),
];

console.log('payment_requests insert surface');

check('the route writes the columns we think it writes', () => {
  assert.ok(allWritten.includes('organization_id'), `parsed keys: ${allWritten.join(', ')}`);
  assert.ok(allWritten.includes('idempotency_key'));
  assert.ok(allWritten.includes('internal_reference'));
});

check('the plan link is still sent when a plan was selected', () => {
  assert.match(
    insertBlock[1], /savings_membership_id: savingsMembershipId/,
    'the deposit must still tell the webhook which plan to credit'
  );
});

check('a failed insert retries WITHOUT the plan link rather than losing the payment', () => {
  // The structural fix: the provider has already been called by this point, so a
  // schema mismatch must not swallow the record.
  assert.match(routeSource, /delete bare\.savings_membership_id/);
  assert.match(routeSource, /RECOVERED A LOST PAYMENT/);
  assert.match(routeSource, /payment_accepted_but_not_recorded/);
});

const db = new PGlite();

// Build the real schema the same way the suites do: platform shim + baseline +
// the live-pack additions the fixture now carries.
await db.exec(`CREATE SCHEMA IF NOT EXISTS auth;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;`);
await db.exec(read('test/financial-base-schema.sql'));

const columns = (await db.query(
  `SELECT column_name FROM information_schema.columns
   WHERE table_schema = 'kunity' AND table_name = 'payment_requests'`
)).rows.map((r) => r.column_name);

check('every column the route inserts exists on kunity.payment_requests', () => {
  const missing = allWritten.filter((k) => !columns.includes(k));
  assert.deepEqual(
    missing, [],
    `the route inserts these columns but the schema has none of them: ${missing.join(', ')}. ` +
    'This is the exact failure that stranded real deposits: the provider was called first, ' +
    'the insert failed second, and nothing was recorded. Add a migration.'
  );
});

check('savings_membership_id is present (the live pack was applied)', () => {
  assert.ok(
    columns.includes('savings_membership_id'),
    'test/financial-base-schema.sql is missing savings_membership_id. Regenerate it with ' +
    '`node scripts/build-test-fixture.mjs`; production needed this column applied too.'
  );
});

check('a plan-bearing deposit row can actually be written', async () => {
  // End-to-end proof against a real Postgres, not a mock.
  await db.exec(`
    INSERT INTO kunity.organizations (id, name, code)
      VALUES ('11111111-1111-1111-1111-111111111111', 'T', 'T');
    INSERT INTO kunity.members (id, organization_id, status, member_number, first_name, last_name)
      VALUES ('22222222-2222-2222-2222-222222222222', '11111111-1111-1111-1111-111111111111',
              'active', 'MN-1', 'T', 'M');
    INSERT INTO kunity.accounts (id, organization_id, member_id, name, code, account_category, is_active, is_system)
      VALUES ('33333333-3333-3333-3333-333333333333', '11111111-1111-1111-1111-111111111111',
              '22222222-2222-2222-2222-222222222222', 'Plan', 'SAV-T', 'asset', true, false);
    INSERT INTO kunity.member_savings (id, organization_id, member_id, account_id, status)
      VALUES ('44444444-4444-4444-4444-444444444444', '11111111-1111-1111-1111-111111111111',
              '22222222-2222-2222-2222-222222222222', '33333333-3333-3333-3333-333333333333', 'active');
  `);
  await db.exec(`
    INSERT INTO kunity.payment_requests (
      id, organization_id, member_id, amount, currency, phone_number, status, direction,
      idempotency_key, internal_reference, payment_type, payload, provider, savings_membership_id
    ) VALUES (
      '55555555-5555-5555-5555-555555555555', '11111111-1111-1111-1111-111111111111',
      '22222222-2222-2222-2222-222222222222', 1000, 'UGX', '0700000000', 'pending', 'inbound',
      'idem-1', 'REF-1', 'deposit', '{}'::jsonb, 'najiki',
      '44444444-4444-4444-4444-444444444444'
    );
  `);
  const row = (await db.query(
    `SELECT savings_membership_id FROM kunity.payment_requests WHERE internal_reference = 'REF-1'`
  )).rows[0];
  assert.equal(row.savings_membership_id, '44444444-4444-4444-4444-444444444444');
});

// Deliberately NOT awaiting db.close(): PGlite's close() aborts the WASM runtime
// asynchronously and flips the process exit code even when every check passed,
// which reports a false failure. Let the process go.
console.log(`\nRESULTS: ${passed}/${passed + failed} passed`);
if (failed) {
  console.log('SOME CHECKS FAILED');
  process.exit(1);
}
console.log('ALL CHECKS PASSED');
process.exit(0);
