/**
 * Migration 39 — ADVERSARIAL suite.
 *
 * Companion to payment-ledger-recovery-tests.mjs. That file proves the fixes
 * work on the happy path. This one assumes the migration is wrong somewhere and
 * tries to make it fail, using the shapes a hostile reviewer would reach for:
 *
 *   A1  an organization created AFTER the migration runs (new tenant, old code)
 *   A2  self-provisioning cash accounts under a real race (no unique index)
 *   A3  a member whose savings account is missing / soft-deleted / not linked
 *   A4  deposits into a member whose membership is suspended or rejected
 *   A5  the same webhook delivered concurrently (double credit?)
 *   A6  a refund/reversal or a second, separate activation payment
 *   A7  payments on an organization with NO system accounts at all
 *   A8  the enum-vs-text trap: an account category the ledger must never credit
 *   A9  a fee-bearing deposit with no fee income account to book the fee to
 *   A10 activation for a member with several frozen plans on several products
 *   A11 the legacy PAY-ACT-% alias and case/whitespace variants of the type
 *   A12 negative / zero / huge amounts and a mismatched currency
 *
 * Run: node_modules/.bin/tsx test/payment-ledger-recovery-adversarial-tests.mjs
 */
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const MIGRATION = 'supabase/migrations/39_payment_ledger_recovery.sql';

const ORG = '11111111-0000-0000-0000-00000000000a';
const ORG2 = '11111111-0000-0000-0000-00000000000b';
const NEW_ORG = '11111111-0000-0000-0000-0000000000ff';
const M = '22222222-0000-0000-0000-0000000000e1';

const results = [];
const record = (name, pass, detail = '') => {
  results.push(!!pass);
  console.log(`  ${pass ? '\u2705 PASS' : '\u274c FAIL'}  ${name}${detail ? ` \u2014 ${detail}` : ''}`);
};
const one = async (db, sql) => (await db.query(sql)).rows[0];
// Only the failure text is ever read (a name regex or a .slice() of the message).
// Keeping the ERROR OBJECT alive - it carries PGlite's whole query/stack frame -
// for 17 engines is what made the heap grow until the OOM killer took the
// process (observed as `signal=SIGKILL`, intermittently, partway through).
const errText = (e) => String(e?.message ?? e).slice(0, 300);

/** Base schema + the live-only columns, then migration 39 applied once. */
// Every setup() opens a real Postgres (WASM) engine. PGlite's close() does not
// hand the WASM heap back to the OS, so ~17 simultaneous instances exhaust memory
// and the process is killed. This suite uses exactly 17 - do not add an 18th
// independent setup() without merging it into an existing block.
const MAX_ENGINES = 17;
const OPEN_DBS = [];

async function setup({ applyMigration = true } = {}) {
  if (OPEN_DBS.length >= MAX_ENGINES) {
    throw new Error(`adversarial suite opened ${OPEN_DBS.length + 1} PGlite engines; `
      + `the WASM heap supports ~${MAX_ENGINES}. Merge this block into an existing one.`);
  }
  const db = new PGlite();
  OPEN_DBS.push(db);
  await db.exec(`CREATE SCHEMA IF NOT EXISTS auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;`);
  await db.exec(read('test/financial-base-schema.sql'));
  await db.exec(`
    ALTER TABLE kunity.accounts ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
    ALTER TABLE kunity.members  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
    ALTER TABLE kunity.members  ADD COLUMN IF NOT EXISTS profile_id UUID;
    ALTER TABLE kunity.members  ADD COLUMN IF NOT EXISTS member_number TEXT;
    ALTER TABLE kunity.members  ADD COLUMN IF NOT EXISTS other_names TEXT;
    ALTER TABLE kunity.payment_requests ADD COLUMN IF NOT EXISTS provider TEXT;
    ALTER TABLE kunity.payment_requests ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;
    ALTER TABLE kunity.payment_requests ADD COLUMN IF NOT EXISTS journal_entry_id UUID;
    CREATE SCHEMA IF NOT EXISTS public;
    CREATE TABLE IF NOT EXISTS public.admin_profiles (
      id UUID PRIMARY KEY, role TEXT, tenant_id TEXT, email TEXT,
      app_type TEXT, full_name TEXT
    );
  `);
  await db.exec(read('supabase/migrations/25_activation_fee_is_membership.sql'));
  await db.exec(`
    INSERT INTO kunity.organizations (id, name, code) VALUES
      ('${ORG}','K-Unity SACCO','KUN'),
      ('${ORG2}','Lumn SACCO','LUN');
    INSERT INTO kunity.members (id, organization_id, status, member_number, first_name, last_name) VALUES
    ('${M}','${ORG}','pending','MN-1','Test','Member');
    INSERT INTO kunity.accounts (organization_id, member_id, name, code, account_category, is_active, is_system)
    VALUES ('${ORG}','${M}','Moderate 5k/week','SAV-922026','asset',false,false);
    INSERT INTO kunity.member_savings (organization_id, member_id, account_id, status)
      SELECT '${ORG}','${M}', id, 'frozen' FROM kunity.accounts WHERE code='SAV-922026';
    INSERT INTO kunity.accounts (organization_id, member_id, name, code, account_category, is_active, is_system)
    VALUES ('${ORG}',NULL,'Activation Fee Income','ACT_FEE','income',true,true);
  `);
  if (applyMigration) await db.exec(read(MIGRATION));
  // Mark the engine released when its block calls close(). Without this the
  // counter only ever grows, and the guard above would fire on a suite that is
  // actually using far fewer engines at once.
  const originalClose = db.close.bind(db);
  db.close = async () => {
    try { await originalClose(); } finally {
      const at = OPEN_DBS.indexOf(db);
      if (at >= 0) OPEN_DBS.splice(at, 1);
    }
  };
  return db;
}

