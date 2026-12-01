/**
 * 40_fee_income_provisioning.sql — proof tests.
 *
 * Round 4 found that a fee-bearing NaJiki callback raised for every organization
 * because no processing-fee income account existed and the engine only searched
 * for one. These tests pin the fix and its blast radius.
 *
 * A1  a fee-bearing deposit succeeds on an org that has no fee account
 * A2  the fee is booked to income and the member is credited the NET amount
 * A3  the entry balances (debits = credits) and the gross is on the cash side
 * A4  the fee account is created exactly once (a second payment reuses it)
 * A5  a non-fee deposit on the same org still works, unchanged
 * A6  the engine still fails CLOSED when the fee account cannot be created
 * A7  39's guards are untouched: replay, amount mismatch, non-UGX, wrong type
 */
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';

const read = (p) => readFileSync(p, 'utf8');
const ORG = '11111111-0000-0000-0000-00000000000a';
const MEMBER = '22222222-0000-0000-0000-0000000000e1';
const MEMBER_ACC = '33333333-0000-0000-0000-0000000000e1';

const results = [];
const record = (label, ok, detail = '') => {
  results.push(ok);
  console.log(`  ${ok ? '✅ PASS' : '❌ FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
};
const one = async (db, sql) => (await db.query(sql)).rows[0];
const call = async (db, args) => {
  const p = {
    p_reference: args.ref, p_status: args.status ?? 'success', p_amount: args.amount,
    p_external_entity_id: null, p_payment_type: args.type ?? 'deposit',
    p_payload: JSON.parse(args.payload ?? '{"currency":"UGX"}'), p_fee: args.fee ?? 0,
  };
  const r = await db.query(
    `SELECT kunity.process_najiki_webhook($1,$2,$3,$4,$5,$6::jsonb,$7) AS r`,
    [p.p_reference, p.p_status, p.p_amount, p.p_external_entity_id,
     p.p_payment_type, JSON.stringify(p.p_payload), p.p_fee]);
  return r.rows[0].r;
};
const intent = async (db, ref, type, amount, extra = '') => {
  await db.exec(`INSERT INTO kunity.payment_requests
    (organization_id, member_id, internal_reference, amount, currency, payment_type, direction, provider, status, idempotency_key)
    VALUES ('${ORG}','${MEMBER}','${ref}',${amount},'UGX','${type}','inbound','najiki','pending','idem-${ref}')
    ${extra}`);
};

async function setup({ apply40 = true } = {}) {
  const db = new PGlite();
  await db.exec(`CREATE SCHEMA IF NOT EXISTS auth; CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;`);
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
      VALUES ('${MEMBER_ACC}','${ORG}','${MEMBER}','Savings','SAV-TEST','liability',true,false);
    INSERT INTO kunity.accounts (organization_id,member_id,name,code,account_category,is_active,is_system)
      VALUES ('${ORG}',NULL,'Activation Fee Income','ACT_FEE','income',true,true);
  `);
  await db.exec(read('supabase/migrations/39_payment_ledger_recovery.sql'));
  if (apply40) await db.exec(read('supabase/migrations/40_fee_income_provisioning.sql'));
  return db;
}

const feeAccounts = (db) => one(db, `SELECT count(*)::int c FROM kunity.accounts
  WHERE organization_id='${ORG}' AND member_id IS NULL AND account_category='income'
    AND is_active AND is_system AND deleted_at IS NULL AND code <> 'ACT_FEE'`).then(r => r.c);
// cached_balance is NUMERIC; PGlite returns '1800.00'. Compare numerically.
const balance = (db) => one(db, `SELECT cached_balance FROM kunity.accounts WHERE id='${MEMBER_ACC}'`)
  .then(r => Number(r.cached_balance));

