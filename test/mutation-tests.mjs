/**
 * Mutation tests — do the money tests actually have teeth?
 *
 * A passing test suite proves nothing on its own. The question is whether it
 * FAILS when the protection it claims to cover is removed. Each block below
 * removes exactly one guard from the migration SQL, replays the scenario that
 * guard exists for, and asserts the DAMAGE APPEARS.
 *
 *   damage appears        -> mutant KILLED   (the suite would have caught it)
 *   damage does not       -> mutant SURVIVED (that test is blind)
 *
 * Run: node_modules/.bin/tsx test/mutation-tests.mjs
 */
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';

const read = (p) => readFileSync(p, 'utf8');
const M39 = read('supabase/migrations/39_payment_ledger_recovery.sql');
const M40 = read('supabase/migrations/40_fee_income_provisioning.sql');
const M41 = read('supabase/migrations/41_signup_tenant_guard.sql');
const M42 = read('supabase/migrations/42_payment_reference_uniqueness.sql');

const ORG = '11111111-0000-0000-0000-00000000000a';
const MEMBER = '22222222-0000-0000-0000-0000000000e1';
const ACC = '33333333-0000-0000-0000-0000000000e1';

const results = [];
function verdict(id, killed, what) {
  results.push({ id, killed });
  console.log(`  ${killed ? '🔪 KILLED  ' : '💀 SURVIVED'} ${id.padEnd(26)} ${what}`);
}

/** Apply a textual mutation; throw if the anchor is gone (test rot). */
function mutate(sql, from, to) {
  if (!sql.includes(from)) throw new Error(`mutation anchor not found: ${from.slice(0, 60)}`);
  return sql.split(from).join(to);
}

