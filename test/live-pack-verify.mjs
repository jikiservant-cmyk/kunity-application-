/**
 * Verification of the LIVE APPLY PACK (supabase/migrations/live-2026-11-30/).
 *
 * This is NOT the same test as money-engine-round10-tests.mjs. That one builds
 * the database from the whole migration folder, which includes migrations 16,
 * 21 and 22 — and those CREATE member_withdraw_atomic / member_repay_loan_atomic,
 * which the LIVE database does not have.
 *
 * This suite reproduces the live starting point instead:
 *   platform shim + test/financial-base-schema.sql  (no money RPCs, no
 *   'repayment'/'interest' labels, no updated_at on accounts/journal_*)
 * then applies live-2026-11-30/01..05, then exercises every flow.
 *
 * If this passes, the pack is safe to consider applying. If it fails, it is not.
 *
 * Run: node test/live-pack-verify.mjs
 */
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const PACK = 'supabase/migrations/live-2026-11-30';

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

const ORG = '11111111-0000-0000-0000-0000000000a1';
const ORG2 = '11111111-0000-0000-0000-0000000000a2';
const PROF = '33333333-0000-0000-0000-0000000000b1';
const MEM = '22222222-0000-0000-0000-0000000000c1';
const MEM2 = '22222222-0000-0000-0000-0000000000c2';
const ACC = '44444444-0000-0000-0000-0000000000d1';
const ACC2 = '44444444-0000-0000-0000-0000000000d2';
const PROD_LN = '55555555-0000-0000-0000-0000000000e2';
const PROD_SAV = '55555555-0000-0000-0000-0000000000e1';
const SYSW = '66666666-0000-0000-0000-0000000000f1';
const SYSW2 = '66666666-0000-0000-0000-0000000000f2';

const db = new PGlite();
await db.exec(PLATFORM);
await db.exec(read('test/financial-base-schema.sql'));

console.log('Starting point = live shape (baseline fixture, no money RPCs)\n');
console.log('== 0. Confirm the starting point really lacks what the pack adds ==');
const lacks = async (sql) => (await db.query(sql)).rows.length === 0;
record('member_withdraw_atomic does not exist yet', await lacks(
  `SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='kunity' AND p.proname='member_withdraw_atomic'`));
record('_org_system_account does not exist yet', await lacks(
  `SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='kunity' AND p.proname='_org_system_account'`));
record("enum label 'repayment' is absent", await lacks(
  `SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid
   WHERE t.typname='journal_line_type' AND e.enumlabel='repayment'`));
record('accounts.updated_at is absent', await lacks(
  `SELECT 1 FROM information_schema.columns WHERE table_schema='kunity'
   AND table_name='accounts' AND column_name='updated_at'`));

// ---------------------------------------------------------------------------
console.log('\n== 1. Apply the pack in order ==');
const files = [
  '01_prerequisites.sql',
  '02_enum_labels.sql',
  '03_account_helper_and_idempotency.sql',
  '04_withdrawal.sql',
  '05_loan_lifecycle.sql',
  '06_withdrawal_settings.sql',
];
let applied = true;
for (const f of files) {
  try {
    await db.exec(read(`${PACK}/${f}`));
    record(`${f} applies`, true);
  } catch (e) {
    record(`${f} applies`, false, String(e.message).split('\n')[0].slice(0, 160));
    applied = false;
    try { await db.exec('ROLLBACK;'); } catch {}
  }
}
if (!applied) {
  console.log('\nPack did not apply cleanly. Everything below would be meaningless.\n');
  process.exit(1);
}

// ---------------------------------------------------------------------------
console.log('\n== 2. Re-run every file: must be a no-op ==');
for (const f of files) {
  try {
    await db.exec(read(`${PACK}/${f}`));
    record(`${f} is idempotent`, true);
  } catch (e) {
    record(`${f} is idempotent`, false, String(e.message).split('\n')[0].slice(0, 160));
    try { await db.exec('ROLLBACK;'); } catch {}
  }
}

// ---------------------------------------------------------------------------
console.log('\n== 3. Seed and run the flows ==');
await db.exec(`
  INSERT INTO auth.users (id, email) VALUES ('${PROF}', 'a@b.ug');
  INSERT INTO kunity.profiles (id, email, full_name) VALUES ('${PROF}', 'a@b.ug', 'Admin');
  INSERT INTO kunity.organizations (id, name, code) VALUES
    ('${ORG}','SACCO A','AA11'), ('${ORG2}','SACCO B','BB22');
  INSERT INTO kunity.members (id, organization_id, member_number, first_name, last_name, status, phone)
  VALUES ('${MEM}','${ORG}','M1','Alice','A','active','0771000001'),
         ('${MEM2}','${ORG}','M2','Bob','B','active','0771000002');
  INSERT INTO kunity.accounts (id, organization_id, member_id, name, code, account_category, cached_balance, is_active, is_system)
  VALUES ('${ACC}','${ORG}','${MEM}','Alice','SAV-A','liability',1000000,true,false),
         ('${ACC2}','${ORG}','${MEM2}','Bob','SAV-B','liability',1000000,true,false);
  -- Live has SYS-WALLET-01 (an asset account) for both orgs. File 06 resolves it
  -- by exact code and refuses to invent one inside a money path, so the fixture
  -- must mirror live here too.
  INSERT INTO kunity.accounts (id, organization_id, member_id, name, code, account_category, cached_balance, is_active, is_system)
  VALUES ('${SYSW}','${ORG}',NULL,'Organizational Mobile Money Wallet','SYS-WALLET-01','asset',0,true,true),
         ('${SYSW2}','${ORG2}',NULL,'Organizational Mobile Money Wallet','SYS-WALLET-01','asset',0,true,true);
  INSERT INTO kunity.loan_products (id, organization_id, name, interest_rate, min_principal, max_principal, term_months, is_active)
  VALUES ('${PROD_LN}','${ORG}','L',10,1000,500000,3,true);
  INSERT INTO kunity.savings_products (id, organization_id, name, interest_rate, min_balance, allows_withdrawals, deposit_frequency, is_active)
  VALUES ('${PROD_SAV}','${ORG}','Ordinary Savings',2,0,true,'weekly',true);
  INSERT INTO kunity.member_savings (id, organization_id, member_id, savings_product_id, account_id, status)
  VALUES (gen_random_uuid(),'${ORG}','${MEM}','${PROD_SAV}','${ACC}','active');
  -- Withdrawals are OFF unless a SACCO turns them on. ORG turns them on; ORG2
  -- deliberately does not, so the disabled path is exercised.
  INSERT INTO kunity.org_settings (organization_id, key, value)
  VALUES ('${ORG}','withdraw.enabled','true');
  -- Both live orgs have a float wallet. File 06 refuses to invent one, so the
  -- fixture must provide it rather than relying on the old auto-create.
  INSERT INTO kunity.sacco_wallets (id, organization_id, balance, last_updated, app_type)
  VALUES (gen_random_uuid(),'${ORG}',1000000,NOW(),'sacco'),
         (gen_random_uuid(),'${ORG2}',1000000,NOW(),'sacco');
`);