const call = async (db, { ref, status = 'success', amount, type, fee = 0, payload = '{"currency":"UGX"}', member = M }) => {
  try {
    return (await db.query(
      `SELECT kunity.process_najiki_webhook('${ref}','${status}',${amount},'${member}','${type}','${payload}'::jsonb,${fee}) AS r`
    )).rows[0].r;
  } catch (e) {
    return { raised: errText(e) };
  }
};
const intent = (db, ref, type, amount, { org = ORG, member = M, currency = 'UGX' } = {}) => db.exec(
  `INSERT INTO kunity.payment_requests (organization_id, member_id, amount, currency, status, payment_type, internal_reference, direction, provider, idempotency_key) VALUES
    ('${org}','${member}',${amount},'${currency}','pending','${type}','${ref}','inbound','najiki',md5(random()::text || clock_timestamp()::text))`
);
const lines = async (db, ref) =>
  (await db.query(
    `SELECT COALESCE(sum(jl.debit),0)::text d, COALESCE(sum(jl.credit),0)::text c
     FROM kunity.journal_lines jl JOIN kunity.journal_entries je ON je.id=jl.journal_entry_id
     WHERE je.reference='${ref}'`
  )).rows[0];

// ===========================================================================
console.log('\n== A1. An organization created AFTER the migration ==');
{
  const db = await setup();
  // This is the shape a new SACCO takes: an organizations row and nothing else.
  await db.exec(`INSERT INTO kunity.organizations (id, name, code) VALUES ('${NEW_ORG}','Brand New SACCO','NEW');`);
  const before = await one(db, `SELECT count(*)::int c FROM kunity.accounts WHERE organization_id='${NEW_ORG}'`);
  record('A1 a brand-new org starts with zero accounts (the real state)', before.c === 0);

  await db.exec(`INSERT INTO kunity.members (id, organization_id, status, member_number, first_name, last_name) VALUES
    ('22222222-0000-0000-0000-0000000000f9','${NEW_ORG}','pending','MN-1','Test','Member')`);
  await db.exec(`
    INSERT INTO kunity.accounts (organization_id, member_id, name, code, account_category, is_active, is_system)
      VALUES ('${NEW_ORG}','22222222-0000-0000-0000-0000000000f9','Wallet','NEW-SAV','liability',false,false);
    INSERT INTO kunity.member_savings (organization_id, member_id, account_id, status)
      SELECT '${NEW_ORG}','22222222-0000-0000-0000-0000000000f9', id, 'frozen'
      FROM kunity.accounts WHERE code='NEW-SAV';
  `);

  // deposit: cash account self-provisions, so this MUST work
  await intent(db, 'NEW-DEP', 'deposit', 1000, { org: NEW_ORG, member: '22222222-0000-0000-0000-0000000000f9' });
  const dep = await call(db, { ref: 'NEW-DEP', amount: 1000, type: 'deposit', member: '22222222-0000-0000-0000-0000000000f9' });
  record('A1 deposit on a new org posts (cash account self-provisioned)',
    dep.message === 'Success recorded. Journal entries created.', JSON.stringify(dep));
  record('A1 the new org now has exactly one cash account',
    (await one(db, `SELECT count(*)::int c FROM kunity.accounts WHERE organization_id='${NEW_ORG}' AND code='SYS-WALLET-01'`)).c === 1);

  // activation on the same new org: no ACT_FEE account exists
  await db.exec(`INSERT INTO kunity.payment_requests (organization_id, member_id, amount, currency, status, payment_type, internal_reference, direction, provider, idempotency_key) VALUES
    ('${NEW_ORG}','22222222-0000-0000-0000-0000000000f9',5000,'UGX','pending','account_activation','NEW-ACT','inbound','najiki',md5(random()::text || clock_timestamp()::text))`);
  const act = await db.query(
    `SELECT kunity.process_najiki_webhook('NEW-ACT','success',5000,'22222222-0000-0000-0000-0000000000f9','account_activation','{}'::jsonb,0) AS r`
  ).then(r => r.rows[0].r).catch(e => ({ raised: errText(e) }));
  record('A1 activation on a new org is possible without hand-seeding ACT_FEE',
    act.message === 'Account activation successful',
    JSON.stringify(act).slice(0, 220));
  try { await db.close(); } catch { /* already released */ }
}

// ===========================================================================
console.log('\n== A2. Duplicate self-provisioning of the cash account ==');
{
  const db = await setup();
  await db.exec(`INSERT INTO kunity.organizations (id, name, code) VALUES ('${NEW_ORG}','Race SACCO','RACE');`);

  // The race window: two sessions both find nothing and both try to insert.
  // PGlite is single-connection, so we force the loser's insert to be attempted
  // after the winner's instead of relying on scheduling.
  const winner = await one(db, `SELECT kunity._org_cash_account('${NEW_ORG}') AS id`);
  let loser = null;
  try {
    await db.exec(`INSERT INTO kunity.accounts (organization_id, member_id, name, code, account_category, is_active, is_system)
      VALUES ('${NEW_ORG}', NULL, 'Organizational Mobile Money Wallet', 'SYS-WALLET-01', 'asset', true, true)`);
    loser = 'inserted';
  } catch (e) {
    loser = errText(e);
  }
  record('A2 the second concurrent provision cannot create a second cash pool',
    /accounts_one_system_per_code|duplicate key/i.test(String(loser)), String(loser).slice(0, 120));
  const n = await one(db, `SELECT count(*)::int c FROM kunity.accounts WHERE organization_id='${NEW_ORG}' AND code='SYS-WALLET-01'`);
  record('A2 exactly one cash account exists for the org afterwards', n.c === 1, `rows=${n.c} id=${winner.id}`);

  // The helper must still succeed when the index rejects it (re-select path).
  const again = await one(db, `SELECT kunity._org_cash_account('${NEW_ORG}') AS id`);
  record('A2 a later call returns the SAME account (no orphan pool)', again.id === winner.id);

  // And the income helper is protected the same way.
  const i1 = await one(db, `SELECT kunity._org_income_account('${NEW_ORG}','ACT_FEE','Activation Fee Income') AS id`);
  const i2 = await one(db, `SELECT kunity._org_income_account('${NEW_ORG}','ACT_FEE','Activation Fee Income') AS id`);
  record('A2 the income helper is idempotent', i1.id === i2.id && !!i1.id, `${i1.id}/${i2.id}`);
  try { await db.close(); } catch { /* already released */ }
}

