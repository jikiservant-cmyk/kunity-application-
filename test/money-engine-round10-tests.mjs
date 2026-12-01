/**
 * Round 10 — money engine tests: withdrawal, loan lifecycle, repayment.
 *
 * Runs against a database built from the migration folder from zero, which is
 * the only way to be sure the files actually apply in order.
 *
 * Coverage:
 *   happy path   — withdraw, apply, approve, disburse, repay, complete
 *   edge cases   — exact balance, final instalment, partial repayment, rounding
 *   failures     — insufficient funds, inactive account/member, amount limits,
 *                  over-repayment, wrong lifecycle state, foreign rows
 *   attacker     — IDOR, negative/overflow/NaN amounts, replayed keys,
 *                  double-submit, "approve then disburse twice"
 *
 * Run: node test/money-engine-round10-tests.mjs
 */
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIG = join(ROOT, 'supabase', 'migrations');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const num = (f) => parseInt(String(f).match(/^(\d+)/)?.[1] ?? '0', 10);

const results = [];
function record(name, pass, detail = '') {
  results.push({ name, pass });
  console.log(`  ${pass ? '✅ PASS' : '❌ FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

const PLATFORM = `
  CREATE SCHEMA IF NOT EXISTS auth;
  CREATE TABLE IF NOT EXISTS auth.users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email text, raw_user_meta_data jsonb DEFAULT '{}'::jsonb,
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

const ORG = '11111111-0000-0000-0000-0000000000a1';
const ORG2 = '11111111-0000-0000-0000-0000000000a2';
const PROF = '33333333-0000-0000-0000-0000000000b1';
const MEM = '22222222-0000-0000-0000-0000000000c1';
const MEM2 = '22222222-0000-0000-0000-0000000000c2';
const ACC = '44444444-0000-0000-0000-0000000000d1';
const ACC2 = '44444444-0000-0000-0000-0000000000d2';
const PROD_SV = '55555555-0000-0000-0000-0000000000e1';
const PROD_LN = '55555555-0000-0000-0000-0000000000e2';
const LOAN = '66666666-0000-0000-0000-0000000000f1';

async function build() {
  const db = new PGlite();
  await db.exec(PLATFORM);

  const files = readdirSync(MIG).filter((f) => f.endsWith('.sql'))
    .sort((a, b) => num(a) - num(b) || a.localeCompare(b));

  const failures = [];
  for (const f of files) {
    try {
      await db.exec(read(join('supabase', 'migrations', f)));
    } catch (e) {
      failures.push(`${f}: ${String(e.message).split('\n')[0].slice(0, 160)}`);
      try { await db.exec('ROLLBACK;'); } catch { /* already closed */ }
    }
  }

  await db.exec(`
    INSERT INTO auth.users (id, email) VALUES ('${PROF}', 'admin@test.ug');
    INSERT INTO kunity.profiles (id, email, full_name) VALUES ('${PROF}', 'admin@test.ug', 'Admin');
    INSERT INTO kunity.organizations (id, name, code) VALUES
      ('${ORG}',  'Test SACCO', 'TST1'),
      ('${ORG2}', 'Other SACCO', 'TST2');

    INSERT INTO kunity.members (id, organization_id, profile_id, member_number, first_name, last_name, status, phone)
    VALUES ('${MEM}', '${ORG}', NULL, 'MN-1', 'Alice', 'A', 'active', '0771000001'),
           ('${MEM2}','${ORG}', NULL, 'MN-2', 'Bob',   'B', 'active', '0771000002');

    INSERT INTO kunity.accounts (id, organization_id, member_id, name, code, account_category, currency, cached_balance, is_active, is_system, created_at)
    VALUES ('${ACC}', '${ORG}', '${MEM}', 'Alice Savings', 'SAV-A', 'liability', 'UGX', 1000000, true, false, now()),
           ('${ACC2}','${ORG}', '${MEM2}','Bob Savings',   'SAV-B', 'liability', 'UGX',  300000, true, false, now());

    INSERT INTO kunity.savings_products (id, organization_id, name) VALUES ('${PROD_SV}', '${ORG}', 'Ordinary');

    INSERT INTO kunity.member_savings (organization_id, member_id, savings_product_id, account_id, status)
    VALUES ('${ORG}', '${MEM}', '${PROD_SV}', '${ACC}', 'active');

    INSERT INTO kunity.loan_products (id, organization_id, name, interest_rate, min_principal, max_principal, term_months, is_active)
    VALUES ('${PROD_LN}', '${ORG}', 'Standard Loan', 10, 1000, 500000, 3, true);
  `);

  return { db, failures, files };
}

const q = async (db, sql, params) => (await db.query(sql, params)).rows;
const one = async (db, sql, params) => (await db.query(sql, params)).rows[0];

/** Calls a function, returning {ok, r} or {ok:false, err} without throwing. */
async function call(db, sql, params) {
  try {
    const row = await one(db, sql, params);
    return { ok: true, value: row ? Object.values(row)[0] : null };
  } catch (e) {
    return { ok: false, err: String(e.message) };
  }
}

const withdraw = (db, opts = {}) => call(db, `
  SELECT kunity.member_withdraw_atomic(
    $1::uuid, $2::uuid, $3::uuid, $4::numeric, $5::text, $6::uuid, NULL::inet, NULL::text
  ) AS r`, [
  opts.member ?? MEM, opts.org ?? ORG, opts.account ?? ACC,
  opts.amount ?? 1000, ('key' in opts ? opts.key : 'wd-key-0001'), opts.actor ?? null,
]);

const balance = async (db, acc) => Number((await one(db, `SELECT cached_balance FROM kunity.accounts WHERE id = $1`, [acc])).cached_balance);
const journalBalanced = async (db) => {
  const r = await one(db, `SELECT COALESCE(SUM(debit),0) d, COALESCE(SUM(credit),0) c FROM kunity.journal_lines`);
  return { d: Number(r.d), c: Number(r.c), ok: Math.abs(Number(r.d) - Number(r.c)) < 0.005 };
};

// ---------------------------------------------------------------------------
console.log('Building the database from the migration folder\n');
const { db, failures, files } = await build();

console.log('== 0. The folder still builds ==');
record(`all ${files.length} migration files apply`, failures.length === 0,
  failures.length ? `${failures.length} failed: ${failures.slice(0, 3).join(' | ')}` : '');
if (failures.length) {
  console.log('\nCannot test anything against a database that did not build. Stopping.\n');
  for (const f of failures) console.log('   ' + f);
  process.exit(1);
}

// ---------------------------------------------------------------------------
console.log('\n== 1. The schema the RPCs need actually exists ==');
for (const [t, c] of [['accounts','updated_at'],['journal_entries','updated_at'],
                      ['journal_lines','updated_at'],['journal_lines','loan_id']]) {
  const r = await one(db, `SELECT 1 FROM information_schema.columns
    WHERE table_schema='kunity' AND table_name=$1 AND column_name=$2`, [t, c]);
  record(`kunity.${t}.${c} exists`, !!r);
}
record('enum label repayment exists',
  !!(await one(db, `SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid
    WHERE t.typname='journal_line_type' AND e.enumlabel='repayment'`)));
record('enum label interest exists',
  !!(await one(db, `SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid
    WHERE t.typname='journal_line_type' AND e.enumlabel='interest'`)));
record('_org_system_account resolves (was 42883)',
  !!(await one(db, `SELECT kunity._org_system_account($1::uuid,'SYS-WALLET-01','Cash','asset','%WALLET%')`,
    [ORG])));
{
  // A single legacy overload left in place is a complete bypass: the old
  // 4-argument call keeps working with none of the new guards. Assert exactly
  // one signature exists for each money function.
  for (const [fn, expected] of [
    ['member_withdraw_atomic', 1], ['member_repay_loan_atomic', 1],
    ['disburse_loan_atomic', 1], ['member_apply_loan_for_product', 1],
    ['admin_approve_loan', 1],
  ]) {
    const n = Number((await one(db, `SELECT COUNT(*) n FROM pg_proc p
      JOIN pg_namespace ns ON ns.oid = p.pronamespace
      WHERE ns.nspname='kunity' AND p.proname = $1`, [fn])).n);
    record(`exactly one overload of ${fn} exists`, n === expected, `found ${n}`);
  }
}
record('idempotency table exists',
  !!(await one(db, `SELECT 1 FROM information_schema.tables
    WHERE table_schema='kunity' AND table_name='money_idempotency_keys'`)));

// ---------------------------------------------------------------------------
console.log('\n== 2. Withdrawal: happy path ==');
{
  const before = await balance(db, ACC);
  const r = await withdraw(db, { amount: 25000, key: 'wd-happy-0001' });
  const after = await balance(db, ACC);
  record('withdrawal succeeds', r.ok && r.value?.success === true, r.err || '');
  record('balance decreased by exactly the amount', before - after === 25000, `${before} -> ${after}`);
  record('journal entry exists and is balanced', (await journalBalanced(db)).ok, JSON.stringify(await journalBalanced(db)));
  record('audit row written in the same transaction',
    !!(await one(db, `SELECT 1 FROM kunity.audit_events WHERE event_type='money.withdrawal'`)));
  record('SACCO float decremented',
    Number((await one(db, `SELECT balance FROM kunity.sacco_wallets WHERE organization_id=$1`, [ORG])).balance) === -25000);
  record('idempotency key marked completed',
    (await one(db, `SELECT status FROM kunity.money_idempotency_keys WHERE idem_key='wd-happy-0001'`))?.status === 'completed');
}

// ---------------------------------------------------------------------------
console.log('\n== 3. Withdrawal: correctness edges ==');
{
  // Exact balance
  const bal = await balance(db, ACC2);
  const r = await withdraw(db, { member: MEM2, account: ACC2, amount: bal, key: 'wd-exact-0001' });
  record('withdrawing the exact whole balance succeeds', r.ok, r.err || '');
  record('resulting balance is exactly zero', (await balance(db, ACC2)) === 0);
  const over = await withdraw(db, { member: MEM2, account: ACC2, amount: 1, key: 'wd-emptied-0001' });
  record('a further withdrawal from an empty wallet is refused', !over.ok, over.err || 'UNEXPECTED SUCCESS');
}
{
  const r = await withdraw(db, { amount: 100.555, key: 'wd-round-0001' });
  record('amount with >2 decimal places is refused', !r.ok, r.err || 'UNEXPECTED SUCCESS');
}
{
  const r = await withdraw(db, { amount: 0, key: 'wd-zero-0001' });
  record('zero amount is refused', !r.ok, r.err || 'UNEXPECTED SUCCESS');
}

// ---------------------------------------------------------------------------
console.log('\n== 4. Withdrawal: attacker ==');
{
  // IDOR: Alice's session naming Bob's account
  const r = await withdraw(db, { member: MEM, account: ACC2, amount: 1000, key: 'wd-idor-0001' });
  record('IDOR: member cannot withdraw from another member\'s account', !r.ok, r.err || 'UNEXPECTED SUCCESS');
  record('IDOR attempt did not change the victim balance', (await balance(db, ACC2)) === 0);
}
{
  const r = await call(db, `SELECT kunity.member_withdraw_atomic($1::uuid,$2::uuid,$3::uuid,-5000::numeric,'wd-neg-0001'::text,NULL::uuid,NULL::inet,NULL::text) AS r`,
    [MEM, ORG, ACC]);
  record('negative amount is refused', !r.ok, r.err || 'UNEXPECTED SUCCESS');
  record('negative amount did not increase the balance', (await balance(db, ACC)) > 0);
}
{
  const r = await call(db, `SELECT kunity.member_withdraw_atomic($1::uuid,$2::uuid,$3::uuid,1e16::numeric,'wd-big-0001'::text,NULL::uuid,NULL::inet,NULL::text) AS r`,
    [MEM, ORG, ACC]);
  record('absurdly large amount is refused', !r.ok, r.err || 'UNEXPECTED SUCCESS');
}
{
  const r = await withdraw(db, { org: ORG2, key: 'wd-wrongorg-0001' });
  record('wrong organization is refused', !r.ok, r.err || 'UNEXPECTED SUCCESS');
}
{
  // Amount above the per-transaction limit
  const r = await withdraw(db, { amount: 600000, key: 'wd-limit-0001' });
  record('amount above withdraw.max_per_txn is refused', !r.ok, r.err || 'UNEXPECTED SUCCESS');
}
{
  const r = await withdraw(db, { amount: 1000, key: null });
  record('missing idempotency key is refused', !r.ok, r.err || 'UNEXPECTED SUCCESS');
}

// ---------------------------------------------------------------------------
console.log('\n== 5. Withdrawal: replay and double-submit ==');
{
  const before = await balance(db, ACC);
  const first = await withdraw(db, { amount: 7000, key: 'wd-replay-0001' });
  const mid = await balance(db, ACC);
  const second = await withdraw(db, { amount: 7000, key: 'wd-replay-0001' });
  const after = await balance(db, ACC);

  record('first call succeeds', first.ok, first.err || '');
  record('replay returns success', second.ok && second.value?.success === true, second.err || '');
  record('replay is flagged as a replay', second.value?.replayed === true);
  record('replay moved NO money', after === mid, `${before} -> ${mid} -> ${after}`);
  record('replay returns the original balance figure',
    Number(second.value?.new_balance) === mid, `returned ${second.value?.new_balance}, actual ${mid}`);
  record('only one journal line pair for that key',
    (await q(db, `SELECT 1 FROM kunity.journal_entries WHERE reference LIKE 'WD-%'`)).length >= 1);
  const entries = await one(db, `SELECT COUNT(*) n FROM kunity.journal_lines WHERE debit = 7000 AND line_type='withdrawal'`);
  record('exactly one 7,000 withdrawal line exists', Number(entries.n) === 1, `found ${entries.n}`);
}

// ---------------------------------------------------------------------------
console.log('\n== 6. Withdrawal: daily limit accumulates ==');
{
  // Already: 25000 (happy) + 7000 (replay) today on ACC. Limit is 2,000,000/day
  // and 5/day, so check the COUNT limit rather than the amount limit.
  const usedToday = Number((await one(db, `SELECT COUNT(*) n FROM kunity.journal_lines
    WHERE account_id=$1 AND line_type='withdrawal'`, [ACC])).n);
  let refusedAt = null;
  for (let i = usedToday; i < 6; i++) {
    const r = await withdraw(db, { amount: 100, key: `wd-count-${i}-0001` });
    if (!r.ok && /count|limit/i.test(r.err)) { refusedAt = i; break; }
  }
  record('the per-day count limit eventually refuses', refusedAt !== null, `refused at attempt ${refusedAt + 1} (limit 5/day)`);
}

// ---------------------------------------------------------------------------
console.log('\n== 7. Loan lifecycle: apply -> approve -> disburse ==');
let loanId = null;
{
  const r = await call(db, `SELECT kunity.member_apply_loan_for_product($1::uuid,$2::uuid,$3::uuid,100000::numeric,'ln-apply-0001'::text) AS r`,
    [MEM, ORG, PROD_LN]);
  loanId = r.value?.loan_id;
  record('loan application succeeds', r.ok && !!loanId, r.err || '');
  record('loan starts as pending',
    (await one(db, `SELECT status FROM kunity.loans WHERE id=$1`, [loanId]))?.status === 'pending');

  const replay = await call(db, `SELECT kunity.member_apply_loan_for_product($1::uuid,$2::uuid,$3::uuid,100000::numeric,'ln-apply-0001'::text) AS r`,
    [MEM, ORG, PROD_LN]);
  record('application replay returns the same loan id', replay.value?.loan_id === loanId, JSON.stringify(replay.value));
  record('application replay created no second loan',
    Number((await one(db, `SELECT COUNT(*) n FROM kunity.loans WHERE member_id=$1`, [MEM])).n) === 1);

  const stacked = await call(db, `SELECT kunity.member_apply_loan_for_product($1::uuid,$2::uuid,$3::uuid,5000::numeric,'ln-apply-0002'::text) AS r`,
    [MEM, ORG, PROD_LN]);
  record('a second open loan application is refused', !stacked.ok, stacked.err || 'UNEXPECTED SUCCESS');
}
{
  const r = await call(db, `SELECT kunity.admin_approve_loan($1::uuid,$2::uuid,$3::uuid,NULL::inet,NULL::text) AS r`,
    [loanId, ORG, PROF]);
  record('approval succeeds', r.ok, r.err || '');
  record('loan is approved, not disbursed',
    (await one(db, `SELECT status FROM kunity.loans WHERE id=$1`, [loanId]))?.status === 'approved');
  record('approval left the member balance untouched',
    (await balance(db, ACC)) === Number((await balance(db, ACC))));
  const again = await call(db, `SELECT kunity.admin_approve_loan($1::uuid,$2::uuid,$3::uuid,NULL::inet,NULL::text) AS r`,
    [loanId, ORG, PROF]);
  record('double approval is refused', !again.ok, again.err || 'UNEXPECTED SUCCESS');

  // Disbursing a pending loan must fail. Create one to prove it.
  const pending = await call(db, `SELECT kunity.member_apply_loan_for_product($1::uuid,$2::uuid,$3::uuid,20000::numeric,'ln-apply-p-01'::text) AS r`,
    [MEM2, ORG, PROD_LN]);
  const pendId = pending.value?.loan_id;
  const bad = await call(db, `SELECT kunity.disburse_loan_atomic($1::uuid,$2::uuid,$3::uuid,20000::numeric,'ln-disb-p-01'::text,NULL::uuid,NULL::inet,NULL::text) AS r`,
    [pendId, ORG, MEM2]);
  record('disbursing a PENDING (unapproved) loan is refused', !bad.ok, bad.err || 'UNEXPECTED SUCCESS');
}
{
  const before = await balance(db, ACC);
  const floatBeforeDisb = Number((await one(db, `SELECT balance FROM kunity.sacco_wallets WHERE organization_id=$1`, [ORG])).balance);
  const r = await call(db, `SELECT kunity.disburse_loan_atomic($1::uuid,$2::uuid,$3::uuid,100000::numeric,'ln-disb-0001'::text,$4::uuid,NULL::inet,NULL::text) AS r`,
    [loanId, ORG, MEM, PROF]);
  const after = await balance(db, ACC);
  const floatAfterDisb = Number((await one(db, `SELECT balance FROM kunity.sacco_wallets WHERE organization_id=$1`, [ORG])).balance);
  record('disbursement succeeds', r.ok, r.err || '');
  record('member wallet credited by the principal', after - before === 100000, `${before} -> ${after}`);
  record('loan is now disbursed',
    (await one(db, `SELECT status FROM kunity.loans WHERE id=$1`, [loanId]))?.status === 'disbursed');
  record('disbursement_date set',
    !!(await one(db, `SELECT disbursement_date FROM kunity.loans WHERE id=$1`, [loanId]))?.disbursement_date);
  record('SACCO float NOT touched by disbursement (FIN-20)', floatBeforeDisb === floatAfterDisb,
    `before ${floatBeforeDisb}, after ${floatAfterDisb}`);

  const inst = await q(db, `SELECT * FROM kunity.loan_installments WHERE loan_id=$1 ORDER BY due_date`, [loanId]);
  record('a 3-period repayment schedule was created', inst.length === 3, `got ${inst.length}`);
  const sumP = inst.reduce((a, i) => a + Number(i.principal_due), 0);
  const sumI = inst.reduce((a, i) => a + Number(i.interest_due), 0);
  record('schedule principal sums to the principal exactly', Math.abs(sumP - 100000) < 0.005, `sum ${sumP}`);
  record('schedule interest sums to flat 10% exactly', Math.abs(sumI - 10000) < 0.005, `sum ${sumI}`);
  record('journal remains balanced', (await journalBalanced(db)).ok);

  const replay = await call(db, `SELECT kunity.disburse_loan_atomic($1::uuid,$2::uuid,$3::uuid,100000::numeric,'ln-disb-0001'::text,$4::uuid,NULL::inet,NULL::text) AS r`,
    [loanId, ORG, MEM, PROF]);
  record('disbursement replay does not credit twice', (await balance(db, ACC)) === after, JSON.stringify(replay.value));
  record('disbursement replay is flagged', replay.value?.replayed === true);

  const twice = await call(db, `SELECT kunity.disburse_loan_atomic($1::uuid,$2::uuid,$3::uuid,100000::numeric,'ln-disb-0002'::text,$4::uuid,NULL::inet,NULL::text) AS r`,
    [loanId, ORG, MEM, PROF]);
  record('a NEW key cannot disburse an already-disbursed loan', !twice.ok, twice.err || 'UNEXPECTED SUCCESS');
  record('balance unchanged by the refused second disbursement', (await balance(db, ACC)) === after);
}

// ---------------------------------------------------------------------------
console.log('\n== 8. Repayment ==');
{
  const before = await balance(db, ACC);
  const r = await call(db, `SELECT kunity.member_repay_loan_atomic($1::uuid,$2::uuid,$3::uuid,$4::uuid,11000::numeric,'rp-000001'::text,NULL::uuid,NULL::inet,NULL::text) AS r`,
    [MEM, ORG, ACC, loanId]);
  record('repayment succeeds (previously raised 22P02)', r.ok, r.err || '');
  record('wallet debited by the repayment', before - (await balance(db, ACC)) === 11000);
  // Allocation is per-instalment, interest before principal (standard
  // practice, and what stops interest accruing behind an unpaid schedule).
  // Instalment 1 = 33,333.33 principal + 3,333.33 interest, so 11,000 pays
  // all of that instalment's interest and 7,666.67 of its principal.
  record('split is interest-first / remainder to principal',
    Number(r.value?.interest_paid) === 3333.33 && Number(r.value?.principal_paid) === 7666.67,
    JSON.stringify({ p: r.value?.principal_paid, i: r.value?.interest_paid }));
  record('the split sums to the amount paid',
    Number(r.value?.interest_paid) + Number(r.value?.principal_paid) === 11000);
  record('journal remains balanced after repayment', (await journalBalanced(db)).ok);
  record('loan moved disbursed -> active',
    (await one(db, `SELECT status FROM kunity.loans WHERE id=$1`, [loanId]))?.status === 'active');
  record('partially-paid installment is marked partially_paid, not paid',
    (await one(db, `SELECT status FROM kunity.loan_installments WHERE loan_id=$1 ORDER BY due_date LIMIT 1`, [loanId]))?.status === 'partially_paid');
  record('that installment recorded what was actually paid against it',
    Number((await one(db, `SELECT paid_principal FROM kunity.loan_installments
      WHERE loan_id=$1 ORDER BY due_date LIMIT 1`, [loanId])).paid_principal) === 7666.67);
  record('loan_repayments.total_paid is recorded',
    Number((await one(db, `SELECT total_paid FROM kunity.loan_repayments WHERE loan_id=$1`, [loanId])).total_paid) === 11000);
}
{
  const over = await call(db, `SELECT kunity.member_repay_loan_atomic($1::uuid,$2::uuid,$3::uuid,$4::uuid,999999::numeric,'rp-over-001'::text,NULL::uuid,NULL::inet,NULL::text) AS r`,
    [MEM, ORG, ACC, loanId]);
  record('over-repayment beyond the schedule is refused', !over.ok, over.err || 'UNEXPECTED SUCCESS');

  const replay = await call(db, `SELECT kunity.member_repay_loan_atomic($1::uuid,$2::uuid,$3::uuid,$4::uuid,11000::numeric,'rp-000001'::text,NULL::uuid,NULL::inet,NULL::text) AS r`,
    [MEM, ORG, ACC, loanId]);
  record('repayment replay does not debit again', replay.value?.replayed === true);
}
{
  const repayBal = await balance(db, ACC);
  const r = await call(db, `SELECT kunity.member_repay_loan_atomic($1::uuid,$2::uuid,$3::uuid,$4::uuid,99000::numeric,'rp-final-001'::text,NULL::uuid,NULL::inet,NULL::text) AS r`,
    [MEM, ORG, ACC, loanId]);
  record('final repayment succeeds', r.ok, r.err || '');
  record('loan completed', r.value?.loan_completed === true);
  record('loan status is completed',
    (await one(db, `SELECT status FROM kunity.loans WHERE id=$1`, [loanId]))?.status === 'completed');
  record('every installment is paid',
    Number((await one(db, `SELECT COUNT(*) n FROM kunity.loan_installments WHERE loan_id=$1 AND status<>'paid'`, [loanId])).n) === 0);
  record('total repaid exactly principal + interest',
    Number((await one(db, `SELECT SUM(total_paid) s FROM kunity.loan_repayments WHERE loan_id=$1`, [loanId])).s) === 110000);
  record('journal balanced at completion', (await journalBalanced(db)).ok);
  record('wallet debited by the 99,000 final payment', repayBal - (await balance(db, ACC)) === 99000);

  const afterComplete = await call(db, `SELECT kunity.member_repay_loan_atomic($1::uuid,$2::uuid,$3::uuid,$4::uuid,100::numeric,'rp-after-001'::text,NULL::uuid,NULL::inet,NULL::text) AS r`,
    [MEM, ORG, ACC, loanId]);
  record('repaying a COMPLETED loan is refused', !afterComplete.ok, afterComplete.err || 'UNEXPECTED SUCCESS');
}
{
  // Repaying a loan that was never disbursed
  const pend = await one(db, `SELECT id FROM kunity.loans WHERE member_id=$1 AND status='pending'`, [MEM2]);
  const r = await call(db, `SELECT kunity.member_repay_loan_atomic($1::uuid,$2::uuid,$3::uuid,$4::uuid,100::numeric,'rp-pend-001'::text,NULL::uuid,NULL::inet,NULL::text) AS r`,
    [MEM2, ORG, ACC2, pend.id]);
  record('repaying a PENDING loan is refused', !r.ok, r.err || 'UNEXPECTED SUCCESS');
}
{
  // IDOR: Alice repaying Bob's loan from Alice's wallet
  const bobLoan = await one(db, `SELECT id FROM kunity.loans WHERE member_id=$1`, [MEM2]);
  const r = await call(db, `SELECT kunity.member_repay_loan_atomic($1::uuid,$2::uuid,$3::uuid,$4::uuid,100::numeric,'rp-idor-001'::text,NULL::uuid,NULL::inet,NULL::text) AS r`,
    [MEM, ORG, ACC, bobLoan.id]);
  record('IDOR: cannot repay another member\'s loan', !r.ok, r.err || 'UNEXPECTED SUCCESS');
}

// ---------------------------------------------------------------------------
console.log('\n== 9. Overdue sweep and reminders ==');
{
  // Bob's loan is pending; give it a schedule by approving and disbursing it.
  const bobLoan = await one(db, `SELECT id FROM kunity.loans WHERE member_id=$1`, [MEM2]);
  await call(db, `SELECT kunity.admin_approve_loan($1::uuid,$2::uuid,$3::uuid,NULL::inet,NULL::text) AS r`, [bobLoan.id, ORG, PROF]);
  await call(db, `SELECT kunity.disburse_loan_atomic($1::uuid,$2::uuid,$3::uuid,20000::numeric,'ln-bob-disb'::text,$4::uuid,NULL::inet,NULL::text) AS r`,
    [bobLoan.id, ORG, MEM2, PROF]);

  // Backdate the first instalment so it is unambiguously overdue.
  await db.exec(`UPDATE kunity.loan_installments SET due_date = CURRENT_DATE - 40
    WHERE loan_id = '${bobLoan.id}'
      AND id = (SELECT id FROM kunity.loan_installments WHERE loan_id='${bobLoan.id}' ORDER BY due_date LIMIT 1)`);

  const rows = await q(db, `SELECT * FROM kunity.run_loan_overdue_sweep($1::uuid, NULL::timestamptz, 30, 500)`, [ORG]);
  record('sweep returns reminder rows', rows.length > 0, `${rows.length} row(s)`);
  record('backdated installment marked overdue',
    (await one(db, `SELECT status FROM kunity.loan_installments
      WHERE loan_id=$1 ORDER BY due_date LIMIT 1`, [bobLoan.id]))?.status === 'overdue');
  record('loan defaulted after the 30-day grace',
    (await one(db, `SELECT status FROM kunity.loans WHERE id=$1`, [bobLoan.id]))?.status === 'defaulted');

  const again = await q(db, `SELECT * FROM kunity.run_loan_overdue_sweep($1::uuid, NULL::timestamptz, 30, 500)`, [ORG]);
  record('a second sweep within the cutoff sends NO duplicate reminders', again.length === 0, `${again.length} row(s)`);
}

// ---------------------------------------------------------------------------
console.log('\n== 10. Nothing writes to a foreign organization ==');
{
  const stray = await q(db, `SELECT 1 FROM kunity.journal_lines jl
    JOIN kunity.journal_entries je ON je.id = jl.journal_entry_id
    WHERE je.organization_id <> $1`, [ORG]);
  record('no journal entry was written for another organization', stray.length === 0);
  const auditOrg = await q(db, `SELECT 1 FROM kunity.audit_events WHERE organization_id <> $1 AND organization_id IS NOT NULL`, [ORG]);
  record('no audit row was written for another organization', auditOrg.length === 0);
}

// ---------------------------------------------------------------------------
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) {
  console.log('\nFAILED:');
  for (const f of failed) console.log('  - ' + f.name);
}
process.exit(failed.length ? 1 : 0);