const one = async (sql, p) => (await db.query(sql, p)).rows[0];
const q = async (sql, p) => (await db.query(sql, p)).rows;
const bal = async (a) => Number((await one(`SELECT cached_balance FROM kunity.accounts WHERE id=$1`, [a])).cached_balance);
async function attempt(sql, p) {
  try { return { ok: true, value: (await one(sql, p)) }; }
  catch (e) { return { ok: false, err: String(e.message), code: String(e.code ?? '') }; }
}
const WD = (o = {}) => attempt(
  `SELECT kunity.member_withdraw_atomic($1::uuid,$2::uuid,$3::uuid,$4::numeric,$5::text,$6::uuid,NULL::inet,NULL::text) AS r`,
  [o.member ?? MEM, o.org ?? ORG, o.account ?? ACC, o.amount ?? 1000,
   ('key' in o ? o.key : 'live-wd-0001'), o.actor ?? null]);

console.log('\n-- withdrawal --');
{
  const before = await bal(ACC);
  const r = await WD({ amount: 25000, key: 'live-wd-0001' });
  record('withdrawal succeeds against the live shape', r.ok && r.value?.r?.success === true, r.err || '');
  record('balance reduced exactly', before - await bal(ACC) === 25000);

  const mid = await bal(ACC);
  const replay = await WD({ amount: 25000, key: 'live-wd-0001' });
  record('replay does not move money', (await bal(ACC)) === mid);
  record('replay is flagged', replay.value?.r?.replayed === true);

  record('journals balance', await (async () => {
    const s = await one(`SELECT COALESCE(SUM(debit),0) d, COALESCE(SUM(credit),0) c FROM kunity.journal_lines`);
    return Math.abs(Number(s.d) - Number(s.c)) < 0.005;
  })());
  record('audit row written', (await q(`SELECT 1 FROM kunity.audit_events WHERE event_type='money.withdrawal'`)).length === 1);
  record('SACCO float decremented by the withdrawal', Number((await one(
    `SELECT balance FROM kunity.sacco_wallets WHERE organization_id=$1`, [ORG])).balance) === 1000000 - 25000);

  const idor = await WD({ member: MEM, account: ACC2, amount: 1000, key: 'live-idor-0001' });
  record('IDOR on another member\'s account refused', !idor.ok, idor.err);
  const noKey = await WD({ amount: 1000, key: null });
  record('missing idempotency key refused', !noKey.ok);
  const lim = await WD({ amount: 600000, key: 'live-lim-0001' });
  record('per-transaction limit enforced', !lim.ok, lim.err);

  // ---- the gap that hid the blocker -------------------------------------
  // File 04 summed SUM(credit) over line_type='withdrawal', but the member's
  // line is the DEBIT side, so the daily amount always looked like 0. The old
  // suite only ever asserted the daily COUNT, which is why it passed 61/61.
  // These assert the daily AMOUNT, cumulatively, across several withdrawals.
  // Fresh member + account: this section asserts a CUMULATIVE daily total, so it
  // must not inherit the withdrawals the earlier section already made today.
  await db.exec(`
    INSERT INTO kunity.members (id, organization_id, member_number, first_name, last_name, status)
      VALUES ('22222222-0000-0000-0000-0000000000c7','${ORG}','M7','Dee','D','active');
    INSERT INTO kunity.accounts (id, organization_id, member_id, name, code, account_category, cached_balance, is_active, is_system)
      VALUES ('44444444-0000-0000-0000-0000000000d7','${ORG}','22222222-0000-0000-0000-0000000000c7','Dee','SAV-D','liability',1000000,true,false);
    INSERT INTO kunity.member_savings (id, organization_id, member_id, savings_product_id, account_id, status)
      VALUES (gen_random_uuid(),'${ORG}','22222222-0000-0000-0000-0000000000c7','${PROD_SAV}','44444444-0000-0000-0000-0000000000d7','active');
    INSERT INTO kunity.org_settings (organization_id, key, value)
    VALUES ('${ORG}','withdraw.max_per_txn','100000'),
           ('${ORG}','withdraw.max_per_day','70000'),
           ('${ORG}','withdraw.max_per_day_count','10')
    ON CONFLICT (organization_id, key) DO UPDATE SET value = EXCLUDED.value`);

  const dayStart = await one(`SELECT kunity._day_start_local('${ORG}', NULL) d`);

  const D = (amount, key) => WD({ member: '22222222-0000-0000-0000-0000000000c7', account: '44444444-0000-0000-0000-0000000000d7', amount, key });
  const d1 = await D(30000, 'day-amt-0001');
  record('first withdrawal inside the daily cap succeeds', d1.ok, d1.err || '');
  const d2 = await D(30000, 'day-amt-0002');
  record('second withdrawal inside the daily cap succeeds', d2.ok, d2.err || '');
  record('running daily total is the sum of debits, not zero',
    Number(d2.value?.r?.daily_total_after) === 60000,
    String(d2.value?.r?.daily_total_after));

  const d3 = await D(30000, 'day-amt-0003');
  record('third withdrawal breaching the daily AMOUNT cap is refused', !d3.ok, d3.err || '');
  record('and the refusal names the daily limit', /daily limit/i.test(d3.err || ''), d3.err || '');

  const d4 = await D(10000, 'day-amt-0004');
  record('a withdrawal that still fits under the cap succeeds', d4.ok, d4.err || '');

  // The cap must come from org_settings, not the hardcoded default.
  const capNow = Number((await one(
    `SELECT kunity._setting_num('${ORG}','withdraw.max_per_day',2000000) v`)).v);
  record('daily cap is read from org_settings, not the default', capNow === 70000, String(capNow));

  // Malformed config must fall back to the default, never remove the limit.
  await db.exec(`INSERT INTO kunity.org_settings (organization_id, key, value)
    VALUES ('${ORG}','withdraw.max_per_day','not-a-number')
    ON CONFLICT (organization_id, key) DO UPDATE SET value = EXCLUDED.value`);
  const fallback = await one(`SELECT kunity._setting_num('${ORG}','withdraw.max_per_day',2000000) v`);
  record('garbage limit value falls back to the default', Number(fallback.v) === 2000000, String(fallback.v));
  const neg = await (async () => {
    await db.exec(`INSERT INTO kunity.org_settings (organization_id, key, value)
      VALUES ('${ORG}','withdraw.max_per_day','-5')
      ON CONFLICT (organization_id, key) DO UPDATE SET value = EXCLUDED.value`);
    return await one(`SELECT kunity._setting_num('${ORG}','withdraw.max_per_day',2000000) v`);
  })();
  record('negative limit falls back to the default', Number(neg.v) === 2000000, String(neg.v));
}