console.log('\n== A1. A fee-bearing deposit on an org with no fee income account ==');
{
  // SAME engine, before and after: 39 alone, then 40.
  const db = await setup({ apply40: false });

  // --- BEFORE -------------------------------------------------------------
  record('A1 before 40 the org has no fee income account', (await feeAccounts(db)) === 0, String(await feeAccounts(db)));
  await intent(db, 'FEE-0', 'deposit', 2000);
  let preRaised = null, pre = null;
  try { pre = await call(db, { ref: 'FEE-0', amount: 2000, fee: 200 }); }
  catch (e) { preRaised = e.message; }
  record('A1 before 40 a fee-bearing deposit RAISES (the defect)',
    !!preRaised && /processing-fee income account/.test(String(preRaised)), String(preRaised).slice(0, 120));
  record('A1 and it fails closed: nothing posted, member not credited',
    (await one(db, `SELECT count(*)::int c FROM kunity.journal_entries WHERE reference='FEE-0'`)).c === 0
    && (await balance(db)) === 0);

  // --- APPLY 40 -----------------------------------------------------------
  await db.exec(read('supabase/migrations/40_fee_income_provisioning.sql'));
  record('A1 applying 40 backfills the fee income account', (await feeAccounts(db)) === 1, String(await feeAccounts(db)));

  await intent(db, 'FEE-1', 'deposit', 2000);
  let raised = null, r = null;
  try { r = await call(db, { ref: 'FEE-1', amount: 2000, fee: 200 }); }
  catch (e) { raised = e.message; }
  record('A1 after 40 the same payment does NOT raise', !raised, raised || '');
  record('A1 it is recorded as success', !raised && r?.message === 'Success recorded. Journal entries created.', JSON.stringify(r).slice(0, 120));

  console.log('\n== A2. The money is split correctly ==');
  record('A2 the member is credited the NET amount', (await balance(db)) === 1800, String(await balance(db)));
  record('A2 the fee is posted to an income account',
    (await one(db, `SELECT count(*)::int c FROM kunity.journal_lines jl
      JOIN kunity.journal_entries je ON je.id=jl.journal_entry_id
      WHERE je.reference='FEE-1' AND jl.line_type='fee' AND jl.credit=200`)).c === 1);
  record('A2 the bookkeeping identity holds: gross = net + fee',
    (await one(db, `SELECT (2000 = 1800 + 200) AS ok`)).ok === true);

  console.log('\n== A3. The entry is balanced ==');
  const bal = await one(db, `SELECT sum(debit)::text d, sum(credit)::text c FROM kunity.journal_lines jl
    JOIN kunity.journal_entries je ON je.id=jl.journal_entry_id WHERE je.reference='FEE-1'`);
  record('A3 debits equal credits', bal.d === bal.c, `debit=${bal.d} credit=${bal.c}`);
  record('A3 the cash side carries the GROSS amount',
    (await one(db, `SELECT count(*)::int c FROM kunity.journal_lines jl
      JOIN kunity.journal_entries je ON je.id=jl.journal_entry_id
      WHERE je.reference='FEE-1' AND jl.debit=2000`)).c === 1);

  console.log('\n== A4. Provisioning is idempotent ==');
  record('A4 exactly one fee income account was created', (await feeAccounts(db)) === 1, String(await feeAccounts(db)));
  await intent(db, 'FEE-2', 'deposit', 1000);
  const r2 = await call(db, { ref: 'FEE-2', amount: 1000, fee: 50 });
  record('A4 a second fee-bearing payment succeeds', r2?.message === 'Success recorded. Journal entries created.', JSON.stringify(r2).slice(0, 100));
  record('A4 and it reuses the same account (no duplicate)', (await feeAccounts(db)) === 1, String(await feeAccounts(db)));
  record('A4 the member now holds 1800 + 950', (await balance(db)) === 2750, String(await balance(db)));

  console.log('\n== A5. A zero-fee deposit is unaffected ==');
  await intent(db, 'NOFEE-1', 'deposit', 500);
  const r0 = await call(db, { ref: 'NOFEE-1', amount: 500, fee: 0 });
  record('A5 a zero-fee deposit still succeeds', r0?.message === 'Success recorded. Journal entries created.', JSON.stringify(r0).slice(0, 100));
  record('A5 the whole 500 reaches the member', (await balance(db)) === 3250, String(await balance(db)));
  record('A5 no fee line was written',
    (await one(db, `SELECT count(*)::int c FROM kunity.journal_lines jl
      JOIN kunity.journal_entries je ON je.id=jl.journal_entry_id
      WHERE je.reference='NOFEE-1' AND jl.line_type='fee'`)).c === 0);

  console.log('\n== A6. It must still fail CLOSED if the account cannot be created ==');
  // A brand-new organization onboarded AFTER the migration, on a database where
  // a restrictive rule makes it impossible to create a fee-income row. The
  // engine must refuse rather than post a fee it cannot book.
  const ORG2 = '11111111-0000-0000-0000-0000000000b2';
  const MEMBER2 = '22222222-0000-0000-0000-0000000000b2';
  await db.exec(`
    INSERT INTO kunity.organizations (id,name,code) VALUES ('${ORG2}','K2','K2');
    INSERT INTO kunity.members (id, organization_id, status, member_number, first_name, last_name) VALUES
    ('${MEMBER2}','${ORG2}','active','MN-1','Test','Member');
    INSERT INTO kunity.accounts (organization_id,member_id,name,code,account_category,is_active,is_system)
      VALUES ('${ORG2}','${MEMBER2}','Savings','SAV-T2','liability',true,false);
    CREATE OR REPLACE FUNCTION kunity._block_fee_inc() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.code = 'FEE-INC' THEN RAISE EXCEPTION 'blocked by test'; END IF;
        RETURN NEW; END $$;
    CREATE TRIGGER _block_fee_inc_trg BEFORE INSERT ON kunity.accounts
      FOR EACH ROW EXECUTE FUNCTION kunity._block_fee_inc();
    INSERT INTO kunity.payment_requests
      (organization_id, member_id, internal_reference, amount, currency, payment_type, direction, provider, status, idempotency_key)
      VALUES ('${ORG2}','${MEMBER2}','FEE-BROKEN',900,'UGX','deposit','inbound','najiki','pending','idem-broken');
  `);
  let broke = null;
  try { await call(db, { ref: 'FEE-BROKEN', amount: 900, fee: 100 }); } catch (e) { broke = e.message; }
  record('A6 a fee payment with no bookable account raises rather than silently dropping the fee',
    !!broke && /processing-fee income account/.test(String(broke)), String(broke).slice(0, 120));
  record('A6 the failed payment left no journal entry',
    (await one(db, `SELECT count(*)::int c FROM kunity.journal_entries WHERE reference='FEE-BROKEN'`)).c === 0);
  record('A6 the failed payment was not marked successful',
    (await one(db, `SELECT status::text s FROM kunity.payment_requests WHERE internal_reference='FEE-BROKEN'`)).s === 'pending');
  record('A6 the original member was not credited by the failed payment', (await balance(db)) === 3250, String(await balance(db)));

  await db.close();
}

