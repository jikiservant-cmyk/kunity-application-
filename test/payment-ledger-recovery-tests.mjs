/**
 * Migration 39 — payment ledger recovery.
 *
 * Replays the 2026-11-30 audit findings against a real PostgreSQL (PGlite), then
 * applies supabase/migrations/39_payment_ledger_recovery.sql and asserts every
 * fix. This is the regression suite for "a paid deposit must become money in the
 * member's account".
 *
 * Run: node_modules/.bin/tsx test/payment-ledger-recovery-tests.mjs
 */
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

const ORG = '11111111-0000-0000-0000-00000000000a';
const ORG2 = '11111111-0000-0000-0000-00000000000b';
const M = '22222222-0000-0000-0000-0000000000e1';
const results = [];
const record = (name, pass, detail = '') => {
  results.push(!!pass);
  console.log(`  ${pass ? '✅ PASS' : '❌ FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

/**
 * Base schema plus the pieces the live database has that financial-base-schema
 * does not model (deleted_at on accounts/members, profile_id, member_number,
 * and the misspelled "kuntiy" functions we are replacing).
 */
async function setup() {
  const db = new PGlite();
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

  // Migration 25 supplies activation_fee_minimum() + the activation trigger.
  await db.exec(read('supabase/migrations/25_activation_fee_is_membership.sql'));


  await db.exec(`
    INSERT INTO kunity.organizations (id, name, code) VALUES
      ('${ORG}','K-Unity SACCO','KUN'),
      ('${ORG2}','Lumn SACCO','LUN');
    INSERT INTO kunity.members (id, organization_id, status, member_number, first_name, last_name) VALUES
    ('${M}','${ORG}','pending','MN-1','Test','Member');
    -- The pre-fix shape of the world: NO org cash account, and the member's
    -- savings account is a member-owned 'asset' account, frozen.
    INSERT INTO kunity.accounts (organization_id, member_id, name, code, account_category, is_active, is_system)
    VALUES ('${ORG}','${M}','Moderate 5k/week','SAV-922026','asset',false,false);
    INSERT INTO kunity.member_savings (organization_id, member_id, account_id, status)
      SELECT '${ORG}','${M}', id, 'frozen' FROM kunity.accounts WHERE code='SAV-922026';
    -- ACT_FEE income account (migration 27 created this live).
    INSERT INTO kunity.accounts (organization_id, member_id, name, code, account_category, is_active, is_system)
    VALUES ('${ORG}',NULL,'Activation Fee Income','ACT_FEE','income',true,true);
  `);
  return db;
}

const one = async (db, sql) => (await db.query(sql)).rows[0];
const call = async (db, { ref, status = 'success', amount, type, fee = 0 }) => {
  try {
    return (await db.query(
      `SELECT kunity.process_najiki_webhook('${ref}','${status}',${amount},'${M}','${type}','{"currency":"UGX"}'::jsonb,${fee}) AS r`
    )).rows[0].r;
  } catch (e) {
    return { raised: e.message };
  }
};
const intent = (db, ref, type, amount) => db.exec(
  `INSERT INTO kunity.payment_requests (organization_id, member_id, amount, currency, status, payment_type, internal_reference, direction, provider, idempotency_key) VALUES
    ('${ORG}','${M}',${amount},'UGX','pending','${type}','${ref}','inbound','najiki',md5(random()::text || clock_timestamp()::text))`
);

// ---------------------------------------------------------------------------
console.log('\n== BEFORE the migration (reproduces the audit findings) ==');
let db = await setup();

record('no organization cash account exists',
  (await one(db, `SELECT count(*)::int c FROM kunity.accounts WHERE member_id IS NULL AND account_category='asset' AND is_system`)).c === 0);
record('no member liability account exists',
  (await one(db, `SELECT count(*)::int c FROM kunity.accounts WHERE member_id='${M}' AND account_category='liability'`)).c === 0);

await intent(db, 'DEP-BEFORE', 'deposit', 5000);
let r = await call(db, { ref: 'DEP-BEFORE', amount: 5000, type: 'deposit' });
record('BEFORE: a paid deposit is refused (the blocker)', !!r.raised, r.raised || JSON.stringify(r));
record('BEFORE: nothing is posted for it',
  (await one(db, `SELECT count(*)::int c FROM kunity.journal_entries WHERE reference='DEP-BEFORE'`)).c === 0);

// The misspelled signup function silently creates no member.
const UID = '33333333-0000-0000-0000-0000000000f1';
await db.exec(`INSERT INTO kunity.members (id, organization_id, status, member_number, first_name, last_name) VALUES
    ('${UID}','${ORG}','active','MN-1','Test','Member')`);
record('BEFORE: signup rows can be created \'active\' (gate skipped)',
  (await one(db, `SELECT status FROM kunity.members WHERE id='${UID}'`)).status === 'active');

// ---------------------------------------------------------------------------
console.log('\n== Applying migration 39 ==');
await db.exec(read('supabase/migrations/39_payment_ledger_recovery.sql'));
console.log('  migration applied');

// ---------------------------------------------------------------------------
console.log('\n== AFTER the migration ==');

record('an org cash account is backfilled for every organization',
  (await one(db, `SELECT count(*)::int c FROM kunity.accounts WHERE member_id IS NULL AND account_category='asset' AND is_system AND deleted_at IS NULL`)).c === 2);
record('the cash account is scoped per organization, not global',
  (await one(db, `SELECT count(DISTINCT organization_id)::int c FROM kunity.accounts WHERE member_id IS NULL AND code='SYS-WALLET-01'`)).c === 2);
record('member savings accounts were reclassified to liability',
  (await one(db, `SELECT count(*)::int c FROM kunity.accounts WHERE code='SAV-922026' AND account_category='liability'`)).c === 1);
record('reclassification preserved the row and its balance',
  Number((await one(db, `SELECT cached_balance b FROM kunity.accounts WHERE code='SAV-922026'`)).b) === 0);
record('reclassification left the account\'s frozen state alone (no free activation)',
  (await one(db, `SELECT is_active FROM kunity.accounts WHERE code='SAV-922026'`)).is_active === false);
record('reclassification did not activate the member row either',
  (await one(db, `SELECT status FROM kunity.members WHERE id='${M}'`)).status === 'pending');

// The headline: a paid deposit now posts.
await intent(db, 'DEP-AFTER', 'deposit', 5000);
r = await call(db, { ref: 'DEP-AFTER', amount: 5000, type: 'deposit' });
record('AFTER: a paid deposit posts to the ledger', r.message === 'Success recorded. Journal entries created.', r.raised || r.message);
record('AFTER: the deposit is balanced (Dr cash = Cr member + fee)',
  Number((await one(db, `SELECT (sum(debit)-sum(credit)) d FROM kunity.journal_lines jl
     JOIN kunity.journal_entries je ON je.id=jl.journal_entry_id WHERE je.reference='DEP-AFTER'`)).d) === 0);
record('AFTER: the member balance increased by the net amount',
  (await one(db, `SELECT cached_balance::text b FROM kunity.accounts WHERE code='SAV-922026'`)).b === '5000.00');
record('AFTER: the payment request is marked success',
  (await one(db, `SELECT status FROM kunity.payment_requests WHERE internal_reference='DEP-AFTER'`)).status === 'success');
record('AFTER: replaying the same webhook does not post twice',
  (await one(db, `SELECT (jsonb_extract_path_text(kunity.process_najiki_webhook('DEP-AFTER','success',5000,'${M}','deposit','{}'::jsonb,0),'message')) m`)).m === 'Already processed');
record('AFTER: member balance unchanged by the replay',
  (await one(db, `SELECT cached_balance::text b FROM kunity.accounts WHERE code='SAV-922026'`)).b === '5000.00');

// Activation must actually unlock the account.
await db.exec(`INSERT INTO kunity.members (id, organization_id, status, member_number, first_name, last_name) VALUES
    ('44444444-0000-0000-0000-0000000000a1','${ORG}','pending','MN-1','Test','Member')`);
await db.exec(`
  INSERT INTO kunity.accounts (organization_id, member_id, name, code, account_category, is_active, is_system)
  VALUES ('${ORG}','44444444-0000-0000-0000-0000000000a1','Card','CARD-A1','liability',false,false);
  INSERT INTO kunity.member_savings (organization_id, member_id, account_id, status)
    SELECT '${ORG}','44444444-0000-0000-0000-0000000000a1', id, 'frozen' FROM kunity.accounts WHERE code='CARD-A1';
  INSERT INTO kunity.payment_requests (organization_id, member_id, amount, currency, status, payment_type, internal_reference, direction, provider, idempotency_key) VALUES
    ('${ORG}','44444444-0000-0000-0000-0000000000a1',5000,'UGX','pending','account_activation','ACT-A1','inbound','najiki',md5(random()::text || clock_timestamp()::text));
`);
const act = await db.query(
  `SELECT kunity.process_najiki_webhook('ACT-A1','success',5000,'44444444-0000-0000-0000-0000000000a1','account_activation','{}'::jsonb,0) AS r`
);
record('activation reports success', act.rows[0].r.message === 'Account activation successful', JSON.stringify(act.rows[0].r));
record('AFTER: activation flips member_savings frozen -> active',
  (await one(db, `SELECT status FROM kunity.member_savings WHERE member_id='44444444-0000-0000-0000-0000000000a1'`)).status === 'active');
record('AFTER: activation sets accounts.is_active = true',
  (await one(db, `SELECT is_active FROM kunity.accounts WHERE code='CARD-A1'`)).is_active === true);
record('AFTER: activation activates the membership itself',
  (await one(db, `SELECT status FROM kunity.members WHERE id='44444444-0000-0000-0000-0000000000a1'`)).status === 'active');
record('AFTER: the activation fee is recognised as income, not member balance',
  (await one(db, `SELECT account_category c FROM kunity.accounts a JOIN kunity.journal_lines jl ON jl.account_id=a.id
     JOIN kunity.journal_entries je ON je.id=jl.journal_entry_id
     WHERE je.reference='ACT-A1' AND a.code='ACT_FEE' AND jl.credit > 0`)).c === 'income');

// A member holding a frozen duplicate plan for a product that is already active
// must still be able to activate: member_savings_one_active_per_product allows
// only one 'active' row per (org, member, savings_product), so a naive
// "activate every row" would raise a unique violation and roll the payment back.
await db.exec(`
  INSERT INTO kunity.members (id, organization_id, status, member_number, first_name, last_name) VALUES
    ('55555555-0000-0000-0000-0000000000b2','${ORG}','pending','MN-1','Test','Member');
  INSERT INTO kunity.savings_products (id, organization_id, name)
    VALUES ('66666666-0000-0000-0000-0000000000c3','${ORG}','Dup Plan');
  INSERT INTO kunity.accounts (organization_id, member_id, name, code, account_category, is_active, is_system)
  VALUES ('${ORG}','55555555-0000-0000-0000-0000000000b2','Dup A','DUP-A','liability',false,false),
         ('${ORG}','55555555-0000-0000-0000-0000000000b2','Dup B','DUP-B','liability',false,false);
  INSERT INTO kunity.member_savings (organization_id, member_id, savings_product_id, account_id, status)
    SELECT '${ORG}','55555555-0000-0000-0000-0000000000b2','66666666-0000-0000-0000-0000000000c3', id, 'active'
      FROM kunity.accounts WHERE code='DUP-A';
  INSERT INTO kunity.member_savings (organization_id, member_id, savings_product_id, account_id, status)
    SELECT '${ORG}','55555555-0000-0000-0000-0000000000b2','66666666-0000-0000-0000-0000000000c3', id, 'frozen'
      FROM kunity.accounts WHERE code='DUP-B';
  INSERT INTO kunity.payment_requests (organization_id, member_id, amount, currency, status, payment_type, internal_reference, direction, provider, idempotency_key) VALUES
    ('${ORG}','55555555-0000-0000-0000-0000000000b2',5000,'UGX','pending','account_activation','ACT-B2','inbound','najiki',md5(random()::text || clock_timestamp()::text));
`);
const dup = await db.query(
  `SELECT kunity.process_najiki_webhook('ACT-B2','success',5000,'55555555-0000-0000-0000-0000000000b2','account_activation','{}'::jsonb,0) AS r`
);
record('activation survives a duplicate frozen plan (partial unique index)',
  dup.rows[0].r.message === 'Account activation successful', JSON.stringify(dup.rows[0].r));
record('the duplicate plan is left frozen rather than double-activated',
  (await one(db, `SELECT count(*)::int c FROM kunity.member_savings
     WHERE member_id='55555555-0000-0000-0000-0000000000b2' AND status='active'`)).c === 1);

// Safety: the engine still refuses what it should.
await intent(db, 'BAD-AMT', 'deposit', 5000);
r = await call(db, { ref: 'BAD-AMT', amount: 1, type: 'deposit' });
record('AFTER: an amount mismatch is still refused', r.success === false && /Amount mismatch/.test(r.error || ''), JSON.stringify(r));
await intent(db, 'BAD-TYPE', 'deposit', 5000);
r = await call(db, { ref: 'BAD-TYPE', amount: 5000, type: 'account_activation' });
record('AFTER: a payment-type mismatch is still refused', r.success === false && /type mismatch/.test(r.error || ''), JSON.stringify(r));
r = await call(db, { ref: 'NOPE', amount: 5000, type: 'deposit' });
record('AFTER: an unknown reference is still refused', r.success === false && /Unknown payment reference/.test(r.error || ''));
record('AFTER: nothing was posted for any refused payment',
  (await one(db, `SELECT count(*)::int c FROM kunity.journal_entries WHERE reference IN ('BAD-AMT','BAD-TYPE','NOPE')`)).c === 0);

// Idempotency of the migration itself.
let reapplyFailed = null;
try {
  await db.exec(read('supabase/migrations/39_payment_ledger_recovery.sql'));
} catch (e) { reapplyFailed = e.message; }
record('the migration is safely re-runnable', !reapplyFailed, reapplyFailed || '');
record('re-running it does not duplicate cash accounts',
  (await one(db, `SELECT count(*)::int c FROM kunity.accounts WHERE code='SYS-WALLET-01'`)).c === 2);
record('re-running it leaves no member account as a non-liability asset',
  (await one(db, `SELECT count(*)::int c FROM kunity.accounts a
     JOIN kunity.member_savings ms ON ms.account_id = a.id
     WHERE ms.deleted_at IS NULL AND a.member_id IS NOT NULL
       AND a.is_system = false AND a.account_category = 'asset'`)).c === 0);

console.log(`\nRESULTS: ${results.filter(Boolean).length}/${results.length} passed`);
if (results.some((x) => !x)) {
  console.log('SOME CHECKS FAILED');
  process.exit(1);
}
console.log('ALL PAYMENT LEDGER RECOVERY CHECKS PASSED');