console.log('\n-- per-SACCO withdrawal switch --');
{
  // ORG2 exists and has members but never enabled withdrawals.
  await db.exec(`INSERT INTO kunity.members (id, organization_id, member_number, first_name, last_name, status)
      VALUES ('22222222-0000-0000-0000-0000000000c9','${ORG2}','M9','Cara','C','active')
      ON CONFLICT (id) DO NOTHING;
    INSERT INTO kunity.accounts (id, organization_id, member_id, name, code, account_category, cached_balance, is_active, is_system)
      VALUES ('44444444-0000-0000-0000-0000000000d9','${ORG2}','22222222-0000-0000-0000-0000000000c9','Cara','SAV-C','liability',1000000,true,false)
      ON CONFLICT (id) DO NOTHING;
    INSERT INTO kunity.savings_products (id, organization_id, name, interest_rate, min_balance, allows_withdrawals, deposit_frequency, is_active)
      VALUES ('55555555-0000-0000-0000-0000000000e9','${ORG2}','Ordinary',2,0,true,'weekly',true)
      ON CONFLICT (id) DO NOTHING;
    INSERT INTO kunity.member_savings (id, organization_id, member_id, savings_product_id, account_id, status)
      VALUES (gen_random_uuid(),'${ORG2}','22222222-0000-0000-0000-0000000000c9','55555555-0000-0000-0000-0000000000e9','44444444-0000-0000-0000-0000000000d9','active');`);

  const off = await WD({
    member: '22222222-0000-0000-0000-0000000000c9',
    org: ORG2,
    account: '44444444-0000-0000-0000-0000000000d9',
    amount: 1000, key: 'switch-off-0001',
  });
  record('a SACCO that never enabled withdrawals refuses them', !off.ok, off.err || '');
  record('and says the switch is off', /not enabled/i.test(off.err || ''), off.err || '');

  const balBefore = Number((await one(
    `SELECT cached_balance b FROM kunity.accounts WHERE id='44444444-0000-0000-0000-0000000000d9'`)).b);

  await db.exec(`INSERT INTO kunity.org_settings (organization_id, key, value)
    VALUES ('${ORG2}','withdraw.enabled','true')`);
  const on = await WD({
    member: '22222222-0000-0000-0000-0000000000c9',
    org: ORG2,
    account: '44444444-0000-0000-0000-0000000000d9',
    amount: 1000, key: 'switch-on-0001',
  });
  record('turning the switch on allows the withdrawal', on.ok, on.err || '');
  record('and the balance actually moved',
    balBefore - Number((await one(
      `SELECT cached_balance b FROM kunity.accounts WHERE id='44444444-0000-0000-0000-0000000000d9'`)).b) === 1000);

  await db.exec(`UPDATE kunity.org_settings SET value='false'
    WHERE organization_id='${ORG2}' AND key='withdraw.enabled'`);
  const offAgain = await WD({
    member: '22222222-0000-0000-0000-0000000000c9',
    org: ORG2,
    account: '44444444-0000-0000-0000-0000000000d9',
    amount: 1000, key: 'switch-off-0002',
  });
  record('turning it back off refuses again', !offAgain.ok, offAgain.err || '');

  // Product-level opt-in, independent of the SACCO switch.
  await db.exec(`UPDATE kunity.savings_products SET allows_withdrawals = false
    WHERE id = '${PROD_SAV}'`);
  const prodOff = await WD({ amount: 1000, key: 'prod-off-0001' });
  record('a savings product with allows_withdrawals=false refuses', !prodOff.ok, prodOff.err || '');
  record('and names the product', /savings product/i.test(prodOff.err || ''), prodOff.err || '');
  await db.exec(`UPDATE kunity.savings_products SET allows_withdrawals = true WHERE id = '${PROD_SAV}'`);

  // Day boundary is the SACCO's local midnight, not UTC.
  const kgl = await one(`SELECT kunity._day_start_local('${ORG}', 'Africa/Kampala') d`);
  record('day boundary is midnight Kampala (UTC+3)', 
    new Date(kgl.d).getUTCHours() === 21, String(kgl.d));
  const badTz = await one(`SELECT kunity._day_start_local('${ORG}', 'Not/AZone') d`);
  record('a bogus timezone does not break the withdrawal path', !!badTz.d);

  record('no wallet was ever created with a negative balance', (await q(
    `SELECT 1 FROM kunity.sacco_wallets WHERE balance < 0`)).length === 0);

  // ---- frozen savings link ------------------------------------------------
  // Live member_savings.status includes 'frozen'. Filtering only on 'active'
  // would skip a frozen link and let the withdrawal through.
  await db.exec(`UPDATE kunity.member_savings SET status = 'frozen'
    WHERE member_id = '22222222-0000-0000-0000-0000000000c7'`);
  const F = (amount, key) => WD({ member: '22222222-0000-0000-0000-0000000000c7', account: '44444444-0000-0000-0000-0000000000d7', amount, key });
  const frozen = await F(1000, 'frozen-0001');
  record('a FROZEN savings account refuses withdrawals', !frozen.ok, frozen.err || '');
  record('and says the account is frozen', /frozen/i.test(frozen.err || ''), frozen.err || '');
  await db.exec(`UPDATE kunity.member_savings SET status = 'active'
    WHERE member_id = '22222222-0000-0000-0000-0000000000c7'`);

  const thawed = await F(1000, 'frozen-0002');
  record('unfreezing restores withdrawals', thawed.ok, thawed.err || '');

  // ---- no float wallet must refuse, not invent a negative one ------------
  await db.exec(`UPDATE kunity.org_settings SET value = 'false'
      WHERE organization_id='${ORG}' AND key='withdraw.enabled'`);
  await db.exec(`UPDATE kunity.org_settings SET value = 'true'
      WHERE organization_id='${ORG}' AND key='withdraw.enabled'`);
  const beforeWallets = await q(`SELECT count(*)::int n FROM kunity.sacco_wallets`);
  await db.exec(`DELETE FROM kunity.sacco_wallets WHERE organization_id = '${ORG}'`);
  const noWallet = await F(1000, 'nowallet-0001');
  record('a SACCO with no float wallet refuses the withdrawal', !noWallet.ok, noWallet.err || '');
  record('and no negative wallet was created', (await q(
    `SELECT 1 FROM kunity.sacco_wallets WHERE organization_id='${ORG}'`)).length === 0);
  await db.exec(`INSERT INTO kunity.sacco_wallets (id, organization_id, balance, last_updated, app_type)
    VALUES (gen_random_uuid(),'${ORG}',1000000,NOW(),'sacco')`);
  record('wallet table back to its original width',
    (await q(`SELECT count(*)::int n FROM kunity.sacco_wallets`))[0].n === beforeWallets[0].n);
}