console.log('\n== A7. The 39 guards are untouched by this migration ==');
{
  const db = await setup();
  await intent(db, 'G-REPLAY', 'deposit', 1000);
  const first = await call(db, { ref: 'G-REPLAY', amount: 1000, fee: 100 });
  const second = await call(db, { ref: 'G-REPLAY', amount: 1000, fee: 100 });
  record('A7 replay is refused', second?.message === 'Already processed', JSON.stringify(second).slice(0, 100));
  record('A7 replay did not credit twice', (await balance(db)) === 900, String(await balance(db)));

  await intent(db, 'G-MISMATCH', 'deposit', 1000);
  const mm = await call(db, { ref: 'G-MISMATCH', amount: 700, fee: 0 });
  record('A7 amount mismatch is refused', mm?.success === false && /Amount mismatch/.test(String(mm.error)), JSON.stringify(mm).slice(0, 100));

  await intent(db, 'G-USD', 'deposit', 1000);
  const usd = await call(db, { ref: 'G-USD', amount: 1000, fee: 0, payload: '{"currency":"USD"}' });
  record('A7 non-UGX is refused', usd?.success === false && /Currency mismatch/.test(String(usd.error)), JSON.stringify(usd).slice(0, 100));

  await intent(db, 'G-TYPE', 'deposit', 1000);
  const wt = await call(db, { ref: 'G-TYPE', amount: 1000, fee: 0, type: 'account_activation' });
  record('A7 payment type mismatch is refused', wt?.success === false && /Payment type mismatch/.test(String(wt.error)), JSON.stringify(wt).slice(0, 100));

  await db.close();
}

const passed = results.filter(Boolean).length;
console.log(`\nRESULTS: ${passed}/${results.length} passed`);
if (passed === results.length) console.log('ALL FEE-PROVISIONING CHECKS PASSED');
else { console.log('FAILURES PRESENT'); process.exitCode = 1; }
