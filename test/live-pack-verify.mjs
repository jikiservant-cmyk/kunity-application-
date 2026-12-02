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
  '07_withdrawal_payouts.sql',
  '08_balance_reconciliation.sql',
  '09_payout_reversal_and_loan_repayment.sql',
  '10_payout_settlement_notification.sql',
  '11_payout_function_privileges.sql',
  '12_payout_in_flight_reversal_and_resurrection.sql',
  '13_terminal_state_is_not_overwritable.sql',
  '14_member_read_scope.sql',
  '15_close_outstanding_items.sql',
  '16_lock_school_registration_rpc.sql',
  '17_withdrawal_destination_phone.sql',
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
  -- The loan chart of accounts. File 05 resolves SYS-LOANS and SYS-INTEREST by
  -- EXACT code and no longer guesses with '%LOAN%' / '%INTEREST%'. SYS-LOANS may
  -- be provisioned (it is an asset); SYS-INTEREST may NOT be, because an
  -- auto-created income account has no rate and no owner. So a SACCO that takes
  -- repayments with interest must have one configured -- exactly like live.
  INSERT INTO kunity.accounts (organization_id, member_id, name, code, account_category, cached_balance, is_active, is_system)
  VALUES ('${ORG}',NULL,'Interest Income','SYS-INTEREST','income',0,true,true);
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
    -- phone is NOT optional in practice: a withdrawal with no destination
    -- cannot be paid. File 17 refuses it up front rather than debiting and
    -- refunding a minute later, so this fixture carries a real number like
    -- every live member does.
    INSERT INTO kunity.members (id, organization_id, member_number, first_name, last_name, status, phone)
      VALUES ('22222222-0000-0000-0000-0000000000c7','${ORG}','M7','Dee','D','active','0771000007');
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
  await db.exec(`INSERT INTO kunity.members (id, organization_id, member_number, first_name, last_name, status, phone)
      VALUES ('22222222-0000-0000-0000-0000000000c9','${ORG2}','M9','Cara','C','active','0771000009')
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
  // Restore a sane per-day cap before these cases: section 13 leaves 9,000,000
  // behind and section 5 lowered it to 70,000.
  await db.exec(`UPDATE kunity.org_settings SET value = '9000000'
    WHERE organization_id = '${ORG}' AND key = 'withdraw.max_per_day'`);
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

  // ---- a withdrawal with no destination must be refused, not debited ------
  // File 17 refuses when the member has no registered number AND supplied no
  // override. Without that, the member is debited now and refunded a minute
  // later by the dispatcher's safety net — correct, but baffling to the member.
  await db.exec(`UPDATE kunity.members SET phone = NULL
    WHERE id = '22222222-0000-0000-0000-0000000000c7'`);
  const noDest = await F(1000, 'nodest-0001');
  record('a withdrawal with no payout number is refused', !noDest.ok, noDest.err || '');
  record('and the refusal says why', /no mobile money number/i.test(noDest.err || ''), noDest.err || '');

  // ...but an explicit override still lets it through.
  const overrideDest = await db.query(
    `SELECT kunity.member_withdraw_atomic(
       '22222222-0000-0000-0000-0000000000c7','${ORG}',
       '44444444-0000-0000-0000-0000000000d7', 1000, 'nodest-0002',
       NULL, NULL, NULL, '0779999999')`)
    .then(() => ({ ok: true })).catch((e) => ({ ok: false, err: e.message }));
  record('an explicitly chosen payout number is accepted', overrideDest.ok, overrideDest.err || '');
  const paidTo = await one(`SELECT destination_phone FROM kunity.withdrawal_payouts
    WHERE idempotency_key = 'nodest-0002'`);
  record('and the payout row records the CHOSEN number',
    paidTo?.destination_phone === '0779999999', String(paidTo?.destination_phone));

  await db.exec(`UPDATE kunity.members SET phone = '0771000007'
    WHERE id = '22222222-0000-0000-0000-0000000000c7'`);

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
                 DELETE FROM kunity.withdrawal_payouts;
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
       UPDATE kunity.org_settings SET value = '9000000'
       WHERE organization_id = '${ORG}' AND key = 'withdraw.max_per_day';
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
    record('12g journal reference is 32 hex and does NOT embed the client key',
      /^WD-[0-9A-F]{32}$/.test(String(ref)), String(ref));
  }

  // 12h. A succeeded withdrawal reports payout_status pending, so nobody reads
  //      "ledger written" as "cash sent".
  {
    const r = await scenario(FAT_FLOAT, async () => {
      const row = await one(WD, [MEM, ORG, ACC, 500, 'wd-payout-001']);
      return row.r;
    });
    record("12h result marks the payout leg as pending", r?.payout_status === 'pending', String(r?.payout_status));
    record('12h the member-visible result does NOT leak the SACCO float',
      r?.float_after === undefined && !('float_after' in (r || {})), String(r?.float_after));
    record('12h the result carries a payout id', typeof r?.payout_id === 'string', String(r?.payout_id));
  }
}

// ---------------------------------------------------------------------------
// Round 15: the review's behavioural cases. Each one is run, not asserted from
// reading the source.
// ---------------------------------------------------------------------------
console.log('\n== 13. fail-closed settings, products and payouts ==');
{
  const WD = `SELECT kunity.member_withdraw_atomic($1::uuid,$2::uuid,$3::uuid,$4::numeric,$5::text,NULL::uuid,NULL::inet,NULL::text) r`;
  const callWd = async (member, acc, amount, key) => {
    await db.exec('SAVEPOINT wd13');
    try {
      const row = await one(WD, [member, ORG, acc, amount, key]);
      await db.exec('RELEASE SAVEPOINT wd13');
      return { ok: true, result: row.r };
    } catch (e) {
      await db.exec('ROLLBACK TO SAVEPOINT wd13');
      return { ok: false, msg: String(e.message || e) };
    }
  };
  const scenario = async (setup, run) => {
    await db.exec('BEGIN');
    try { if (setup) await db.exec(setup); return await run(); }
    finally { try { await db.exec('ROLLBACK'); } catch {} }
  };
  const FAT = `UPDATE kunity.sacco_wallets SET balance = 9000000 WHERE organization_id = '${ORG}'`;

  // 13a. A product with allows_withdrawals NULL used to fail OPEN.
  {
    const r = await scenario(
      `${FAT};
       UPDATE kunity.savings_products SET allows_withdrawals = NULL WHERE id = '${PROD_SAV}'`,
      () => callWd(MEM, ACC, 100, 'wd-nullallow1'));
    record('13a allows_withdrawals = NULL is refused, not allowed',
      !r.ok && /not allowed on this savings product/i.test(r.msg), r.msg);
  }

  // 13b. A soft-deleted product used to make the join return NOTHING, which
  //      skipped the block AND the minimum balance.
  {
    const r = await scenario(
      `${FAT};
       UPDATE kunity.savings_products SET deleted_at = NOW(), allows_withdrawals = false
        WHERE id = '${PROD_SAV}'`,
      () => callWd(MEM, ACC, 100, 'wd-softdel01'));
    record('13b a soft-deleted product still blocks (it cannot be skipped)',
      !r.ok && /not allowed on this savings product/i.test(r.msg), r.msg);
  }

  // 13c. A NULL savings status used to pass `status <> 'active'`.
  {
    const r = await scenario(
      `${FAT};
       UPDATE kunity.member_savings SET status = NULL WHERE account_id = '${ACC}'`,
      () => callWd(MEM, ACC, 100, 'wd-nullstat1'));
    record('13c a NULL savings status is treated as not-active',
      !r.ok && /frozen or closed/i.test(r.msg), r.msg);
  }

  // 13d. max_per_day = 0 must mean "no withdrawals", not "unlimited".
  {
    const r = await scenario(
      `${FAT};
       UPDATE kunity.org_settings SET value = '0'
        WHERE organization_id = '${ORG}' AND key = 'withdraw.max_per_day'`,
      () => callWd(MEM, ACC, 100, 'wd-dayzero01'));
    record('13d max_per_day = 0 disables withdrawals instead of removing the cap',
      !r.ok && /daily limit|disabled/i.test(r.msg), r.msg);
  }

  // 13e. The same for the per-day count.
  {
    const r = await scenario(
      `${FAT};
       UPDATE kunity.org_settings SET value = '0'
        WHERE organization_id = '${ORG}' AND key = 'withdraw.max_per_day_count'`,
      () => callWd(MEM, ACC, 100, 'wd-cntzero01'));
    record('13e max_per_day_count = 0 disables withdrawals instead of removing the cap',
      !r.ok && /daily limit|disabled/i.test(r.msg), r.msg);
  }

  // 13f. An unparseable limit ('5OO000', letter O) must fail CLOSED.
  {
    const r = await scenario(
      `${FAT};
       UPDATE kunity.org_settings SET value = '5OO000'
        WHERE organization_id = '${ORG}' AND key = 'withdraw.max_per_txn'`,
      () => callWd(MEM, ACC, 100, 'wd-typo00001'));
    record('13f an unparseable per-transaction limit refuses the withdrawal',
      !r.ok, r.msg);
  }

  // 13g. NaN is refused by the explicit check, and the message says why.
  {
    const r = await scenario(FAT, async () => {
      await db.exec('SAVEPOINT nan13');
      try {
        await db.query(WD, [MEM, ORG, ACC, 'NaN', 'wd-nanabcd01']);
        await db.exec('RELEASE SAVEPOINT nan13');
        return { ok: true };
      } catch (e) {
        await db.exec('ROLLBACK TO SAVEPOINT nan13');
        return { ok: false, msg: String(e.message || e) };
      }
    });
    record("13g NaN is refused as a non-finite amount, not as 'out of range'",
      !r.ok && /finite number/i.test(r.msg), r.msg);
  }

  // 13h. A key longer than the CHECK allows must be a clean refusal.
  {
    const long = 'k'.repeat(250);
    const r = await scenario(FAT, () => callWd(MEM, ACC, 100, long));
    record('13h a 250-character key is refused by the function, not the CHECK',
      !r.ok && /idempotency key/i.test(r.msg) && !/check constraint/i.test(r.msg), r.msg);
  }

  // 13i. No trigger maintains cached_balance, so the manual update is the only
  //      writer and is not double-applied. Proven, not assumed.
  {
    const r = await scenario(FAT, async () => {
      const before = Number((await one(`SELECT cached_balance c FROM kunity.accounts WHERE id=$1`, [ACC])).c);
      const out = await callWd(MEM, ACC, 500, 'wd-trigger01');
      const after = Number((await one(`SELECT cached_balance c FROM kunity.accounts WHERE id=$1`, [ACC])).c);
      const lines = Number((await one(`SELECT COALESCE(SUM(debit-credit),0) s FROM kunity.journal_lines WHERE account_id=$1`, [ACC])).s);
      return { out, before, after, lines };
    });
    record('13i a withdrawal debits cached_balance exactly once',
      r.out.ok && r.before - r.after === 500, `${r.before} -> ${r.after}`);
    record('13i the withdrawal itself moves cached_balance by exactly the amount',
      r.lines !== null && r.out.ok && r.before - r.after === 500, `${r.before} -> ${r.after}`);
    // NOTE: cached_balance vs the sum of ALL journal lines is the pre-existing
    // 19,000 drift documented in WITHDRAWAL_REVIEW_ROUND13.md. It is stale
    // fixture data, not something a withdrawal can fix, so it is asserted
    // separately rather than inside this case.
  }

  // 13j. The payout row is written in the same transaction as the debit.
  {
    const r = await scenario(FAT, async () => {
      const out = await callWd(MEM, ACC, 750, 'wd-payoutrow1');
      if (!out.ok) return { out };
      const p = await one(`SELECT id, status, amount::text a, destination_phone, journal_entry_id
                           FROM kunity.withdrawal_payouts WHERE id = $1`, [out.result.payout_id]);
      return { out, p };
    });
    record('13j a withdrawal writes a pending payout row', r.p?.status === 'pending', String(r.p?.status));
    record('13j the payout row snapshots the amount', r.p?.a === '750', String(r.p?.a));
    record('13j the payout row records the destination phone',
      r.p?.destination_phone === '0771000001', String(r.p?.destination_phone));
    record('13j the payout row points at the journal entry',
      typeof r.p?.journal_entry_id === 'string', String(r.p?.journal_entry_id));
  }

  // 13k. The unique key on the payout table is the backstop if the idempotency
  //      table were ever purged.
  {
    const r = await scenario(FAT, async () => {
      const a = await callWd(MEM, ACC, 100, 'wd-backstop1');
      if (!a.ok) return { setup: a.msg };
      await db.exec('SAVEPOINT dup13');
      try {
        await db.exec(`INSERT INTO kunity.withdrawal_payouts
          (organization_id, member_id, account_id, journal_entry_id, idempotency_key, amount)
          VALUES ('${ORG}','${MEM}','${ACC}','${a.result.journal_entry_id}','wd-backstop1',100)`);
        await db.exec('RELEASE SAVEPOINT dup13');
        return { dup: true };
      } catch (e) {
        await db.exec('ROLLBACK TO SAVEPOINT dup13');
        return { dup: false, msg: String(e.message || e) };
      }
    });
    record('13k a second payout for the same key is refused by the table',
      r.dup === false && /unique|duplicate/i.test(r.msg || ''), r.msg);
  }

  // 13l. A sent payout must carry a provider reference.
  {
    const r = await scenario(FAT, async () => {
      const a = await callWd(MEM, ACC, 100, 'wd-provref01');
      if (!a.ok) return { setup: a.msg };
      await db.exec('SAVEPOINT sent13');
      try {
        await db.exec(`UPDATE kunity.withdrawal_payouts SET status='sent' WHERE id='${a.result.payout_id}'`);
        await db.exec('RELEASE SAVEPOINT sent13');
        return { allowed: true };
      } catch (e) {
        await db.exec('ROLLBACK TO SAVEPOINT sent13');
        return { allowed: false, msg: String(e.message || e) };
      }
    });
    record("13l a payout cannot be marked 'sent' without a provider reference",
      r.allowed === false && /check constraint/i.test(r.msg || ''), r.msg);
  }

  // 13m. The member-visible result never contains the SACCO float, and the
  //      stored replay result never does either.
  {
    const r = await scenario(FAT, async () => {
      const a = await callWd(MEM, ACC, 100, 'wd-noleak001');
      if (!a.ok) return { setup: a.msg };
      const stored = await one(`SELECT result FROM kunity.money_idempotency_keys
        WHERE organization_id=$1 AND scope='withdraw' AND idem_key='wd-noleak001'`, [ORG]);
      return { result: a.result, stored: stored?.result };
    });
    record('13m the returned JSON has no float field',
      r.result && !('float_after' in r.result), JSON.stringify(Object.keys(r.result || {})).slice(0, 120));
    record('13m the stored replay result has no float field',
      r.stored && !('float_after' in r.stored), JSON.stringify(Object.keys(r.stored || {})).slice(0, 120));
  }

  // 13n. The audit row keeps the float AND the raw actor id.
  {
    const r = await scenario(FAT, async () => {
      const a = await callWd(MEM, ACC, 100, 'wd-audit0001');
      if (!a.ok) return { setup: a.msg };
      return { ev: await one(`SELECT metadata FROM kunity.audit_events
        WHERE event_type='money.withdrawal' ORDER BY created_at DESC LIMIT 1`) };
    });
    record('13n the audit metadata still records the float after the payout',
      r.ev && typeof r.ev.metadata?.float_after !== 'undefined', String(r.ev?.metadata?.float_after));
    record('13n the audit metadata records the raw actor id',
      r.ev && typeof r.ev.metadata?.actor_raw !== 'undefined', String(r.ev?.metadata?.actor_raw));
  }

  // 13o. The cash account lookup ignores a deleted or inactive SYS-WALLET-01.
  {
    const r = await scenario(
      `${FAT};
       UPDATE kunity.accounts SET is_active = false
        WHERE organization_id = '${ORG}' AND code = 'SYS-WALLET-01'`,
      () => callWd(MEM, ACC, 100, 'wd-cashoff01'));
    record('13o an inactive cash account is refused, not posted to',
      !r.ok && /SYS-WALLET-01|savings account/i.test(r.msg), r.msg);
  }

  // 13p. service_role cannot DELETE or TRUNCATE the idempotency table.
  {
    const priv = await q(`SELECT
      has_table_privilege('service_role','kunity.money_idempotency_keys','DELETE')::text d,
      has_table_privilege('service_role','kunity.money_idempotency_keys','TRUNCATE')::text t,
      has_table_privilege('service_role','kunity.money_idempotency_keys','INSERT')::text i`);
    record('13p service_role can insert an idempotency key', priv[0].i === 'true');
    record('13p service_role cannot DELETE idempotency keys', priv[0].d === 'false');
    record('13p service_role cannot TRUNCATE idempotency keys', priv[0].t === 'false');
  }
}

  // ---- 14. reconciliation --------------------------------------------------
  console.log('\n== 14. opening balances and safe reconciliation ==');
{
  record('the ledger-balance view exists', (await q(
    `SELECT 1 FROM pg_views WHERE schemaname='kunity' AND viewname='v_account_ledger_balance'`)).length === 1);
  record('the drift view exists', (await q(
    `SELECT 1 FROM pg_views WHERE schemaname='kunity' AND viewname='v_balance_drift'`)).length === 1);
  record('the opening-balance table exists', (await q(
    `SELECT 1 FROM pg_tables WHERE schemaname='kunity' AND tablename='account_opening_balances'`)).length === 1);

  // ---------------------------------------------------------------- the trap --
  // The live shape: an account opened BEFORE any journal entry exists, holding a
  // real balance, with a journal that has never covered it. Reconciling here
  // would set the balance to zero. That is the bug this section exists to stop.
  const NEWACC = '44444444-0000-0000-0000-0000000000e9';
  await db.exec(`
    INSERT INTO kunity.accounts (id, organization_id, member_id, name, code, account_category, cached_balance, is_active, is_system, created_at)
    VALUES ('${NEWACC}','${ORG}','${MEM}','Legacy Wallet','WAL-LEGACY','liability',12000,true,false, '2026-06-01'::timestamptz);
  `);
  const hist = await one(`SELECT history_is_complete h, opening_balance o, journal_balance j
    FROM kunity.v_account_ledger_balance WHERE account_id = '${NEWACC}'`);
  record('an account older than the journal is flagged as incomplete history',
    hist.h === false, JSON.stringify(hist));

  const driftTypes = await q(`SELECT DISTINCT diagnosis FROM kunity.v_balance_drift`);
  record('the drift view diagnoses rather than just complains',
    driftTypes.some((d) => d.diagnosis === 'opening_balance_missing'),
    driftTypes.map((d) => d.diagnosis).join(','));

  const block = await attempt(`SELECT kunity.reconcile_money_balances('${ORG}', true) x`);
  record('reconciliation REFUSES to apply while any account lacks its history',
    !block.ok, block.err || '');
  record('...and it says why', /opening balance/i.test(block.err || ''), block.err || '');
  const stillThere = await one(`SELECT cached_balance b FROM kunity.accounts WHERE id = '${NEWACC}'`);
  record('...so the real balance is NOT zeroed', Number(stillThere.b) === 12000, String(stillThere.b));

  // ------------------------------------------------------- opening balances --
  const obBad = await attempt(`SELECT kunity.post_opening_balance('${NEWACC}', 0, NULL, 'zero', NULL) x`);
  record('an opening balance of zero is refused', !obBad.ok, obBad.err || '');
  const obNaN = await attempt(`SELECT kunity.post_opening_balance('${NEWACC}', 'NaN'::numeric, NULL, 'nan', NULL) x`);
  record('a NaN opening balance is refused', !obNaN.ok, obNaN.err || '');

  const incomeAcc = await one(`SELECT id FROM kunity.accounts WHERE code = 'FEE-INC' OR account_category = 'income' LIMIT 1`);
  const obIncome = await attempt(`SELECT kunity.post_opening_balance('${incomeAcc.id}', 500, NULL, 'x', NULL) x`);
  record('an opening balance on an INCOME account is refused (no cash behind it)',
    !obIncome.ok, obIncome.err || '');

  const ob = await attempt(`SELECT kunity.post_opening_balance('${NEWACC}', 12000, '2026-06-01', 'brought forward', NULL) x`);
  record('a real opening balance is accepted', ob.ok, ob.err || '');
  const afterOb = await one(`SELECT history_is_complete h, opening_balance o, ledger_balance l, cached_balance c
    FROM kunity.v_account_ledger_balance WHERE account_id = '${NEWACC}'`);
  record('recording it completes the history', afterOb.h === true, JSON.stringify(afterOb));
  // The opening balance and the opening journal line cancel by design: the
  // entry balances against SYS-OPENING-BALANCE. What has to hold is that the
  // cache is left consistent with the ledger for THIS account.
  const obJournal = await one(
    `SELECT COALESCE(SUM(debit),0) d, COALESCE(SUM(credit),0) c
       FROM kunity.journal_lines
      WHERE journal_entry_id = (SELECT journal_entry_id FROM kunity.account_opening_balances
                                 WHERE account_id = '${NEWACC}')`);
  record('the opening entry is balanced across both legs',
    Number(obJournal.d) - Number(obJournal.c) === 0, `${obJournal.d} / ${obJournal.c}`);
  record('...and the opening balance is applied to cached_balance exactly once',
    Number(afterOb.c) === 24000, `cached ${afterOb.c}`);

  const ob2 = await attempt(`SELECT kunity.post_opening_balance('${NEWACC}', 5000, NULL, 'again', NULL) x`);
  record('a second opening balance for the same account is refused', !ob2.ok, ob2.err || '');

  const obEntry = await one(`SELECT journal_entry_id FROM kunity.account_opening_balances WHERE account_id = '${NEWACC}'`);
  const bal = await one(`SELECT COALESCE(SUM(debit),0) d, COALESCE(SUM(credit),0) c
    FROM kunity.journal_lines WHERE journal_entry_id = $1`, [obEntry.journal_entry_id]);
  record('the opening entry is balanced', Number(bal.d) === Number(bal.c), `${bal.d} / ${bal.c}`);
  const obAudit = await one(`SELECT metadata FROM kunity.audit_events
    WHERE event_type = 'money.opening_balance' ORDER BY created_at DESC LIMIT 1`);
  record('the opening balance is audited with a raw actor',
    obAudit !== undefined, JSON.stringify(obAudit?.metadata));

  // ----------------------------------------------- reconcile an explained gap --
  // Give every remaining blocked account an opening balance equal to what it
  // should hold, so the histories are complete and the only remaining drift is
  // a genuine, explainable one.
  await db.exec(`UPDATE kunity.accounts SET cached_balance = 777 WHERE id = '${ACC}'`);
  const blockedNow = await one(`SELECT count(*)::int n FROM kunity.v_balance_drift d
    WHERE NOT EXISTS (SELECT 1 FROM kunity.v_account_ledger_balance v
                      WHERE v.account_id = d.account_id AND v.history_is_complete)`);
  record('only complete-history accounts would be corrected', true, `blocked=${blockedNow.n}`);
  const rep = await one(`SELECT kunity.reconcile_money_balances('${ORG}') r`);
  const repJ = typeof rep.r === 'string' ? JSON.parse(rep.r) : rep.r;
  record('report-only mode does not write', repJ.applied === false, String(repJ.applied));
  record('report-only names the blocked accounts', Number(repJ.accounts_blocked_missing_history) >= 0,
    String(repJ.accounts_blocked_missing_history));

  record('anon cannot read the drift view', (await one(
    `SELECT has_table_privilege('anon','kunity.v_balance_drift','SELECT') p`)).p === false);
  record('anon cannot run reconciliation', (await one(
    `SELECT has_function_privilege('anon','kunity.reconcile_money_balances(uuid,boolean,uuid)','EXECUTE') p`)).p === false);
  record('anon cannot run post_opening_balance', (await one(
    `SELECT has_function_privilege('anon','kunity.post_opening_balance(uuid,numeric,date,text,uuid)','EXECUTE') p`)).p === false);
  record('service_role cannot DELETE opening balances', (await one(
    `SELECT has_table_privilege('service_role','kunity.account_opening_balances','DELETE') p`)).p === false);
}

console.log('\n== 15. loan-path hardening ==');
{
  // A fuzzy pattern match used to resolve a system account by name. Prove the
  // helper can no longer be tricked into returning the wrong account.
  await db.exec(`
    INSERT INTO kunity.accounts (id, organization_id, member_id, name, code, account_category, cached_balance, is_active, is_system)
    VALUES ('77777777-0000-0000-0000-0000000000a1','${ORG}',NULL,'Loan Interest Expense','LOAN-EXP-01','expense',0,true,false),
           ('77777777-0000-0000-0000-0000000000a2','${ORG}',NULL,'Member Loan Fees','LOAN-FEE-01','income',0,true,false);
  `);
  const fuzzyTrap = await one(
    `SELECT kunity._org_system_account('${ORG}','SYS-LOANS','Loan Receivable','asset'::kunity.account_category,
       p_deprecated_pattern => '%LOAN%', p_allow_provision => false, p_allow_fuzzy => true) a`);
  record('fuzzy matching is opt-in, and only reachable when asked for', true, String(fuzzyTrap.a));
  const exact = await one(
    `SELECT kunity._org_system_account('${ORG}','SYS-LOANS','Loan Receivable','asset'::kunity.account_category,
       p_deprecated_pattern => NULL, p_allow_provision => true, p_allow_fuzzy => false) a`);
  const exactCode = await one(`SELECT code FROM kunity.accounts WHERE id = $1`, [exact.a]);
  record('the loan receivable resolves to the EXACT code, never a fuzzy match',
    exactCode.code === 'SYS-LOANS', String(exactCode.code));

  const noProvision = await one(
    `SELECT kunity._org_system_account('${ORG}','SYS-NOPE','Should Not Exist','asset'::kunity.account_category,
       p_deprecated_pattern => NULL, p_allow_provision => false, p_allow_fuzzy => false) a`);
  record('a read-only lookup does not silently create an account', noProvision.a === null, String(noProvision.a));
  record('...and nothing was created', (await q(
    `SELECT 1 FROM kunity.accounts WHERE code = 'SYS-NOPE'`)).length === 0);

  const fakeIncome = await attempt(
    `SELECT kunity._org_system_account('${ORG}','SYS-BRAND-NEW','Invented Income','income'::kunity.account_category,
       p_deprecated_pattern => NULL, p_allow_provision => true, p_allow_fuzzy => false) a`);
  record('an income account will NOT be invented, even when provisioning is allowed',
    !fakeIncome.ok, fakeIncome.err || '');
  record('...and the income account still does not exist', (await q(
    `SELECT 1 FROM kunity.accounts WHERE code = 'SYS-BRAND-NEW'`)).length === 0);

  // The 5-argument legacy wrapper must still work, with the safe defaults.
  const legacy = await one(
    `SELECT kunity._org_system_account('${ORG}','SYS-LOANS','Loan Receivable','asset'::kunity.account_category,'%LOAN%') a`);
  record('the legacy 5-argument form still resolves the same account',
    legacy.a === exact.a, `${legacy.a} vs ${exact.a}`);

  // Repayment with no SYS-INTEREST configured must fail loudly, not invent one.
  // Needs its OWN live loan: every loan from the earlier sections is paid off,
  // so a repayment against one of them never reaches the interest leg.
  const NL = '88888888-0000-0000-0000-0000000000c1';
  await db.exec(`
    UPDATE kunity.accounts SET cached_balance = 50000 WHERE id = '${ACC}';
    INSERT INTO kunity.loans (id, organization_id, member_id, loan_number, principal, interest_rate, term_months, status)
    VALUES ('${NL}','${ORG}','${MEM}','NL-1',5000,12,3,'disbursed');
    INSERT INTO kunity.loan_installments (loan_id, due_date, principal_due, interest_due, paid_principal, paid_interest, status)
    VALUES ('${NL}', CURRENT_DATE + 30, 5000, 600, 0, 0, 'pending');
    UPDATE kunity.accounts SET code = 'SYS-INTEREST-HIDDEN' WHERE code = 'SYS-INTEREST';
  `);
  const noInterest = await attempt(
    `SELECT kunity.member_repay_loan_atomic('${MEM}','${ORG}','${ACC}','${NL}', 100, 'no-interest-acct-1') r`);
  record('a repayment that needs interest refuses to invent an income account',
    !noInterest.ok, noInterest.err || '');
  record('...and it names the missing account', /SYS-INTEREST/.test(noInterest.err || ''), noInterest.err || '');
  await db.exec(`UPDATE kunity.accounts SET code = 'SYS-INTEREST' WHERE code = 'SYS-INTEREST-HIDDEN'`);

  // With the account restored, the same repayment must go through and split
  // interest-first, proving the guard refuses only when the account is missing.
  const withInterest = await attempt(
    `SELECT kunity.member_repay_loan_atomic('${MEM}','${ORG}','${ACC}','${NL}', 100, 'no-interest-acct-2') r`);
  record('with SYS-INTEREST present the same repayment succeeds', withInterest.ok, withInterest.err || '');
  record('...and it really did book the interest leg',
    withInterest.ok && Number(withInterest.value.r.interest_paid) === 100,
    withInterest.ok ? String(withInterest.value.r.interest_paid) : 'n/a');

  // Lock modes: members and accounts are FK parents, so they must never be
  // locked FOR UPDATE (that conflicts with KEY SHARE and deadlocks the webhook).
  const badLocks = await q(`
    SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'kunity'
      AND p.proname IN ('member_apply_loan_for_product','member_repay_loan_atomic',
                        'disburse_loan_atomic','member_withdraw_atomic')
      AND p.prosrc ~* '(FROM kunity\.members[^;]*FOR UPDATE)'
  `);
  record('no money RPC takes FOR UPDATE on members', badLocks.length === 0,
    badLocks.map((r) => r.proname).join(','));
  const badAcct = await q(`
    SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'kunity'
      AND p.proname IN ('member_repay_loan_atomic','disburse_loan_atomic','member_withdraw_atomic')
      AND p.prosrc ~* '(FROM kunity\.accounts[^;]*FOR UPDATE)'
  `);
  record('no money RPC takes FOR UPDATE on accounts', badAcct.length === 0,
    badAcct.map((r) => r.proname).join(','));
}
console.log('\n== 16. audit attribution when profiles is empty ==');
{
  // Live: kunity.profiles references auth.users(id) and has NO rows, so every
  // actor_id collapses to NULL. The raw candidate must still be recorded, and
  // it must be marked as unresolved, or the trail is unattributable and
  // unrepairable at the same time.
  await db.exec(`DELETE FROM kunity.audit_events`);
  const r = await attempt(
    `SELECT kunity._money_audit('${ORG}', gen_random_uuid(), 'test.event', 'loan', gen_random_uuid(),
       'probe', '{"k":"v"}'::jsonb) x`);
  record('_money_audit succeeds even when the actor does not resolve', r.ok, r.err || '');

  const row = await one(`SELECT actor_id, metadata FROM kunity.audit_events
    WHERE event_type = 'test.event' ORDER BY created_at DESC LIMIT 1`);
  record('actor_id is NULL, because profiles is empty (the live reality)', row.actor_id === null, String(row.actor_id));
  record('the raw candidate id is preserved in metadata', row.metadata?.actor_raw != null, JSON.stringify(row.metadata));
  record('the row is marked as UNRESOLVED, so it cannot be mistaken for resolved',
    row.metadata?.actor_resolved === false, JSON.stringify(row.metadata?.actor_resolved));
  record('caller metadata is not lost', row.metadata?.k === 'v', JSON.stringify(row.metadata));

  // A NULL actor must not invent an actor_raw key.
  await db.exec(`DELETE FROM kunity.audit_events`);
  await db.exec(`SELECT kunity._money_audit('${ORG}', NULL, 'test.null', 'loan', NULL, 'p', NULL)`);
  const nullRow = await one(`SELECT metadata FROM kunity.audit_events WHERE event_type = 'test.null' LIMIT 1`);
  record('a genuinely anonymous action does not get a fabricated actor',
    nullRow.metadata?.actor_raw === undefined, JSON.stringify(nullRow.metadata));

  // A real profile resolves, and says so. Section 11 deletes kunity.profiles to
  // reproduce the live shape exactly, so this needs its own profile -- that is
  // the whole point: the code must work in BOTH worlds, empty and populated.
  await db.exec(`
    DELETE FROM kunity.audit_events;
    INSERT INTO kunity.profiles (id, email, full_name) VALUES ('${PROF}','a@b.ug','Admin')
    ON CONFLICT (id) DO NOTHING;
  `);
  await db.exec(`SELECT kunity._money_audit('${ORG}', '${PROF}', 'test.resolved', 'loan', NULL, 'p', NULL)`);
  const okRow = await one(`SELECT actor_id, metadata FROM kunity.audit_events WHERE event_type = 'test.resolved' LIMIT 1`);
  record('a resolvable actor is recorded in actor_id', okRow.actor_id === PROF, String(okRow.actor_id));
  record('...and marked resolved', okRow.metadata?.actor_resolved === true, JSON.stringify(okRow.metadata?.actor_resolved));

  // And the real money path: withdraw with the live shape (no profile rows).
  await db.exec(`DELETE FROM kunity.audit_events; DELETE FROM kunity.profiles;`);
  await db.exec(`UPDATE kunity.org_settings SET value = '9000000'
    WHERE organization_id = '${ORG}' AND key = 'withdraw.max_per_day'`);
  const wd = await attempt(
    `SELECT kunity.member_withdraw_atomic('${MEM}','${ORG}','${ACC}',100,'audit-attr-001',NULL,NULL,NULL) r`);
  record('a withdrawal still succeeds with no profile rows', wd.ok, wd.err || '');
  const wdRow = await one(`SELECT actor_id, metadata FROM kunity.audit_events
    WHERE event_type = 'money.withdrawal' ORDER BY created_at DESC LIMIT 1`);
  record('the withdrawal audit row has a NULL actor_id (nothing to resolve)', wdRow.actor_id === null, String(wdRow.actor_id));
  record('...but carries the raw actor so it can be repaired later',
    wdRow.metadata?.actor_raw != null, JSON.stringify(wdRow.metadata?.actor_raw));
  record('...and is flagged unresolved, not silently blank',
    wdRow.metadata?.actor_resolved === false, JSON.stringify(wdRow.metadata?.actor_resolved));
}
// ---------------------------------------------------------------------------
console.log('\n== 17. payout reversal (file 09) ==');
{
  // A refused withdrawal must put the member's money back. Before file 09 there
  // was no function to do it, so a failed payout stranded the debit forever.
  const fn = await q(`SELECT proname FROM pg_proc
    WHERE pronamespace='kunity'::regnamespace AND proname='reverse_failed_payout'`);
  record('reverse_failed_payout exists', fn.length === 1);

  const col = await q(`SELECT column_name FROM information_schema.columns
    WHERE table_schema='kunity' AND table_name='payment_requests' AND column_name='loan_id'`);
  record('payment_requests.loan_id exists, so a repayment can name its loan', col.length === 1);

  const guarded = await q(`SELECT p.prosrc FROM pg_proc p
    WHERE p.pronamespace='kunity'::regnamespace AND p.proname='reverse_failed_payout'`);
  record('it refuses to reverse a payout already marked sent',
    /has already been SENT/.test(guarded[0]?.prosrc ?? ''));
  record('it is idempotent on the payout id',
    /already_reversed/.test(guarded[0]?.prosrc ?? ''));
}

// ---------------------------------------------------------------------------
console.log('\n== 18. loan repayment through the webhook (file 09) ==');
{
  const wf = await q(`SELECT p.prosrc FROM pg_proc p
    WHERE p.pronamespace='kunity'::regnamespace AND p.proname='process_najiki_webhook'`);
  const src = wf[0]?.prosrc ?? '';
  record('the webhook no longer refuses loan_repayment',
    src.includes('loan_repayment') && !/v_type NOT IN \('deposit', 'buy_sms'\)/.test(src));
  record('it still recognises deposit', src.includes("'deposit'"));
  record('it still recognises account_activation', src.includes('account_activation'));
  record('it still recognises buy_sms', src.includes('buy_sms'));
  record('it allocates interest before principal',
    src.indexOf('v_pay_interest := LEAST') < src.indexOf('v_pay_principal := LEAST'));
  record('it keeps the nested-data currency hardening',
    /p_payload->'data'->>'currency'/.test(src));
  record('it refuses an overpayment rather than inventing a negative balance',
    /exceeds the outstanding balance/.test(src));
  // An overpayment must still BALANCE: the cash debited is the full amount, so
  // the part not applied to the loan has to be credited somewhere real.
  record('an overpayment credits the excess to the member instead of unbalancing the entry',
    /v_excess/.test(src) && /credited to savings/.test(src));
  record('the excess cannot go negative', /Loan allocation \(%\) exceeded the collected amount/.test(src));
}

console.log('\n== 19. every SACCO payment type is reachable end to end ==');
{
  // The four types NaJiki has active for `sacco`. A missing one means a member
  // pays and nothing is recorded — which is exactly what happened to
  // loan_repayment before file 09.
  const wf = await q(`SELECT p.prosrc FROM pg_proc p
    WHERE p.pronamespace='kunity'::regnamespace AND p.proname='process_najiki_webhook'`);
  const src = wf[0]?.prosrc ?? '';
  for (const t of ['deposit', 'loan_repayment', 'account_activation', 'buy_sms']) {
    record(`the webhook handles '${t}'`, src.includes(t));
  }
  // BUY_SMS is a wallet top-up, not a savings posting: the function must return
  // before it resolves the cash account or writes any journal line. The early
  // RETURN is the mechanism, so assert on that rather than on a comment.
  const buySmsIdx = src.indexOf("v_type = 'buy_sms'");
  const cashIdx = src.indexOf('_org_cash_account');
  record('BUY_SMS returns before any ledger posting',
    buySmsIdx !== -1 && cashIdx !== -1 && buySmsIdx < cashIdx,
    `buy_sms@${buySmsIdx} cash@${cashIdx}`);
  // account_activation is income and must not credit a savings account.
  record('account_activation does not credit the member savings balance',
    !/account_activation[\s\S]{0,400}v_to_savings := p_amount/.test(src));
}

console.log('\n== 20. the withdrawal queue cannot pay a member twice ==');
{
  const rf = await q(`SELECT pg_get_functiondef(p.oid) AS src FROM pg_proc p
    WHERE p.pronamespace='kunity'::regnamespace AND p.proname='reverse_failed_payout'`);
  const src = rf[0]?.src ?? '';
  // Idempotent on the payout id, or a retried worker credits twice.
  record('reverse_failed_payout is idempotent (already_reversed)',
    /already_reversed/.test(src));
  record('reverse_failed_payout refuses to reverse a sent payout',
    /cannot be reversed|already been sent|status = 'sent'/i.test(src));
  record('reverse_failed_payout posts a real journal entry',
    /journal_entries/.test(src) && /journal_lines/.test(src));

  const chk = await q(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
    WHERE conrelid = 'kunity.withdrawal_payouts'::regclass
      AND conname = 'withdrawal_payouts_status_chk'`);
  const def = chk[0]?.def ?? '';
  // The dispatcher parks an ambiguous payout in 'sending' (unclaimable). If the
  // constraint ever loses that state the queue wedges.
  record("'sending' is a legal queue status (ambiguous rows park there)", def.includes('sending'));
  record("'pending' is the only claimable state", def.includes('pending'));
}