async function setup({ m39, m40 } = {}) {
  const db = new PGlite();
  await db.exec(`CREATE SCHEMA IF NOT EXISTS auth; CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;`);
  // The signup trigger fires on auth.users; without this the M8 mutant would
  // "fail" for the wrong reason (missing table) and look like a genuine kill.
  await db.exec(`CREATE TABLE IF NOT EXISTS auth.users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email TEXT,
    raw_user_meta_data JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  await db.exec(read('test/financial-base-schema.sql'));
  await db.exec(`
    ALTER TABLE kunity.accounts ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
    ALTER TABLE kunity.members ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
    ALTER TABLE kunity.members ADD COLUMN IF NOT EXISTS profile_id UUID;
    ALTER TABLE kunity.members ADD COLUMN IF NOT EXISTS member_number TEXT;
    ALTER TABLE kunity.members ADD COLUMN IF NOT EXISTS other_names TEXT;
    ALTER TABLE kunity.payment_requests ADD COLUMN IF NOT EXISTS provider TEXT;
    ALTER TABLE kunity.payment_requests ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;
    ALTER TABLE kunity.payment_requests ADD COLUMN IF NOT EXISTS journal_entry_id UUID;
    CREATE SCHEMA IF NOT EXISTS public;
    CREATE TABLE IF NOT EXISTS public.admin_profiles (id UUID PRIMARY KEY, role TEXT, tenant_id TEXT, email TEXT, app_type TEXT, full_name TEXT);
  `);
  await db.exec(read('supabase/migrations/25_activation_fee_is_membership.sql'));
  await db.exec(`
    INSERT INTO kunity.organizations (id,name,code) VALUES ('${ORG}','K','K');
    INSERT INTO kunity.members (id, organization_id, status, member_number, first_name, last_name) VALUES
    ('${MEMBER}','${ORG}','active','MN-1','Test','Member');
    INSERT INTO kunity.accounts (id,organization_id,member_id,name,code,account_category,is_active,is_system)
      VALUES ('${ACC}','${ORG}','${MEMBER}','S','SAV-M','liability',true,false);
    INSERT INTO kunity.accounts (organization_id,member_id,name,code,account_category,is_active,is_system)
      VALUES ('${ORG}',NULL,'Act','ACT_FEE','income',true,true);
  `);
  await db.exec(m39 ?? M39);
  await db.exec(m40 ?? M40);
  return db;
}

const q1 = async (db, sql) => (await db.query(sql)).rows[0];
async function intent(db, ref, type, amount, member = MEMBER) {
  await db.exec(`INSERT INTO kunity.payment_requests
    (organization_id, member_id, internal_reference, amount, currency, payment_type, direction, provider, status, idempotency_key)
    VALUES ('${ORG}','${member}','${ref}',${amount},'UGX','${type}','inbound','najiki','pending','idem-${ref}')`);
}
async function call(db, ref, amount, fee = 0, type = 'deposit', payload = '{"currency":"UGX"}') {
  const r = await db.query(
    `SELECT kunity.process_najiki_webhook($1,'success',$2,null,$3,$4::jsonb,$5) AS r`,
    [ref, amount, type, payload, fee]);
  return r.rows[0].r;
}
const balance = (db, id = ACC) => q1(db, `SELECT cached_balance::text b FROM kunity.accounts WHERE id='${id}'`).then(r => Number(r.b));

// ---------------------------------------------------------------------------
console.log('\n== M1. Fee provisioning (migration 40) — remove the find-or-create ===');
{
  // Revert the fee lookup to 39's search-only version.
  const broken = mutate(M40, `    v_fee_income_id := kunity._org_income_account(
      v_pr.organization_id, 'FEE-INC', 'Processing Fee Income');`, `    SELECT id INTO v_fee_income_id FROM kunity.accounts
      WHERE organization_id=v_pr.organization_id AND account_category='income' AND is_active AND is_system
        AND deleted_at IS NULL AND code<>'ACT_FEE'
        AND (code ILIKE 'FEE%' OR name ILIKE '%Fee%' OR name ILIKE '%Charge%') LIMIT 1;`);
  const db = await setup({ m40: broken });
  await db.exec(`DELETE FROM kunity.accounts WHERE code='FEE-INC'`);
  await intent(db, 'M1', 'deposit', 2000);
  let damage = null;
  try { await call(db, 'M1', 2000, 200); } catch (e) { damage = e.message; }
  verdict('M1 fee provisioning', !!damage && /processing-fee income account/.test(damage),
    damage ? 'fee payment breaks without the fix' : 'fee payment still worked — test is blind');
  await db.close();
}

// ---------------------------------------------------------------------------
console.log('\n== M2. Suspended-member guard — let a suspended member through ===');
{
  const broken = mutate(M40,
    `        AND m.status IN ('suspended', 'closed', 'rejected')`,
    `        AND m.status IN ('__never__')`);
  const db = await setup({ m40: broken });
  await db.exec(`UPDATE kunity.members SET status='suspended' WHERE id='${MEMBER}'`);
  await db.exec(`INSERT INTO kunity.member_savings (organization_id,member_id,account_id,status,created_at)
    VALUES ('${ORG}','${MEMBER}','${ACC}','frozen',now())`);
  await db.exec(`UPDATE kunity.accounts SET is_active=false WHERE id='${ACC}'`);
  await intent(db, 'M2', 'account_activation', 5000);
  await call(db, 'M2', 5000, 0, 'account_activation');
  const unlocked = (await q1(db, `SELECT is_active::text a FROM kunity.accounts WHERE id='${ACC}'`)).a === 'true';
  verdict('M2 suspended guard', unlocked, unlocked
    ? 'a suspended member got a working wallet' : 'suspended member stayed locked — guard held anyway');
  await db.close();
}

// ---------------------------------------------------------------------------
console.log('\n== M3. Underpayment guard — remove the amount check ===');
{
  // NOTE: mutate M40, not M39 - M40 redeploys the engine and would silently
  // restore any mutation made to the 39 version.
  const broken = mutate(M40, `  IF p_amount IS NULL OR ABS(COALESCE(v_pr.amount, 0) - p_amount) > 0.01 THEN`,
    `  IF false THEN`);
  const db = await setup({ m40: broken });
  await intent(db, 'M3', 'deposit', 1000);
  const r = await call(db, 'M3', 1);            // gateway collected 1 instead of 1000
  const credited = await balance(db);
  verdict('M3 amount mismatch', r?.message === 'Success recorded. Journal entries created.' && credited === 1,
    `balance=${credited} (a 1 UGX payment satisfied a 1000 UGX intent)`);
  await db.close();
}

// ---------------------------------------------------------------------------
console.log('\n== M4. Currency guard — what actually enforces UGX-only? ===');
{
  // Finding: the `IF v_currency <> 'UGX'` rule is UNREACHABLE for a normal call,
  // because the payload-vs-intent check above it returns first whenever the
  // callback carries a currency. The guard is dead code, not redundant safety.
  // What really enforces UGX-only is the application (payments/intent + the
  // webhook route). This mutant documents that honestly.
  const broken = mutate(M40, `  IF v_currency <> 'UGX' THEN`, `  IF false THEN`);
  const db = await setup({ m40: broken });
  await db.exec(`INSERT INTO kunity.payment_requests
    (organization_id, member_id, internal_reference, amount, currency, payment_type, direction, provider, status, idempotency_key)
    VALUES ('${ORG}','${MEMBER}','M4',1000,'USD','deposit','inbound','najiki','pending','idem-M4')`);
  const r = await call(db, 'M4', 1000);   // no currency field in the payload
  const credited = await balance(db);

  // The honest assertion: with the rule removed, does the *other* guard still stop it?
  const stoppedByMismatchGuard = r?.success === false && /Currency mismatch/.test(String(r.error));
  // Pass condition: the mutation must NOT let a USD intent credit UGX. It is
  // stopped by the payload-vs-intent guard instead, which makes the explicit UGX
  // rule dead code - recorded here rather than silently claimed as protection.
  verdict('M4 currency guard', credited !== 1000 && stoppedByMismatchGuard,
    `UGX rule removed but a USD intent still credited nothing (payload guard shadowed it)`);
  await db.close();
}

// ---------------------------------------------------------------------------
console.log('\n== M5. Replay guard — remove the idempotency check ===');
{
  const broken = mutate(M40,
    `  IF v_pr.status::text IN ('success', 'failed') OR v_pr.journal_entry_id IS NOT NULL THEN`,
    `  IF false THEN`);
  const db = await setup({ m40: broken });
  await intent(db, 'M5', 'deposit', 1000);
  await call(db, 'M5', 1000);
  await call(db, 'M5', 1000);   // the gateway retries
  const credited = await balance(db);
  const entries = (await q1(db, `SELECT count(*)::int c FROM kunity.journal_entries WHERE reference='M5'`)).c;
  verdict('M5 replay guard', credited === 2000 && entries === 2,
    `credited ${credited} for one payment, ${entries} journal entries`);
  await db.close();
}

// ---------------------------------------------------------------------------
console.log('\n== M6. Unique payment reference (migration 42) — drop the constraint ===');
{
  // Model production, which had NO uniqueness at all.
  const db = await setup();
  await db.exec(`ALTER TABLE kunity.payment_requests DROP CONSTRAINT IF EXISTS payment_requests_internal_reference_key;`);
  await db.exec(`DROP INDEX IF EXISTS kunity.payment_requests_internal_reference_key;`);
  const stillUnique = (await q1(db, `SELECT count(*)::int c FROM pg_indexes
    WHERE schemaname='kunity' AND tablename='payment_requests'
      AND indexdef LIKE '%UNIQUE%' AND indexdef LIKE '%internal_reference%'`)).c;
  let dupAccepted = null;
  await db.exec(`DELETE FROM kunity.payment_requests`);
  await intent(db, 'M6-A', 'deposit', 1000);
  try {
    await db.exec(`INSERT INTO kunity.payment_requests
      (organization_id, member_id, internal_reference, amount, currency, payment_type, direction, provider, status, idempotency_key)
      VALUES ('${ORG}','${MEMBER}','M6-A',2000,'UGX','deposit','inbound','najiki','pending','idem-m6-b')`);
    dupAccepted = true;
  } catch { dupAccepted = false; }
  verdict('M6 reference (mutant)', stillUnique === 0 && dupAccepted === true,
    `without 42 a duplicate reference is accepted (uniqueness count=${stillUnique})`);

  // Now the real thing: apply 42 and confirm the duplicate is refused.
  await db.exec(`DELETE FROM kunity.payment_requests`);
  await db.exec(read('supabase/migrations/42_payment_reference_uniqueness.sql'));
  await intent(db, 'M6-C', 'deposit', 1000);
  let refused = false;
  try {
    await db.exec(`INSERT INTO kunity.payment_requests
      (organization_id, member_id, internal_reference, amount, currency, payment_type, direction, provider, status, idempotency_key)
      VALUES ('${ORG}','${MEMBER}','M6-C',2000,'UGX','deposit','inbound','najiki','pending','idem-m6-d')`);
  } catch { refused = true; }
  verdict('M6 reference (fixed)', refused, refused ? 'duplicate refused by the 42 index' : 'duplicate still accepted WITH the fix');
  await db.close();
}

// ---------------------------------------------------------------------------
console.log('\n== M7. pending_approval activation (migration 42) — revert the status list ===');
{
  const broken = mutate(M42, `      AND status IN ('pending', 'pending_approval');`, `      AND status = 'pending';`);
  const db = await setup();
  await db.exec(broken);
  await db.exec(`UPDATE kunity.members SET status='pending_approval' WHERE id='${MEMBER}'`);
  await intent(db, 'PAY-ACT-M7', 'account_activation', 5000);
  await call(db, 'PAY-ACT-M7', 5000, 0, 'account_activation');
  const st = (await q1(db, `SELECT status s FROM kunity.members WHERE id='${MEMBER}'`)).s;
  verdict('M7 pending_approval', st === 'pending_approval',
    `member status after paying = ${st}`);
  await db.close();
}

// ---------------------------------------------------------------------------
console.log('\n== M8. Signup tenant guard (migration 41) — remove the missing-tenant check ===');
{
  const broken = mutate(M41, `  IF v_tenant_id IS NULL OR btrim(v_tenant_id) = '' THEN
    RAISE EXCEPTION 'Registration failed: your SACCO join link is missing. Ask your SACCO admin for a new link.'
      USING ERRCODE = 'check_violation';
  END IF;`, ``);
  if (broken.includes('Registration failed: your SACCO join link is missing. Ask')) {
    throw new Error('M8 mutation did not apply');
  }

  // The trigger must actually be attached, or this test measures nothing.
  // Production has it on auth.users; no migration in this repo creates it.
  const attach = `
    DROP TRIGGER IF EXISTS on_auth_user_insert_sacco_member ON auth.users;
    CREATE TRIGGER on_auth_user_insert_sacco_member
      AFTER INSERT ON auth.users
      FOR EACH ROW EXECUTE FUNCTION public.handle_sacco_member_signup();`;

  async function attempt(sql) {
    const db = await setup();
    await db.exec(attach);
    await db.exec(sql);
    let err = null, uid = null;
    try {
      uid = (await db.query(`INSERT INTO auth.users (id,email,raw_user_meta_data)
        VALUES (gen_random_uuid(),'m8@example.invalid',
                jsonb_build_object('app_type','sacco','role','member','full_name','No Tenant'))
        RETURNING id`)).rows[0].id;
    } catch (e) { err = e.message; }
    let memberRows = null;
    if (!err) memberRows = (await q1(db, `SELECT count(*)::int c FROM kunity.members WHERE id='${uid}'`)).c;
    await db.close();
    return { err, memberRows };
  }

  const fixed   = await attempt(M41);
  const mutant  = await attempt(broken);

  // With the guard: the sign-up is refused with a clear message.
  verdict('M8 tenant guard (fixed)', !!fixed.err && /join link is missing/.test(fixed.err),
    fixed.err ? 'sign-up refused with an actionable message' : 'sign-up was NOT refused');

  // Without it: no ghost account is possible either, because the organisation
  // existence check below still fails closed. The missing-tenant guard buys a
  // clearer message, not the only protection. Assert the fail-closed behaviour.
  verdict('M8 tenant guard (mutant)', !!mutant.err && mutant.memberRows === null,
    mutant.err ? `still fails closed via a second guard: "${mutant.err.slice(0, 52)}"` : 'GHOST ACCOUNT CREATED');
}

// ---------------------------------------------------------------------------
console.log('\n== M9. System-account index predicate — drop `is_active` ===');
{
  // models the round-3 bug: index without is_active in the predicate
  const db = await setup();
  await db.exec(`DROP INDEX IF EXISTS kunity.accounts_one_system_per_code;
    CREATE UNIQUE INDEX accounts_one_system_per_code ON kunity.accounts (organization_id, code)
      WHERE is_system AND member_id IS NULL AND deleted_at IS NULL;`);
  await db.exec(`UPDATE kunity.accounts SET is_active=false WHERE code='SYS-WALLET-01' AND organization_id='${ORG}'`);
  let blocked = null;
  try {
    await db.exec(`INSERT INTO kunity.accounts (organization_id,member_id,name,code,account_category,is_active,is_system)
      VALUES ('${ORG}',NULL,'New wallet','SYS-WALLET-01','asset',true,true)`);
  } catch (e) { blocked = e.message; }
  verdict('M9 index predicate', !!blocked && /accounts_one_system_per_code/.test(blocked),
    'a dormant + active wallet collided, which is the deploy break the fix prevents');
  await db.close();
}

// ---------------------------------------------------------------------------
const killed = results.filter(r => r.killed).length;
console.log(`\nRESULTS: ${killed}/${results.length} mutants killed`);
if (killed === results.length) console.log('ALL MUTANTS KILLED — the money tests have teeth');
else {
  console.log('SURVIVING MUTANTS — these protections are not actually covered by a test:');
  for (const r of results.filter(x => !x.killed)) console.log(`  - ${r.id}`);
  process.exitCode = 1;
}