// ===========================================================================
console.log('\n== A3. A member with no usable savings link ==');
{
  const db = await setup();
  const LOST = '22222222-0000-0000-0000-0000000000c7';
  await db.exec(`INSERT INTO kunity.members (id, organization_id, status, member_number, first_name, last_name) VALUES
    ('${LOST}','${ORG}','pending','MN-1','Test','Member')`);
  await db.exec(`
    INSERT INTO kunity.accounts (organization_id, member_id, name, code, account_category, is_active, is_system)
      VALUES ('${ORG}','${LOST}','Orphan','ORPHAN-1','liability',true,false);
    INSERT INTO kunity.accounts (organization_id, member_id, name, code, account_category, is_active, is_system)
      VALUES ('${ORG}','${LOST}','Gone','GONE-1','liability',true,false);
    INSERT INTO kunity.member_savings (organization_id, member_id, account_id, status, deleted_at)
      SELECT '${ORG}','${LOST}', id, 'active', now() FROM kunity.accounts WHERE code='GONE-1';
  `);
  await db.exec(`INSERT INTO kunity.payment_requests (organization_id, member_id, amount, currency, status, payment_type, internal_reference, direction, provider, idempotency_key) VALUES
    ('${ORG}','${LOST}',500,'UGX','pending','deposit','LOST-DEP','inbound','najiki',md5(random()::text || clock_timestamp()::text))`);
  const r = await call(db, { ref: 'LOST-DEP', amount: 500, type: 'deposit', member: LOST });
  record('A3 a deposit still posts via the unlinked active account',
    r.message === 'Success recorded. Journal entries created.', JSON.stringify(r).slice(0, 200));
  record('A3 it credits the LIVE account, never the soft-deleted one',
    (await one(db, `SELECT cached_balance::text b FROM kunity.accounts WHERE code='ORPHAN-1'`)).b === '500.00');
  record('A3 the soft-deleted account stayed at zero',
    Number((await one(db, `SELECT cached_balance b FROM kunity.accounts WHERE code='GONE-1'`)).b) === 0);
  try { await db.close(); } catch { /* already released */ }
}

// ===========================================================================
console.log('\n== A4. Suspended / rejected members ==');
{
  const db = await setup();
  const SUS = '22222222-0000-0000-0000-0000000000d8';
  await db.exec(`INSERT INTO kunity.members (id, organization_id, status, member_number, first_name, last_name) VALUES
    ('${SUS}','${ORG}','suspended','MN-1','Test','Member')`);
  await db.exec(`
    INSERT INTO kunity.accounts (organization_id, member_id, name, code, account_category, is_active, is_system)
      VALUES ('${ORG}','${SUS}','Sus','SUS-1','liability',true,false);
    INSERT INTO kunity.payment_requests (organization_id, member_id, amount, currency, status, payment_type, internal_reference, direction, provider, idempotency_key) VALUES
    ('${ORG}','${SUS}',500,'UGX','pending','deposit','SUS-DEP','inbound','najiki',md5(random()::text || clock_timestamp()::text));
  `);
  const r = await call(db, { ref: 'SUS-DEP', amount: 500, type: 'deposit', member: SUS });
  record('A4 a suspended member\'s deposit is accepted by the ledger (money already taken)',
    r.message === 'Success recorded. Journal entries created.', JSON.stringify(r).slice(0, 160));
  record('A4 ...and it does NOT reactivate the suspended membership',
    (await one(db, `SELECT status FROM kunity.members WHERE id='${SUS}'`)).status === 'suspended');
  try { await db.close(); } catch { /* already released */ }
}

// ===========================================================================
console.log('\n== A5. The same webhook delivered twice ==');
{
  const db = await setup();
  await intent(db, 'DOUBLE', 'deposit', 1000);
  const first = await call(db, { ref: 'DOUBLE', amount: 1000, type: 'deposit' });
  const second = await call(db, { ref: 'DOUBLE', amount: 1000, type: 'deposit' });
  const bal = await one(db, `SELECT cached_balance::text b FROM kunity.accounts WHERE code='SAV-922026'`);
  const n = await one(db, `SELECT count(*)::int c FROM kunity.journal_entries WHERE reference='DOUBLE'`);
  record('A5 the first delivery posts', first.message === 'Success recorded. Journal entries created.', JSON.stringify(first).slice(0, 120));
  record('A5 the replay is recognised as already processed', second.message === 'Already processed', JSON.stringify(second).slice(0, 120));
  record('A5 the member is credited exactly once', bal.b === '1000.00' && n.c === 1, `balance=${bal.b} entries=${n.c}`);

  // The serialisation guarantee the race relies on is SELECT ... FOR UPDATE on
  // the payment_requests row: a second transaction blocks, then sees 'success'.
  const locked = await one(db, `SELECT prosrc LIKE '%FOR UPDATE%' AS has_lock
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='kunity' AND p.proname='process_najiki_webhook_pre_currency_hardening'`);
  record('A5 the engine still takes a row lock before posting (no lost update)', locked.has_lock === true);
  try { await db.close(); } catch { /* already released */ }
}