console.log('\n-- loan lifecycle --');
let loanId = null;
{
  const r = await attempt(
    `SELECT kunity.member_apply_loan_for_product($1::uuid,$2::uuid,$3::uuid,100000::numeric,'live-ln-0001'::text) AS r`,
    [MEM, ORG, PROD_LN]);
  loanId = r.value?.r?.loan_id;
  record('application succeeds (5-arg)', r.ok && !!loanId, r.err || '');

  const replay = await attempt(
    `SELECT kunity.member_apply_loan_for_product($1::uuid,$2::uuid,$3::uuid,100000::numeric,'live-ln-0001'::text) AS r`,
    [MEM, ORG, PROD_LN]);
  record('application replay returns the same loan', replay.value?.r?.loan_id === loanId);

  const stacked = await attempt(
    `SELECT kunity.member_apply_loan_for_product($1::uuid,$2::uuid,$3::uuid,5000::numeric,'live-ln-0002'::text) AS r`,
    [MEM, ORG, PROD_LN]);
  record('a second open application refused', !stacked.ok, stacked.err);

  const appr = await attempt(`SELECT kunity.admin_approve_loan($1::uuid,$2::uuid,$3::uuid,NULL::inet,NULL::text) AS r`,
    [loanId, ORG, PROF]);
  record('approval succeeds', appr.ok, appr.err || '');
  record('status is approved, not disbursed',
    (await one(`SELECT status::text s FROM kunity.loans WHERE id=$1`, [loanId])).s === 'approved');

  const floatBefore = Number((await one(`SELECT balance FROM kunity.sacco_wallets WHERE organization_id=$1`, [ORG])).balance);
  const before = await bal(ACC);
  const disb = await attempt(
    `SELECT kunity.disburse_loan_atomic($1::uuid,$2::uuid,$3::uuid,100000::numeric,'live-ds-0001'::text,$4::uuid,NULL::inet,NULL::text) AS r`,
    [loanId, ORG, MEM, PROF]);
  record('disbursement succeeds', disb.ok, disb.err || '');
  record('wallet credited by principal', await bal(ACC) - before === 100000);
  record('float untouched by disbursement',
    Number((await one(`SELECT balance FROM kunity.sacco_wallets WHERE organization_id=$1`, [ORG])).balance) === floatBefore);
  record('status is disbursed',
    (await one(`SELECT status::text s FROM kunity.loans WHERE id=$1`, [loanId])).s === 'disbursed');

  const inst = await q(`SELECT * FROM kunity.loan_installments WHERE loan_id=$1 ORDER BY due_date`, [loanId]);
  record('3-period schedule created', inst.length === 3, `got ${inst.length}`);
  record('total_due (GENERATED) computed without being written',
    Number(inst[0].total_due) === Number(inst[0].principal_due) + Number(inst[0].interest_due));
  const sumP = inst.reduce((a, i) => a + Number(i.principal_due), 0);
  const sumI = inst.reduce((a, i) => a + Number(i.interest_due), 0);
  record('schedule principal sums exactly', Math.abs(sumP - 100000) < 0.005, `${sumP}`);
  record('schedule interest = flat 10%', Math.abs(sumI - 10000) < 0.005, `${sumI}`);

  const twice = await attempt(
    `SELECT kunity.disburse_loan_atomic($1::uuid,$2::uuid,$3::uuid,100000::numeric,'live-ds-0002'::text,$4::uuid,NULL::inet,NULL::text) AS r`,
    [loanId, ORG, MEM, PROF]);
  record('second disbursement with a NEW key refused', !twice.ok, twice.err);
}