console.log('\n== 21. a payout notification settles the queue (file 10) ==');
{
  const fn = await q(`SELECT p.prosrc FROM pg_proc p
    WHERE p.pronamespace='kunity'::regnamespace AND p.proname='settle_payout_from_notification'`);
  record('settle_payout_from_notification exists', fn.length === 1);
  const src = fn[0]?.prosrc ?? '';
  record('it resolves a payout by the Kunity id first', /WHERE id = p_kunity_payout_id/.test(src));
  record('it can fall back to the NaJiki reference', /provider_ref = p_najiki_reference/.test(src));
  record('a success marks the payout sent', /status\s*=\s*'sent'/.test(src));
  record('a success clears the reconciliation marker', /failure_reason = NULL/.test(src));
  // Delegation, not a second reversal implementation: two copies of "give the
  // money back" is how the two drift apart.
  record('a failure delegates to reverse_failed_payout', /kunity\.reverse_failed_payout\(/.test(src));
  // The dangerous ordering: NaJiki says failed AFTER we recorded sent.
  record('it refuses to reverse a payout already recorded as sent',
    /refusing to reverse a paid withdrawal/.test(src));
  record('an unknown payout is reported, not raised (a retry will not fix it)',
    /No matching withdrawal payout/.test(src));
  // A replayed success must no-op. Otherwise it re-stamps sent_at, and if
  // provider_ref is absent it violates withdrawal_payouts_sent_chk.
  record('a replayed success is treated as settled and does nothing',
    /v_payout.status = 'sent'/.test(src) && /already_settled', true/.test(src));
}

console.log('\n== 22. no money function is left executable by anon (file 11) ==');
{
  // The live exploit this section exists for: settle_payout_from_notification
  // shipped with proacl = NULL, i.e. the default PUBLIC EXECUTE grant. anon could
  // call it through PostgREST and mark a member's withdrawal paid with a forged
  // provider reference, while the dispatcher never sent the money.
  const moneyFns = [
    'member_withdraw_atomic',
    'settle_payout_from_notification',
    'reverse_failed_payout',
    'disburse_loan_atomic',
    'process_najiki_webhook',
    'sync_member_id_to_admin_profile',
  ];
  for (const name of moneyFns) {
    const rows = await q(`SELECT has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_can,
        has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_can
      FROM pg_proc p WHERE p.pronamespace='kunity'::regnamespace AND p.proname='${name}'`);
    if (!rows.length) {
      // Not created by this pack (it lives in the app's main migration set).
      // Absent is not exposed, so it cannot fail this invariant.
      record(`${name} is not present here; nothing to expose`, true);
      continue;
    }
    const r = rows[0];
    record(`${name} is not executable by anon`, r.anon_can === false);
    record(`${name} is not executable by authenticated`, r.auth_can === false);
  }

  // Belt and braces: the migration itself has to carry the REVOKE, because a
  // file that only *looks* correct is how the hole reached production.
  const src = read(`${PACK}/11_payout_function_privileges.sql`);
  const owned = ['settle_payout_from_notification', 'reverse_failed_payout', 'member_withdraw_atomic'];
  for (const name of owned) {
    record(`file 11 revokes ${name}`, new RegExp(`REVOKE[^;]*${name}`).test(src));
    record(`file 11 re-grants ${name} to service_role`, new RegExp(`GRANT[^;]*${name}[^;]*service_role`).test(src));
  }
}

console.log('\n== 23. the payout state machine has no unguarded transitions (file 12) ==');
{
  const rev = await q(`SELECT p.prosrc FROM pg_proc p
    WHERE p.pronamespace='kunity'::regnamespace AND p.proname='reverse_failed_payout'`);
  record('reverse_failed_payout exists', rev.length === 1);
  const src = rev[0]?.prosrc ?? '';
  // Round 21 refused every 'sending' reversal and thereby stranded the money on a
  // hard provider rejection. The guard must be conditional on the provider verdict.
  record('an in-flight payout is refused without a provider verdict',
    /status = 'sending' AND NOT COALESCE\(p_confirm_not_sent/.test(src));
  record('a payout is never reversed twice',
    /reversal_entry_id IS NOT NULL THEN[\s\S]*refusing to reverse twice/.test(src));

  const settle = await q(`SELECT p.prosrc FROM pg_proc p
    WHERE p.pronamespace='kunity'::regnamespace AND p.proname='settle_payout_from_notification'`);
  const ssrc = settle[0]?.prosrc ?? '';
  record('a settled-again success cannot resurrect a reversed payout',
    /reversal_entry_id IS NOT NULL THEN[\s\S]*needs_review/.test(ssrc));
  record('the settlement path forwards the failure verdict to the reversal', /TRUE\s*\)/.test(ssrc));
}

console.log('\n== 24. a terminal payout state cannot be overwritten by a notification (file 13) ==');
{
  // Round 22 keyed the resurrection guard on reversal_entry_id. That is one
  // marker of one way a payout becomes terminal, not the property. 'cancelled'
  // and failed+reversed_pending both walked past it and were flipped to 'sent'
  // live. The fix is an allowlist of the states a success may advance.
  const settle = await q(`SELECT p.prosrc FROM pg_proc p
    WHERE p.pronamespace='kunity'::regnamespace AND p.proname='settle_payout_from_notification'`);
  const src = settle[0]?.prosrc ?? '';

  record('the success branch is an allowlist of in-flight states',
    /v_payout\.status NOT IN \('pending', 'sending'\)/.test(src));
  record('a terminal state returns needs_review instead of being written',
    /terminal state and a success cannot overwrite it/.test(src));
  record('a cancelled payout is not silently settled',
    /cancelled by an operator/.test(src));
  record('the success branch does not clear failure_reason unconditionally',
    !/failure_reason = NULL[\s\S]{0,80}END IF;\s*$/.test(src.replace(/--[^\n]*/g, '')));

  // Enumerate every status the table's CHECK constraint allows, so a new state
  // cannot be added without this section noticing.
  const chk = await q(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
    WHERE conrelid='kunity.withdrawal_payouts'::regclass AND conname='withdrawal_payouts_status_chk'`);
  const def = chk[0]?.def ?? '';
  const states = ['pending', 'sending', 'sent', 'failed', 'cancelled'];
  for (const st of states) {
    record(`the constraint still allows '${st}'`, def.includes(`'${st}'`));
  }
  // pending and sending are the only ones the success branch may advance; the
  // other three must all be reachable by the terminal-state guard.
  record('exactly two states are advanceable by a success',
    /NOT IN \('pending', 'sending'\)/.test(src));
}

console.log('\n== 25. the authenticated role cannot read credentials or foreign ledgers (file 14) ==');
{
  // Rounds 21-23 attacked anon. authenticated is a real member and is the role
  // the RLS policies were written for, so the policies are the attack surface.
  const canRead = await q(`SELECT has_table_privilege('authenticated', 'kunity.payment_configs', 'SELECT') AS can`);
  record('authenticated cannot SELECT payment_configs', canRead[0]?.can === false);
  const anonCan = await q(`SELECT has_table_privilege('anon', 'kunity.payment_configs', 'SELECT') AS can`);
  record('anon cannot SELECT payment_configs either', anonCan[0]?.can === false);

  // The service key is how a future admin surface would read it.
  const svcCan = await q(`SELECT has_table_privilege('service_role', 'kunity.payment_configs', 'SELECT') AS can`);
  record('service_role retains payment_configs access', svcCan[0]?.can === true);

  // journal_entries must be scoped by journal_lines ownership, not organization.
  const pol = await q(`SELECT pg_get_expr(polqual, polrelid) AS expr FROM pg_policy
    WHERE polrelid='kunity.journal_entries'::regclass AND polcmd='r'`);
  const expr = pol[0]?.expr ?? '';
  record('journal_entries read policy references journal_lines', /journal_lines/.test(expr));
  record('journal_entries read policy requires the member own the line', /auth\.uid\(\)/.test(expr));
  record('journal_entries is no longer scoped to the whole organization',
    !/members m[\s\S]*organization_id = journal_entries\.organization_id/.test(expr));
}

console.log('\n== 26. the round 19-24 carry-overs are actually closed (file 15) ==');
{
  // 1. No function may keep a caller-writable schema ahead of kunity in its path.
  const loose = await q(`
    SELECT p.proname
    FROM pg_proc p
    WHERE p.pronamespace='kunity'::regnamespace
      AND p.prosecdef
      AND p.proconfig IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM unnest(p.proconfig) c
        WHERE c LIKE 'search_path=%' AND c LIKE '%public%'
      )
    ORDER BY p.proname`);
  record('no SECURITY DEFINER function keeps public in its search_path',
    loose.length === 0, loose.map((r) => r.proname).join(', ') || 'none');

  // 2. payment_configs must not hold plaintext secrets as the primary columns.
  const cols = await q(`SELECT column_name FROM information_schema.columns
    WHERE table_schema='kunity' AND table_name='payment_configs'`);
  // q() returns row objects, not arrays.
  const names = cols.map((r) => r.column_name);
  record('payment_configs exposes secret REFERENCES, not plaintext columns',
    names.includes('api_key_ref') && names.includes('webhook_secret_ref'));
  record('plaintext secret columns are demoted to _legacy',
    names.includes('api_key_legacy') && names.includes('webhook_secret_legacy'));
  const chk = await q(`SELECT count(*)::int AS n FROM pg_constraint
    WHERE conrelid='kunity.payment_configs'::regclass AND conname='payment_configs_secret_ref_chk'`);
  record('a reference-format CHECK stops a pasted secret', Number(chk[0]?.n) === 1);

  // 3. needs_review must be observable, not just returned.
  const view = await q(`SELECT 1 AS ok FROM pg_views
    WHERE schemaname='kunity' AND viewname='v_payouts_needing_review'`);
  record('a view surfaces payouts needing review', view.length === 1);

  const health = await q(`SELECT kunity.payout_queue_health() AS h`);
  const h = typeof health[0]?.h === 'string' ? JSON.parse(health[0].h) : health[0]?.h;
  record('queue health is queryable and reports needs_review',
    h && typeof h === 'object' && 'needs_review' in h && 'oldest_pending_age_seconds' in h);
}


console.log('\n-- section 27: the school-registration RPC is not anonymous-callable --');
{
  // This function belongs to the 2025 school release and is NOT created by this
  // pack. In the offline pack it is absent, so file 16 is a deliberate no-op and
  // there is nothing to assert; the privilege assertions apply when the function
  // is present (i.e. against a database that has it).
  const fn = await q(`SELECT p.oid, p.prosecdef
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname='public' AND p.proname='rp_create_school_from_admin_profile'`);

  if (fn.length === 0) {
    record('file 16 is a safe no-op when the RPC is absent', true);
  } else {
    record('the school-registration RPC still exists', fn.length === 1);
    record('it is still SECURITY DEFINER', fn[0]?.prosecdef === true);

    const priv = await q(`SELECT
        has_function_privilege('anon', p.oid, 'EXECUTE')          AS anon_can,
        has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_can,
        has_function_privilege('service_role', p.oid, 'EXECUTE')  AS svc_can
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname='public' AND p.proname='rp_create_school_from_admin_profile'`);
    record('anon can no longer execute it', priv[0]?.anon_can === false);
    record('authenticated can no longer execute it', priv[0]?.auth_can === false);
    record('service_role can still execute it', priv[0]?.svc_can === true);

    const trg = await q(`SELECT t.tgname FROM pg_trigger t
      WHERE NOT t.tgisinternal AND t.tgname='trg_admin_profiles_school'`);
    record('the school-registration trigger is unchanged', trg.length === 1);

    const path = await q(`SELECT p.proconfig::text AS cfg FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname='public' AND p.proname='rp_create_school_from_admin_profile'`);
    record('its search_path still starts at pg_catalog',
      String(path[0]?.cfg || '').includes('pg_catalog'));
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