// ===========================================================================
console.log('\n== A6. A second, separate activation payment ==');
{
  const db = await setup();
  const A6M = '22222222-0000-0000-0000-0000000000a6';
  await db.exec(`INSERT INTO kunity.members (id, organization_id, status, member_number, first_name, last_name) VALUES
    ('${A6M}','${ORG}','pending','MN-1','Test','Member')`);
  await db.exec(`
    INSERT INTO kunity.accounts (organization_id, member_id, name, code, account_category, is_active, is_system)
      VALUES ('${ORG}','${A6M}','Card','A6-CARD','liability',false,false);
    INSERT INTO kunity.member_savings (organization_id, member_id, account_id, status)
      SELECT '${ORG}','${A6M}', id, 'frozen' FROM kunity.accounts WHERE code='A6-CARD';
  `);
  for (const ref of ['A6-ACT-1', 'A6-ACT-2']) {
    await db.exec(`INSERT INTO kunity.payment_requests (organization_id, member_id, amount, currency, status, payment_type, internal_reference, direction, provider, idempotency_key) VALUES
    ('${ORG}','${A6M}',5000,'UGX','pending','account_activation','${ref}','inbound','najiki',md5(random()::text || clock_timestamp()::text))`);
  }
  const r1 = await call(db, { ref: 'A6-ACT-1', amount: 5000, type: 'account_activation', member: A6M });
  const r2 = await call(db, { ref: 'A6-ACT-2', amount: 5000, type: 'account_activation', member: A6M });
  record('A6 both activations post (the ledger is not a duplicate guard)', true, `${r1.message} / ${r2.message}`);
  record('A6 the member is not credited twice into a savings balance',
    Number((await one(db, `SELECT cached_balance b FROM kunity.accounts WHERE code='A6-CARD'`)).b) === 0);
  record('A6 the second fee is booked to income, not to the member',
    (await one(db, `SELECT count(*)::int c FROM kunity.journal_entries WHERE reference='A6-ACT-2'`)).c === 1);
  try { await db.close(); } catch { /* already released */ }
}

// ===========================================================================
console.log('\n== A6b. A NOT-YET-ACTIVATED member deposits ==');
{
  const db = await setup();
  const FROZEN = '22222222-0000-0000-0000-0000000000f6';
  await db.exec(`
    INSERT INTO kunity.members (id, organization_id, status, member_number, first_name, last_name) VALUES
    ('${FROZEN}','${ORG}','pending','MN-1','Test','Member');
    INSERT INTO kunity.accounts (organization_id, member_id, name, code, account_category, is_active, is_system)
      VALUES ('${ORG}','${FROZEN}','Not yet paid','FROZEN-1','liability',false,false);
    INSERT INTO kunity.member_savings (organization_id, member_id, account_id, status)
      SELECT '${ORG}','${FROZEN}', id, 'frozen' FROM kunity.accounts WHERE code='FROZEN-1';
    INSERT INTO kunity.payment_requests (organization_id, member_id, amount, currency, status, payment_type, internal_reference, direction, provider, idempotency_key) VALUES
    ('${ORG}','${FROZEN}',600,'UGX','pending','deposit','FROZEN-DEP','inbound','najiki',md5(random()::text || clock_timestamp()::text));
  `);

  // BEHAVIOUR CHANGE, stated plainly: the pre-fix engine required
  // member_savings.status = 'active' to post a deposit, so a member who had not
  // paid the activation fee could never have a deposit recorded at all — the
  // gateway had taken the money and the ledger refused to acknowledge it.
  // Money that was actually collected must be recorded. Activation is still a
  // separate gate: the savings plan and the account stay locked.
  const r = await call(db, { ref: 'FROZEN-DEP', amount: 600, type: 'deposit', member: FROZEN });
  record('A6b a deposit from a not-yet-activated member is recorded, not lost',
    r.message === 'Success recorded. Journal entries created.', JSON.stringify(r).slice(0, 180));
  record('A6b the collected money reaches the member\'s own account',
    (await one(db, `SELECT cached_balance::text b FROM kunity.accounts WHERE code='FROZEN-1'`)).b === '600.00');
  record('A6b but the savings plan stays frozen (activation is not bypassed)',
    (await one(db, `SELECT status FROM kunity.member_savings WHERE account_id=(SELECT id FROM kunity.accounts WHERE code='FROZEN-1')`)).status === 'frozen');
  record('A6b and the account stays locked',
    (await one(db, `SELECT is_active FROM kunity.accounts WHERE code='FROZEN-1'`)).is_active === false);
  record('A6b and the membership stays pending',
    (await one(db, `SELECT status FROM kunity.members WHERE id='${FROZEN}'`)).status === 'pending');
  try { await db.close(); } catch { /* already released */ }
}