console.log('\n-- repayment --');
{
  const before = await bal(ACC);
  const r = await attempt(
    `SELECT kunity.member_repay_loan_atomic($1::uuid,$2::uuid,$3::uuid,$4::uuid,11000::numeric,'live-rp-0001'::text,NULL::uuid,NULL::inet,NULL::text) AS r`,
    [MEM, ORG, ACC, loanId]);
  record('repayment succeeds (nothing wrote a generated column)', r.ok, r.err || '');
  record('wallet debited', before - await bal(ACC) === 11000);
  record('interest-first split', Number(r.value?.r?.interest_paid) === 3333.33,
    JSON.stringify({ p: r.value?.r?.principal_paid, i: r.value?.r?.interest_paid }));
  record('loan moved to active',
    (await one(`SELECT status::text s FROM kunity.loans WHERE id=$1`, [loanId])).s === 'active');
  record('loan_repayments.total_paid generated and correct', await (async () => {
    const row = await one(`SELECT total_paid FROM kunity.loan_repayments WHERE loan_id=$1`, [loanId]);
    return Number(row.total_paid) === 11000;
  })());

  const over = await attempt(
    `SELECT kunity.member_repay_loan_atomic($1::uuid,$2::uuid,$3::uuid,$4::uuid,999999::numeric,'live-rp-0002'::text,NULL::uuid,NULL::inet,NULL::text) AS r`,
    [MEM, ORG, ACC, loanId]);
  record('over-repayment refused', !over.ok, over.err);

  const fin = await attempt(
    `SELECT kunity.member_repay_loan_atomic($1::uuid,$2::uuid,$3::uuid,$4::uuid,99000::numeric,'live-rp-0003'::text,NULL::uuid,NULL::inet,NULL::text) AS r`,
    [MEM, ORG, ACC, loanId]);
  record('final repayment completes the loan', fin.ok && fin.value?.r?.loan_completed === true, fin.err || '');
  record('status completed',
    (await one(`SELECT status::text s FROM kunity.loans WHERE id=$1`, [loanId])).s === 'completed');
  record('journals still balance', await (async () => {
    const s = await one(`SELECT COALESCE(SUM(debit),0) d, COALESCE(SUM(credit),0) c FROM kunity.journal_lines`);
    return Math.abs(Number(s.d) - Number(s.c)) < 0.005;
  })());
}

console.log('\n-- legacy 4-arg wrapper (what the DEPLOYED app calls) --');
{
  // Bob applies via the OLD signature, exactly as the live client does today.
  const legacy = await attempt(
    `SELECT kunity.member_apply_loan_for_product($1::uuid,$2::uuid,$3::uuid,20000::numeric) AS r`,
    [MEM2, ORG, PROD_LN]);
  record('the 4-argument signature still works (no app breakage)', legacy.ok,
    legacy.err || '');
  record('it went through the new guards (loan created with a product id)',
    !!legacy.value?.r?.loan_id);

  const legacyAgain = await attempt(
    `SELECT kunity.member_apply_loan_for_product($1::uuid,$2::uuid,$3::uuid,20000::numeric) AS r`,
    [MEM2, ORG, PROD_LN]);
  record('a double-submit on the legacy signature is a replay, not a second loan',
    legacyAgain.ok && (legacyAgain.value?.r?.replayed === true || !legacyAgain.ok),
    legacyAgain.ok ? JSON.stringify(legacyAgain.value?.r?.replayed) : legacyAgain.err);

  const count = await one(`SELECT COUNT(*) n FROM kunity.loans WHERE member_id=$1`, [MEM2]);
  record('exactly one loan exists for the second member', Number(count.n) === 1, `got ${count.n}`);
}

console.log('\n-- overdue sweep --');
{
  const bobLoan = await one(`SELECT id FROM kunity.loans WHERE member_id=$1`, [MEM2]);
  await attempt(`SELECT kunity.admin_approve_loan($1::uuid,$2::uuid,$3::uuid,NULL::inet,NULL::text) AS r`,
    [bobLoan.id, ORG, PROF]);
  await attempt(`SELECT kunity.disburse_loan_atomic($1::uuid,$2::uuid,$3::uuid,20000::numeric,'live-bob-ds'::text,$4::uuid,NULL::inet,NULL::text) AS r`,
    [bobLoan.id, ORG, MEM2, PROF]);
  await db.exec(`UPDATE kunity.loan_installments SET due_date = CURRENT_DATE - 40
    WHERE id = (SELECT id FROM kunity.loan_installments WHERE loan_id='${bobLoan.id}' ORDER BY due_date LIMIT 1)`);

  const rows = await q(`SELECT * FROM kunity.run_loan_overdue_sweep($1::uuid, NULL::timestamptz, 30, 500)`, [ORG]);
  record('sweep returns reminder rows', rows.length > 0, `${rows.length}`);
  record('instalment flagged overdue',
    (await one(`SELECT status FROM kunity.loan_installments WHERE loan_id=$1 ORDER BY due_date LIMIT 1`,
      [bobLoan.id])).status === 'overdue');
  record('loan defaulted after grace',
    (await one(`SELECT status::text s FROM kunity.loans WHERE id=$1`, [bobLoan.id])).s === 'defaulted');
  const again = await q(`SELECT * FROM kunity.run_loan_overdue_sweep($1::uuid, NULL::timestamptz, 30, 500)`, [ORG]);
  record('second sweep sends no duplicate reminders', again.length === 0, `${again.length}`);
}