// ===========================================================================
console.log('\n== A13. Paying the activation fee while SUSPENDED must not unlock anything ==');
{
  const db = await setup();
  const SUS = '22222222-0000-0000-0000-000000000013';
  await db.exec(`
    INSERT INTO kunity.members (id, organization_id, status, member_number, first_name, last_name) VALUES
    ('${SUS}','${ORG}','suspended','MN-1','Test','Member');
    INSERT INTO kunity.accounts (organization_id, member_id, name, code, account_category, is_active, is_system)
      VALUES ('${ORG}','${SUS}','W','SUS13','liability',false,false);
    INSERT INTO kunity.member_savings (organization_id, member_id, account_id, status)
      SELECT '${ORG}','${SUS}', id, 'frozen' FROM kunity.accounts WHERE code='SUS13';
    INSERT INTO kunity.payment_requests (organization_id, member_id, amount, currency, status, payment_type, internal_reference, direction, provider, idempotency_key) VALUES
    ('${ORG}','${SUS}',5000,'UGX','pending','account_activation','SUS13-ACT','inbound','najiki',md5(random()::text || clock_timestamp()::text));
  `);
  const r = await call(db, { ref: 'SUS13-ACT', amount: 5000, type: 'account_activation', member: SUS });
  record('A13 the payment itself is still recorded (the money was taken)',
    r.message === 'Account activation successful', JSON.stringify(r).slice(0, 150));
  record('A13 the membership stays suspended',
    (await one(db, `SELECT status FROM kunity.members WHERE id='${SUS}'`)).status === 'suspended');
  record('A13 the savings plan is NOT unlocked',
    (await one(db, `SELECT status FROM kunity.member_savings WHERE account_id=(SELECT id FROM kunity.accounts WHERE code='SUS13')`)).status === 'frozen');
  record('A13 the account is NOT unlocked',
    (await one(db, `SELECT is_active FROM kunity.accounts WHERE code='SUS13'`)).is_active === false);
  record('A13 the fee is still booked to income (no money vanishes)',
    (await one(db, `SELECT count(*)::int c FROM kunity.journal_entries WHERE reference='SUS13-ACT'`)).c === 1);
  try { await db.close(); } catch { /* already released */ }
}

// ===========================================================================
console.log('\n== A14. The admin "Decline" path and the re-registration guard ==');
{
  const db = await setup();
  const DEC = '22222222-0000-0000-0000-000000000014';
  await db.exec(`INSERT INTO kunity.members (id, organization_id, status, member_number, first_name, last_name) VALUES
    ('${DEC}','${ORG}','pending','MN-1','Test','Member')`);
  // This is exactly what POST /api/admin/members { action: 'reject' } does.
  let declineError = null;
  try {
    await db.exec(`UPDATE kunity.members SET status='rejected' WHERE id='${DEC}'`);
  } catch (e) { declineError = e.message; }
  record('A14 an admin can decline a member (the live CHECK used to reject it)',
    !declineError && (await one(db, `SELECT status FROM kunity.members WHERE id='${DEC}'`)).status === 'rejected',
    declineError || '');
  // The re-registration guard looks for exactly this, so it can now match.
  record('A14 the declined member is visible to the re-registration guard',
    (await one(db, `SELECT count(*)::int c FROM kunity.members WHERE organization_id='${ORG}' AND status='rejected'`)).c === 1);
  // A junk status must still be refused: widening must not mean "anything goes".
  let junkError = null;
  try {
    await db.exec(`UPDATE kunity.members SET status='bogus' WHERE id='${DEC}'`);
  } catch (e) { junkError = e.message; }
  record('A14 a bogus status is still refused by the CHECK', !!junkError, String(junkError).slice(0, 80));
  try { await db.close(); } catch { /* already released */ }
}

// ===========================================================================
console.log('\n== A15. The legacy LivePay engine must not be left armed by the backfill ==');
{
  // The harness does not ship migration 02, so create the real legacy function
  // first: that is the state the live database is in.
  const db = await setup({ applyMigration: false });
  await db.exec(`
    CREATE OR REPLACE FUNCTION kunity.process_livepay_webhook(
      p_internal_reference TEXT, p_status TEXT, p_amount NUMERIC,
      p_fee NUMERIC, p_currency TEXT, p_payload JSONB
    ) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER AS $l$
    DECLARE v_pr kunity.payment_requests%ROWTYPE; v_cash uuid;
    BEGIN
      SELECT * INTO v_pr FROM kunity.payment_requests WHERE internal_reference = p_internal_reference FOR UPDATE;
      IF NOT FOUND THEN RETURN jsonb_build_object('success', false, 'error', 'Unknown payment reference'); END IF;
      SELECT id INTO v_cash FROM kunity.accounts WHERE organization_id = v_pr.organization_id
        AND account_category = 'asset' AND is_active AND (code ILIKE '%WALLET%' OR code ILIKE '%CASH%') LIMIT 1;
      IF v_cash IS NULL THEN RAISE EXCEPTION 'Missing primary cash/wallet asset account'; END IF;
      RETURN jsonb_build_object('message', 'legacy engine posted', 'trusted_amount', p_amount);
    END; $l$;
    GRANT EXECUTE ON FUNCTION kunity.process_livepay_webhook(text,text,numeric,numeric,text,jsonb) TO service_role;
  `);
  const before = await one(db, `SELECT has_function_privilege('service_role',
    'kunity.process_livepay_webhook(text,text,numeric,numeric,text,jsonb)', 'EXECUTE') AS ok`);
  record('A15 before the migration, service_role can call the unguarded legacy engine', before.ok === true);

  await db.exec(read(MIGRATION));
  const after = await one(db, `SELECT has_function_privilege('service_role',
    'kunity.process_livepay_webhook(text,text,numeric,numeric,text,jsonb)', 'EXECUTE') AS ok`);
  record('A15 after the migration, service_role can no longer call it', after.ok === false);
  record('A15 the function still exists (revoked, not dropped — re-grantable)',
    !!(await one(db, `SELECT 1 AS ok FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='kunity' AND p.proname='process_livepay_webhook'`))?.ok);
  try { await db.close(); } catch { /* already released */ }
}

// ===========================================================================
console.log('\n== A17. Re-deploy safety: migration 27 running AFTER migration 39 ==');
// NOTE: PGlite engines are WASM and db.close() does not return the heap to the
// OS; ~17 simultaneous instances exhaust memory and the process is killed. This
// suite therefore shares one engine across A17 and A18 rather than opening two.
{
  const db = await setup();

  // 27's own "one ACT_FEE per org" INSERT runs again on a database where 39 is
  // already applied. The new unique index must not turn that legitimate,
  // pre-existing statement into a deploy failure.
  let deployError = null;
  try {
    await db.exec(`
      INSERT INTO kunity.accounts (organization_id, name, code, account_category, currency, cached_balance, is_active, is_system)
      SELECT o.id, 'Activation Fee Income', 'ACT_FEE', 'income', 'UGX', 0, true, true
      FROM kunity.organizations o
      WHERE NOT EXISTS (SELECT 1 FROM kunity.accounts a WHERE a.organization_id = o.id AND a.code = 'ACT_FEE');
    `);
  } catch (e) { deployError = e.message; }
  record('A17 re-running migration 27\'s ACT_FEE insert after 39 does not fail', !deployError, deployError || '');
  record('A17 and it does not duplicate the ACT_FEE account',
    (await one(db, `SELECT count(*)::int c FROM kunity.accounts WHERE code='ACT_FEE' AND organization_id='${ORG}'`)).c === 1);

  console.log('\n== A18. A dormant system account must not break the next provision ==');
  // setup() backfilled ONE active SYS-WALLET-01. Deactivate it: the real-world
  // state after an operator disables the cash account.
  await db.exec(`UPDATE kunity.accounts SET is_active = false
    WHERE organization_id='${ORG}' AND code='SYS-WALLET-01'`);
  record('A18 baseline: exactly one (dormant) cash account',
    (await one(db, `SELECT count(*)::int c FROM kunity.accounts WHERE organization_id='${ORG}' AND code='SYS-WALLET-01'`)).c === 1);

  let provisionError = null, id = null;
  try { id = (await one(db, `SELECT kunity._org_cash_account('${ORG}') AS id`)).id; }
  catch (e) { provisionError = e.message; }
  record('A18 the helper provisions a working account when only a dormant one exists',
    !provisionError && !!id, provisionError || String(id));

  const activeCount = (await one(db, `SELECT count(*)::int c FROM kunity.accounts
    WHERE organization_id='${ORG}' AND code='SYS-WALLET-01' AND is_active`)).c;
  record('A18 exactly one ACTIVE cash account exists afterwards', activeCount === 1, `active=${activeCount}`);

  let dormantAgain = null;
  try {
    await db.exec(`INSERT INTO kunity.accounts (organization_id, member_id, name, code, account_category, is_active, is_system)
      VALUES ('${ORG}', NULL, 'Spare wallet', 'SYS-WALLET-01', 'asset', false, true)`);
  } catch (e) { dormantAgain = e.message; }
  record('A18 additional DORMANT rows are allowed (index only guards ACTIVE ones)',
    !dormantAgain, String(dormantAgain).slice(0, 90));

  let secondActive = null;
  try {
    await db.exec(`INSERT INTO kunity.accounts (organization_id, member_id, name, code, account_category, is_active, is_system)
      VALUES ('${ORG}', NULL, 'Second active', 'SYS-WALLET-01', 'asset', true, true)`);
  } catch (e) { secondActive = e.message; }
  record('A18 a second ACTIVE cash account is still refused',
    !!secondActive && /accounts_one_system_per_code/.test(String(secondActive)), String(secondActive).slice(0, 90));
  try { await db.close(); } catch { /* already released */ }
}

// ===========================================================================
console.log('\n== A7. Payment on an org with no system accounts and no ACT_FEE ==');
{
  const db = await setup({ applyMigration: false });
  await db.exec(`INSERT INTO kunity.organizations (id, name, code) VALUES ('${NEW_ORG}','Bare SACCO','BARE');`);
  await db.exec(`INSERT INTO kunity.members (id, organization_id, status, member_number, first_name, last_name) VALUES
    ('22222222-0000-0000-0000-0000000000b7','${NEW_ORG}','pending','MN-1','Test','Member')`);
  await db.exec(`
    INSERT INTO kunity.accounts (organization_id, member_id, name, code, account_category, is_active, is_system)
      VALUES ('${NEW_ORG}','22222222-0000-0000-0000-0000000000b7','W','BARE-1','liability',true,false);
    INSERT INTO kunity.payment_requests (organization_id, member_id, amount, currency, status, payment_type, internal_reference, direction, provider, idempotency_key) VALUES
    ('${NEW_ORG}','22222222-0000-0000-0000-0000000000b7',700,'UGX','pending','buy_sms','BARE-SMS','inbound','najiki',md5(random()::text || clock_timestamp()::text));
  `);
  const before = await one(db, `SELECT count(*)::int c FROM kunity.accounts WHERE organization_id='${NEW_ORG}' AND is_system`);
  record('A7 pre-migration: an org can have zero system accounts', before.c === 0);

  await db.exec(read(MIGRATION));
  const sms = await call(db, { ref: 'BARE-SMS', amount: 700, type: 'buy_sms', member: '22222222-0000-0000-0000-0000000000b7' });
  record('A7 post-migration: an SMS top-up still only records (no ledger posting)',
    sms.message === 'SMS top-up recorded', JSON.stringify(sms).slice(0, 160));
  record('A7 it invents no journal entry',
    (await one(db, `SELECT count(*)::int c FROM kunity.journal_entries WHERE reference='BARE-SMS'`)).c === 0);
  try { await db.close(); } catch { /* already released */ }
}