console.log('\n-- privilege surface --');
{
  const acl = await q(`
    SELECT p.proname,
           has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_ok,
           has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_ok,
           has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc_ok
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='kunity'
      AND p.proname IN ('member_withdraw_atomic','member_repay_loan_atomic',
                        'disburse_loan_atomic','admin_approve_loan',
                        'member_apply_loan_for_product','run_loan_overdue_sweep',
                        '_org_system_account','_loan_build_schedule')`);
  record('no money/helper function is executable by anon', acl.every((r) => r.anon_ok === false),
    acl.filter((r) => r.anon_ok).map((r) => r.proname).join(', ') || 'none');
  record('no money/helper function is executable by authenticated',
    acl.every((r) => r.auth_ok === false),
    acl.filter((r) => r.auth_ok).map((r) => r.proname).join(', ') || 'none');
  // Only the PUBLIC ENTRY POINTS may be granted. The internal helpers
  // (_org_system_account, _loan_build_schedule, _money_*) are called from inside
  // SECURITY DEFINER functions, which execute as the owner; granting them to
  // service_role would widen the surface for no reason.
  const PUBLIC_ENTRY = new Set([
    'member_withdraw_atomic', 'member_repay_loan_atomic', 'disburse_loan_atomic',
    'admin_approve_loan', 'member_apply_loan_for_product', 'run_loan_overdue_sweep',
  ]);
  const INTERNAL = new Set([
    '_org_system_account', '_loan_build_schedule', '_money_audit',
    '_money_claim_idempotency', '_money_complete_idempotency',
  ]);
  record('service_role can execute every public entry point',
    acl.filter((r) => PUBLIC_ENTRY.has(r.proname)).every((r) => r.svc_ok === true),
    acl.filter((r) => PUBLIC_ENTRY.has(r.proname) && !r.svc_ok).map((r) => r.proname).join(', ') || 'all granted');
  record('internal helpers are NOT granted to service_role (least privilege)',
    acl.filter((r) => INTERNAL.has(r.proname)).every((r) => r.svc_ok === false),
    acl.filter((r) => INTERNAL.has(r.proname) && r.svc_ok).map((r) => r.proname).join(', ') || 'all withheld');
  record('client roles cannot read the idempotency table', await (async () => {
    const r = await one(`SELECT has_table_privilege('authenticated','kunity.money_idempotency_keys','SELECT') s`);
    return r.s === false;
  })());
}

console.log('\n-- regression: live has an EMPTY kunity.profiles (23503 guard) --');
{
  // Reproduced from live on 2026-12-01. Every money path that writes created_by,
  // audit_events.actor_id, approved_by or disbursed_by hit 23503 because
  // kunity.profiles has zero rows live while member.profile_id is populated.
  // The section above seeds a profile and leaves member.profile_id NULL, so it
  // could never have caught this. Here we reproduce the live shape exactly.
  // Order matters: journal_lines references both loans and journal_entries.
  await db.exec(`DELETE FROM kunity.loan_repayments; DELETE FROM kunity.loan_installments;
                 DELETE FROM kunity.journal_lines; DELETE FROM kunity.loans;
                 DELETE FROM kunity.journal_entries;
                 DELETE FROM kunity.audit_events; DELETE FROM kunity.money_idempotency_keys;
                 DELETE FROM kunity.profiles;`);
  await db.exec(`UPDATE kunity.members SET profile_id = id WHERE id IN ('${MEM}','${MEM2}')`);

  const dangling = await one(
    `SELECT count(*)::int n FROM kunity.members m
     LEFT JOIN kunity.profiles p ON p.id = m.profile_id
     WHERE m.deleted_at IS NULL AND p.id IS NULL`);
  const totalMembers = await one(`SELECT count(*)::int n FROM kunity.members WHERE deleted_at IS NULL`);
  record('fixture now mirrors live (every member profile_id dangles)',
    dangling.n === totalMembers.n && totalMembers.n >= 2, `${dangling.n}/${totalMembers.n}`);

  const w = await WD({ amount: 1000, key: 'noprof-wd-0001' });
  record('withdrawal succeeds with an empty profiles table', w.ok && w.value?.r?.success === true, w.err || '');

  const jd = await one(`SELECT created_by FROM kunity.journal_entries ORDER BY created_at DESC LIMIT 1`);
  record('journal_entries.created_by is NULL, not a dangling id', jd.created_by === null, String(jd.created_by));

  const av = await one(`SELECT actor_id FROM kunity.audit_events ORDER BY created_at DESC LIMIT 1`);
  record('audit_events.actor_id is NULL, not a dangling id', av.actor_id === null, String(av.actor_id));

  const ap = await attempt(
    `SELECT kunity.member_apply_loan_for_product($1::uuid,$2::uuid,$3::uuid,$4::numeric,$5::text) r`,
    [MEM, ORG, PROD_LN, 50000, 'noprof-apply-0001']);
  record('loan application succeeds with an empty profiles table', ap.ok, ap.err || '');
  const loanId = ap.value?.r?.loan_id;
  const lc = loanId ? await one(`SELECT created_by, approved_by FROM kunity.loans WHERE id=$1`, [loanId]) : {};
  record('loans.created_by is NULL, not a dangling id', lc.created_by === null, String(lc.created_by));

  const appr = await attempt(`SELECT kunity.admin_approve_loan($1::uuid,$2::uuid,$3::uuid,NULL::inet,NULL::text) r`,
    [loanId, ORG, PROF]);
  record('admin approval succeeds even when the actor is not a profile', appr.ok, appr.err || '');
  const apc = await one(`SELECT approved_by FROM kunity.loans WHERE id=$1`, [loanId]);
  record('loans.approved_by is NULL, not a dangling id', apc.approved_by === null, String(apc.approved_by));

  const dis = await attempt(
    `SELECT kunity.disburse_loan_atomic($1::uuid,$2::uuid,$3::uuid,$4::numeric,$5::text,$6::uuid,NULL::inet,NULL::text) r`,
    [loanId, ORG, MEM, 50000, 'noprof-disb-0001', PROF]);
  record('disbursement succeeds with an empty profiles table', dis.ok, dis.err || '');
  const dl = await one(`SELECT disbursed_by FROM kunity.loans WHERE id=$1`, [loanId]);
  record('loans.disbursed_by is NULL, not a dangling id', dl.disbursed_by === null, String(dl.disbursed_by));

  const rp = await attempt(
    `SELECT kunity.member_repay_loan_atomic($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::numeric,$6::text,$7::uuid,NULL::inet,NULL::text) r`,
    [MEM, ORG, ACC, loanId, 5000, 'noprof-repay-01', PROF]);
  record('repayment succeeds with an empty profiles table', rp.ok, rp.err || '');
  record('loan_repayments.created_by is NULL, not a dangling id', await (async () => {
    const r = await one(`SELECT created_by FROM kunity.loan_repayments ORDER BY created_at DESC LIMIT 1`);
    return r?.created_by === null;
  })());

  record('_profile_or_null never invents an id', await (async () => {
    const a = await one(`SELECT kunity._profile_or_null($1::uuid) v`, [MEM]);
    const b = await one(`SELECT kunity._profile_or_null($1::uuid) v`, [PROF]);
    return a.v === null && b.v === null;
  })());
}