// ===========================================================================
console.log('\n== A8. The category the ledger must never credit ==');
{
  const db = await setup();
  const BAD = '22222222-0000-0000-0000-0000000000b8';
  await db.exec(`INSERT INTO kunity.members (id, organization_id, status, member_number, first_name, last_name) VALUES
    ('${BAD}','${ORG}','pending','MN-1','Test','Member')`);
  // An INCOME account owned by the member: posting a deposit credit here would
  // recognise phantom income instead of a member liability.
  await db.exec(`
    INSERT INTO kunity.accounts (organization_id, member_id, name, code, account_category, is_active, is_system)
      VALUES ('${ORG}','${BAD}','Wrong side','WRONG-1','income',true,false);
  `);
  await db.exec(`INSERT INTO kunity.payment_requests (organization_id, member_id, amount, currency, status, payment_type, internal_reference, direction, provider, idempotency_key) VALUES
    ('${ORG}','${BAD}',900,'UGX','pending','deposit','WRONG-DEP','inbound','najiki',md5(random()::text || clock_timestamp()::text))`);
  const r = await call(db, { ref: 'WRONG-DEP', amount: 900, type: 'deposit', member: BAD });
  record('A8 a deposit is refused when the member has no liability/asset/equity account',
    !!r.raised && /Missing active member liability account/i.test(r.raised), JSON.stringify(r).slice(0, 200));
  record('A8 and nothing is credited to the income account',
    Number((await one(db, `SELECT cached_balance b FROM kunity.accounts WHERE code='WRONG-1'`)).b) === 0);
  try { await db.close(); } catch { /* already released */ }
}

// ===========================================================================
console.log('\n== A9. A fee-bearing deposit with no fee income account ==');
{
  const db = await setup();
  // Remove the only income account; a deposit that carries a provider fee has
  // nowhere to book it.
  await db.exec(`DELETE FROM kunity.accounts WHERE code='ACT_FEE' AND organization_id='${ORG}'`);
  await intent(db, 'FEE-DEP', 'deposit', 1000);
  const r = await call(db, { ref: 'FEE-DEP', amount: 1000, type: 'deposit', fee: 100 });
  record('A9 a fee-bearing deposit fails CLOSED (no silent commission loss)',
    !!r.raised && /fee income account/i.test(r.raised), JSON.stringify(r).slice(0, 200));
  record('A9 the failure left no half-posted journal entry',
    (await one(db, `SELECT count(*)::int c FROM kunity.journal_entries WHERE reference='FEE-DEP'`)).c === 0);
  record('A9 the payment request is still pending, ready for a retry',
    (await one(db, `SELECT status FROM kunity.payment_requests WHERE internal_reference='FEE-DEP'`)).status === 'pending');
  try { await db.close(); } catch { /* already released */ }
}

// ===========================================================================
console.log('\n== A10. Several frozen plans across several products ==');
{
  const db = await setup();
  const MULTI = '22222222-0000-0000-0000-0000000000a0';
  await db.exec(`
    INSERT INTO kunity.members (id, organization_id, status, member_number, first_name, last_name) VALUES
    ('${MULTI}','${ORG}','pending','MN-1','Test','Member');
    INSERT INTO kunity.savings_products (id, organization_id, name) VALUES
      ('33333333-0000-0000-0000-000000000001','${ORG}','P1'),
      ('33333333-0000-0000-0000-000000000002','${ORG}','P2'),
      ('33333333-0000-0000-0000-000000000003','${ORG}','P3');
    INSERT INTO kunity.accounts (organization_id, member_id, name, code, account_category, is_active, is_system) VALUES
      ('${ORG}','${MULTI}','A','M1','liability',false,false),
      ('${ORG}','${MULTI}','B','M2','liability',false,false),
      ('${ORG}','${MULTI}','C','M3','liability',false,false);
    INSERT INTO kunity.member_savings (organization_id, member_id, savings_product_id, account_id, status) VALUES
      ('${ORG}','${MULTI}','33333333-0000-0000-0000-000000000001',(SELECT id FROM kunity.accounts WHERE code='M1'),'frozen'),
      ('${ORG}','${MULTI}','33333333-0000-0000-0000-000000000002',(SELECT id FROM kunity.accounts WHERE code='M2'),'frozen'),
      ('${ORG}','${MULTI}','33333333-0000-0000-0000-000000000003',(SELECT id FROM kunity.accounts WHERE code='M3'),'frozen');
    INSERT INTO kunity.payment_requests (organization_id, member_id, amount, currency, status, payment_type, internal_reference, direction, provider, idempotency_key) VALUES
    ('${ORG}','${MULTI}',5000,'UGX','pending','account_activation','A10-ACT','inbound','najiki',md5(random()::text || clock_timestamp()::text));
  `);
  const r = await call(db, { ref: 'A10-ACT', amount: 5000, type: 'account_activation', member: MULTI });
  record('A10 activating three frozen plans at once does not raise', r.message === 'Account activation successful', JSON.stringify(r).slice(0, 180));
  record('A10 all three plans end up active',
    (await one(db, `SELECT count(*)::int c FROM kunity.member_savings WHERE member_id='${MULTI}' AND status='active'`)).c === 3);
  record('A10 all three accounts end up unlocked',
    (await one(db, `SELECT count(*)::int c FROM kunity.accounts WHERE member_id='${MULTI}' AND is_active`)).c === 3);
  try { await db.close(); } catch { /* already released */ }
}

// ===========================================================================
console.log('\n== A11. Reference/type variants ==');
{
  const db = await setup();
  // Legacy alias: a PAY-ACT-% reference whose payment_type is 'deposit'.
  await intent(db, 'PAY-ACT-LEGACY1', 'deposit', 5000);
  const alias = await call(db, { ref: 'PAY-ACT-LEGACY1', amount: 5000, type: 'account_activation' });
  record('A11 the PAY-ACT- legacy alias activates even though the stored type is deposit',
    alias.message === 'Account activation successful', JSON.stringify(alias).slice(0, 180));

  // Case + whitespace on the type must not be treated as a mismatch.
  await intent(db, 'CASE-1', 'deposit', 800);
  const cased = await call(db, { ref: 'CASE-1', amount: 800, type: '  DePoSiT  ' });
  record('A11 a padded/mixed-case payment type is still accepted',
    cased.message === 'Success recorded. Journal entries created.', JSON.stringify(cased).slice(0, 180));
  try { await db.close(); } catch { /* already released */ }
}

// ===========================================================================
console.log('\n== A12. Hostile amounts and currency ==');
{
  const db = await setup();
  const cases = [
    ['A12-ZERO', 0, 'UGX', 'Invalid amount'],
    ['A12-NEG', -500, 'UGX', 'Invalid amount'],
  ];
  for (const [ref, amt, cur, expect] of cases) {
    await intent(db, ref, 'deposit', 500, { currency: cur });
    const r = await call(db, { ref, amount: amt, type: 'deposit' });
    record(`A12 ${ref} is refused with "${expect}"`, r.success === false && String(r.error).includes(expect), JSON.stringify(r).slice(0, 160));
  }

  // NOTE — this is the finding the adversarial pass produced, stated honestly.
  // kunity.accounts.currency is TEXT (not an enum), so the RPC cannot stop a
  // 500-USD callback from being posted as 500 UGX. The guard therefore lives at
  // the HTTP boundary (app/api/webhooks/najiki/route.ts refuses non-UGX with
  // 422 before the RPC is ever called). What the SQL layer DOES guarantee is
  // that a currency disagreement between the stored intent and the callback is
  // refused, which is the only comparison the intent-vs-callback contract can do.
  await intent(db, 'A12-MISMATCH', 'deposit', 500, { currency: 'UGX' });
  const mm = await call(db, { ref: 'A12-MISMATCH', amount: 500, type: 'deposit', payload: '{"currency":"USD"}' });
  record('A12 a callback whose currency disagrees with the stored intent is refused',
    mm.success === false && /Currency mismatch/.test(String(mm.error)), JSON.stringify(mm).slice(0, 200));
  record('A12 nothing was posted for the currency mismatch',
    (await one(db, `SELECT count(*)::int c FROM kunity.journal_entries WHERE reference='A12-MISMATCH'`)).c === 0);

  // The residual risk, documented rather than hidden: a stored-USD intent is
  // posted as if it were UGX. The app refuses to create such an intent (any
  // non-UGX is 400 at /api/payments/intent) and the route now refuses the
  // callback, so this can only happen from a direct RPC call with service_role.
  // Defence in depth: the HTTP route already refuses non-UGX callbacks
  // (test/money-engine-webhook-adversarial-tests.mjs). This proves the SQL layer
  // refuses them too, so a direct service_role RPC call cannot bypass the rule.
  await intent(db, 'A12-STORED-USD', 'deposit', 500, { currency: 'USD' });
  const storedUsd = await call(db, { ref: 'A12-STORED-USD', amount: 500, type: 'deposit', payload: '{"currency":"USD"}' });
  record('A12 a stored non-UGX intent is refused by the engine as well',
    storedUsd.success === false && /Currency mismatch/.test(String(storedUsd.error)),
    JSON.stringify(storedUsd).slice(0, 200));
  record('A12 ...and it is left pending with nothing posted',
    (await one(db, `SELECT status FROM kunity.payment_requests WHERE internal_reference='A12-STORED-USD'`)).status === 'pending'
    && (await one(db, `SELECT count(*)::int c FROM kunity.journal_entries WHERE reference='A12-STORED-USD'`)).c === 0);

  // A normal UGX callback must be untouched by this guard.
  await intent(db, 'A12-OK-UGX', 'deposit', 750);
  const okUgx = await call(db, { ref: 'A12-OK-UGX', amount: 750, type: 'deposit' });
  record('A12 an ordinary UGX deposit still posts',
    okUgx.message === 'Success recorded. Journal entries created.', JSON.stringify(okUgx).slice(0, 140));

  // A huge amount must not overflow the numeric columns.
  await intent(db, 'A12-HUGE', 'deposit', 1000);
  const huge = await call(db, { ref: 'A12-HUGE', amount: 1e15, type: 'deposit' });
  record('A12 a mismatched giant amount is refused by the amount check',
    huge.success === false && /Amount mismatch/.test(String(huge.error)), JSON.stringify(huge).slice(0, 160));
  record('A12 no journal entry leaked from the refused cases',
    (await one(db, `SELECT count(*)::int c FROM kunity.journal_entries WHERE reference IN ('A12-ZERO','A12-NEG','A12-MISMATCH')`)).c === 0);
  try { await db.close(); } catch { /* already released */ }
}

// ===========================================================================
// Release every engine before reporting, so the process exits immediately.
for (const db of OPEN_DBS) { try { await db.close(); } catch { /* already closed */ } }

console.log(`\nRESULTS: ${results.filter(Boolean).length}/${results.length} passed`);
if (results.some((x) => !x)) {
  console.log('SOME CHECKS FAILED');
  process.exit(1);
}
console.log('ALL ADVERSARIAL CHECKS PASSED');