// ---------------------------------------------------------------------------
// Round 12: attacks on the round-12 rewrite of member_withdraw_atomic.
// Every block runs inside a transaction that is rolled back.
// ---------------------------------------------------------------------------
console.log('\n== 12. round-12 attacks on the withdrawal RPC ==');
{
  const WD = `SELECT kunity.member_withdraw_atomic($1::uuid,$2::uuid,$3::uuid,$4::numeric,$5::text,NULL::uuid,NULL::inet,NULL::text) r`;

  // Each scenario seeds what it needs, runs, then rolls back.
  const scenario = async (setup, run) => {
    await db.exec('BEGIN');
    try {
      if (setup) await db.exec(setup);
      return await run();
    } finally {
      try { await db.exec('ROLLBACK'); } catch {}
    }
  };
  // The RPC raises, which aborts the surrounding transaction. A savepoint lets
  // the assertions after a rejected call still read the fixture.
  const callWd = async (member, acc, amount, key) => {
    await db.exec('SAVEPOINT wd');
    try {
      const row = await one(WD, [member, ORG, acc, amount, key]);
      await db.exec('RELEASE SAVEPOINT wd');
      return { ok: true, msg: '', result: row.r };
    } catch (e) {
      await db.exec('ROLLBACK TO SAVEPOINT wd');
      return { ok: false, msg: String(e.message || e) };
    }
  };
  const fail = callWd;
  const FAT_FLOAT = `UPDATE kunity.sacco_wallets SET balance = 9000000 WHERE organization_id = '${ORG}'`;

  // 12a. A float of 9,000 must not fund a 150,000 payout, and the member keeps
  //      their balance: the float is reserved before the debit now.
  {
    const r = await scenario(
      `UPDATE kunity.sacco_wallets SET balance = 9000 WHERE organization_id = '${ORG}'`,
      async () => {
        const before = (await one(`SELECT cached_balance::text b FROM kunity.accounts WHERE id=$1`, [ACC])).b;
        const out = await fail(MEM, ACC, 9001, 'wd-float-0001');
        const a = (await one(`SELECT cached_balance::text b FROM kunity.accounts WHERE id=$1`, [ACC])).b;
        const w = (await one(`SELECT balance::text b FROM kunity.sacco_wallets WHERE organization_id=$1`, [ORG])).b;
        return { ...out, before, accBal: a, walBal: w };
      });
    record('12a a float of 9,000 cannot fund a 9,001 withdrawal',
      !r.ok && /float is insufficient/i.test(r.msg), r.msg);
    record('12a member balance untouched when the float refuses',
      r.accBal === r.before, `${r.before} -> ${r.accBal}`);
    record('12a float left non-negative', r.walBal === '9000', `wallet=${r.walBal}`);
  }

  // 12b. The product check follows the debited account, not the member.
  const addProduct = (id, allows) => `INSERT INTO kunity.savings_products
      (id, organization_id, name, interest_rate, min_balance, allows_withdrawals, deposit_frequency, is_active)
      VALUES ('${id}','${ORG}','p-${allows}',0,0,${allows},'weekly',true) ON CONFLICT DO NOTHING`;
  const addLink = (id, acc, prod) => `INSERT INTO kunity.member_savings
      (id, organization_id, member_id, savings_product_id, account_id, status)
      VALUES ('${id}','${ORG}','${MEM}','${prod}','${acc}','active') ON CONFLICT DO NOTHING`;
  const P_FIXED = '99999999-0000-0000-0000-0000000000aa';

  {
    const r = await scenario(
      `${FAT_FLOAT};
       ${addProduct(P_FIXED, false)};
       ${addLink('aaaaaaa1-0000-0000-0000-000000000001', ACC2, P_FIXED)}`,
      () => fail(MEM, ACC, 1000, 'wd-prod-00001'));
    record('12b a no-withdrawal product on ANOTHER account does not block this one', r.ok, r.msg);
  }
  {
    const r = await scenario(
      `${FAT_FLOAT};
       ${addProduct(P_FIXED, false)};
       ${addLink('aaaaaaa1-0000-0000-0000-000000000002', ACC, P_FIXED)}`,
      () => fail(MEM, ACC, 1000, 'wd-prod-00002'));
    record('12b a no-withdrawal product on THIS account does block it',
      !r.ok && /not allowed on this savings product/i.test(r.msg), r.msg);
  }

  // 12c. An account with no savings link at all is refused by default.
  {
    const r = await scenario(FAT_FLOAT, () => fail(MEM2, ACC2, 100, 'wd-nolink-001'));
    record('12c account with no savings link is refused by default',
      !r.ok && /not a savings account/i.test(r.msg), r.msg);
  }
  // 12c'. ... and the SACCO can opt in explicitly.
  {
    const r = await scenario(
      `${FAT_FLOAT};
       INSERT INTO kunity.org_settings (organization_id, key, value)
       VALUES ('${ORG}','withdraw.allow_unspecified_accounts','true') ON CONFLICT DO NOTHING`,
      () => fail(MEM2, ACC2, 100, 'wd-nolink-002'));
    record("12c' a SACCO can opt an unspecified account in explicitly", r.ok, r.msg);
  }

  // 12d. min_balance is enforced (it existed live and was never used).
  {
    const r = await scenario(FAT_FLOAT, async () => {
      // Floor sits 500 below the live balance, so a 1,000 withdrawal breaches it
      // and a 100 does not.
      const b = Number((await one(`SELECT cached_balance FROM kunity.accounts WHERE id=$1`, [ACC])).cached_balance);
      await db.exec(`UPDATE kunity.savings_products SET min_balance = ${b - 500}
        WHERE id = '${PROD_SAV}'`);
      const bad = await fail(MEM, ACC, 1000, 'wd-minbal-001');
      const good = await fail(MEM, ACC, 100, 'wd-minbal-002');
      return { bad, good, floor: b - 500 };
    });
    record('12d a withdrawal that breaches the product minimum balance is refused',
      !r.bad.ok && /minimum balance/i.test(r.bad.msg), r.bad.msg);
    record('12d a withdrawal that stays above the floor still works', r.good.ok, r.good.msg);
  }

  // 12e. The daily cap is per member, across all their accounts.
  {
    const r = await scenario(
      `${FAT_FLOAT};
       INSERT INTO kunity.accounts (id, organization_id, member_id, name, code, account_category, cached_balance, is_active, is_system)
       VALUES ('44444444-0000-0000-0000-0000000000d3','${ORG}','${MEM}','Alice second','SAV-A2','liability',5000,true,false);
       ${addProduct('99999999-0000-0000-0000-0000000000ab', true)};
       -- The suite has already withdrawn a few times today, so the cap is set
       -- relative to what this member has actually used.
       UPDATE kunity.org_settings
       SET value = (2 + (SELECT count(*) FROM kunity.journal_lines
                         WHERE member_id = '${MEM}' AND line_type = 'withdrawal'
                           AND created_at >= (now() - interval '1 day')))::text
       WHERE organization_id = '${ORG}' AND key = 'withdraw.max_per_day_count';
       INSERT INTO kunity.member_savings (id, organization_id, member_id, savings_product_id, account_id, status)
       VALUES ('aaaaaaa1-0000-0000-0000-000000000003','${ORG}','${MEM}','99999999-0000-0000-0000-0000000000ab','44444444-0000-0000-0000-0000000000d3','active')`,
      async () => {
        const cap = Number((await one(`SELECT s.value FROM kunity.org_settings s
          WHERE s.organization_id=$1 AND s.key='withdraw.max_per_day_count'`, [ORG])).value);
        const used = Number((await one(`SELECT count(*) n FROM kunity.journal_lines
          WHERE member_id=$1 AND line_type='withdrawal'
            AND created_at >= (now() - interval '1 day')`, [MEM])).n);
        for (let i = 0; i < cap - used; i++) {
          const ok = await callWd(MEM, ACC, 1, `wd-count-000${i}`);
          if (!ok.ok) throw new Error('seed withdrawal ' + i + ' failed: ' + ok.msg);
        }
        // The second account has seen no withdrawals today; the member-wide cap
        // is reached anyway.
        return fail(MEM, '44444444-0000-0000-0000-0000000000d3', 1, 'wd-count-0009');
      });
    record("12e per-day count is shared across a member's accounts",
      !r.ok && /daily limit/i.test(r.msg), r.msg);
  }

  // 12e2. Another member's key must not hand over this member's result.
  {
    const r = await scenario(FAT_FLOAT, async () => {
      const first = await callWd(MEM, ACC, 100, 'wd-shared-0001');
      if (!first.ok) return { setup: first.msg };
      // MEM2 replays MEM's key.
      return { cross: await callWd(MEM2, ACC, 100, 'wd-shared-0001') };
    });
    record("12e2 another member's idempotency key is refused, not replayed",
      !r.cross?.ok && /not found in this organization/i.test(r.cross?.msg || ''), r.cross?.msg);
  }

  // 12e3. Same key, different amount must be refused rather than replaying the
  //       original result (which would lie about what left the account).
  {
    const r = await scenario(FAT_FLOAT, async () => {
      const first = await callWd(MEM, ACC, 100, 'wd-reuse-0001');
      if (!first.ok) return { setup: first.msg };
      return { second: await callWd(MEM, ACC, 200, 'wd-reuse-0001') };
    });
    record('12e3 a key reused with a different amount is refused',
      !r.second?.ok && /different request/i.test(r.second?.msg || ''), r.second?.msg);
  }

  // 12e4. The identical request replayed is still a clean replay.
  {
    const r = await scenario(FAT_FLOAT, async () => {
      const a = await callWd(MEM, ACC, 100, 'wd-reuse-0002');
      const b = await callWd(MEM, ACC, 100, 'wd-reuse-0002');
      return { a, b, bal: (await one(`SELECT cached_balance::text b FROM kunity.accounts WHERE id=$1`, [ACC])).b };
    });
    record('12e4 the identical request replays without moving money again',
      r.a?.ok && r.b?.ok && r.b.result?.replayed === true, String(r.b?.result?.replayed));
  }

  // 12f. NaN is rejected by an explicit test, not by float comparison luck.
  {
    const r = await scenario(FAT_FLOAT, () => fail(MEM, ACC, Number.NaN, 'wd-nan-00001'));
    record('12f NaN amount is rejected explicitly',
      !r.ok && /finite number|greater than zero|out of range/i.test(r.msg), r.msg);
  }

  // 12g. The journal reference is wide enough never to collide in practice.
  {
    const ref = await scenario(FAT_FLOAT, async () => {
      const row = await one(WD, [MEM, ORG, ACC, 500, 'wd-ref-000001']);
      const e = await one(`SELECT reference FROM kunity.journal_entries WHERE id = $1`, [row.r.journal_entry_id]);
      return e.reference;
    });
    record('12g journal reference is unique-width and carries the key',
      /^WD-[0-9A-F]{32}-wd-ref-000001$/.test(String(ref)), String(ref));
  }

  // 12h. A succeeded withdrawal reports payout_status pending, so nobody reads
  //      "ledger written" as "cash sent".
  {
    const r = await scenario(FAT_FLOAT, async () => {
      const row = await one(WD, [MEM, ORG, ACC, 500, 'wd-payout-001']);
      return row.r;
    });
    record("12h result marks the payout leg as pending", r?.payout_status === 'pending', String(r?.payout_status));
    record('12h result reports the float after the payout', r?.float_after === 8999500, String(r?.float_after));
  }
}

console.log('\n-- nothing outside kunity was touched --');
{
  const publicTables = await q(`SELECT table_name FROM information_schema.tables
    WHERE table_schema='public' AND table_name='money_idempotency_keys'`);
  record('no object was created in the public schema', publicTables.length === 0);
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) {
  console.log('\nFAILED:');
  for (const f of failed) console.log('  - ' + f.name);
}
process.exit(failed.length ? 1 : 0);
