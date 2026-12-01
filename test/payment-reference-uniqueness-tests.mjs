/**
 * 42_payment_reference_uniqueness.sql — proof tests.
 *
 * Round 6 found that kunity.payment_requests.internal_reference had no unique
 * constraint, and the money engine does:
 *
 *     SELECT * FROM kunity.payment_requests
 *     WHERE internal_reference = p_reference FOR UPDATE;
 *
 * With two rows sharing a reference that is an ARBITRARY row, so the engine can
 * validate the wrong intent and refuse the member's real payment permanently.
 *
 * NOTE on schemas: test/financial-base-schema.sql declares
 * `internal_reference TEXT UNIQUE`, but PRODUCTION does not have that constraint
 * (verified via pg_indexes: only a plain non-unique index, added by migration 39).
 * So the "before" case below deliberately drops the constraint to reproduce
 * production, then proves 42 restores it.
 *
 * A1  the cross-tenant duplicate money-loss path is reproduced WITHOUT the constraint
 * A2  after 42, a duplicate reference is refused at insert time
 * A3  a cross-tenant duplicate is ALSO refused (the engine has no org filter)
 * A4  a normal deposit still works end to end
 * A5  the engine is unchanged and replay is still idempotent
 * A6  pending_approval can now activate on payment (it no longer dead-ends)
 */
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';

const read = (p) => readFileSync(p, 'utf8');
const ORG = '11111111-0000-0000-0000-00000000000a';
const ORG2 = '11111111-0000-0000-0000-00000000000b';
const C_OTHER_ORG = '22222222-0000-0000-0000-0000000000c9';
const A = '22222222-0000-0000-0000-0000000000a1';
const B = '22222222-0000-0000-0000-0000000000b1';
const ACC_A = '33333333-0000-0000-0000-0000000000a1';
const ACC_B = '33333333-0000-0000-0000-0000000000b1';

const results = [];
const record = (label, ok, detail = '') => {
  results.push(ok);
  console.log(`  ${ok ? '✅ PASS' : '❌ FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
};
const one = async (db, sql) => (await db.query(sql)).rows[0];
const call = async (db, args) => {
  const r = await db.query(
    `SELECT kunity.process_najiki_webhook($1,$2,$3,$4,$5,$6::jsonb,$7) AS r`,
    [args.ref, args.status ?? 'success', args.amount, null, args.type ?? 'deposit',
     JSON.stringify(JSON.parse(args.payload ?? '{"currency":"UGX"}')), args.fee ?? 0]);
  return r.rows[0].r;
};
const intent = async (db, { ref, member, org = ORG, amount, type = 'deposit', status = 'pending', idem }) => {
  await db.exec(`INSERT INTO kunity.payment_requests
    (organization_id, member_id, internal_reference, amount, currency, payment_type, direction, provider, status, idempotency_key)
    VALUES ('${org}','${member}','${ref}',${amount},'UGX','${type}','inbound','najiki','${status}','${idem}')
    RETURNING id`);
};

async function setup() {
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
    INSERT INTO kunity.organizations (id,name,code) VALUES ('${ORG}','K','K'),('${ORG2}','K2','K2');
    INSERT INTO kunity.members (id, organization_id, status, member_number, first_name, last_name) VALUES
    ('${A}','${ORG}','active','MN-1','Test','Member'),
    ('${B}','${ORG}','active','MN-2','Test','Member'),
    ('${C_OTHER_ORG}','${ORG2}','active','MN-3','Test','Member');
    INSERT INTO kunity.accounts (id,organization_id,member_id,name,code,account_category,is_active,is_system)
      VALUES ('${ACC_A}','${ORG}','${A}','A','SAVA','liability',true,false),
             ('${ACC_B}','${ORG}','${B}','B','SAVB','liability',true,false);
    INSERT INTO kunity.accounts (organization_id,member_id,name,code,account_category,is_active,is_system)
      VALUES ('${ORG}',NULL,'Act','ACT_FEE','income',true,true);
  `);
  await db.exec(read('supabase/migrations/39_payment_ledger_recovery.sql'));
  await db.exec(read('supabase/migrations/40_fee_income_provisioning.sql'));
  return db;
}

console.log('\n== A1. The duplicate-reference failure, without the constraint (production) ==');
{
  const db = await setup();
  // Match production: no uniqueness on internal_reference at all.
  await db.exec(`ALTER TABLE kunity.payment_requests DROP CONSTRAINT IF EXISTS payment_requests_internal_reference_key;`);
  record('production shape reproduced: no unique constraint on internal_reference',
    (await one(db, `SELECT count(*)::int c FROM pg_indexes WHERE schemaname='kunity' AND tablename='payment_requests' AND indexdef LIKE '%UNIQUE%' AND indexdef LIKE '%internal_reference%'`)).c === 0);
  await intent(db, { ref: 'REF-SAME', member: A, amount: 1000, idem: 'i-a' });
  await intent(db, { ref: 'REF-SAME', member: B, amount: 2000, idem: 'i-b' });
  record('two rows can share one internal_reference (the defect)', (await one(db, `SELECT count(*)::int c FROM kunity.payment_requests WHERE internal_reference='REF-SAME'`)).c === 2);
  // the gateway collected 2000 for B
  const r = await call(db, { ref: 'REF-SAME', amount: 2000 });
  record('the engine validates the WRONG intent and refuses the real payment',
    r?.success === false && /Amount mismatch/.test(String(r.error)), JSON.stringify(r).slice(0, 120));
  record('nothing was posted and nobody was credited',
    (await one(db, `SELECT count(*)::int c FROM kunity.journal_entries WHERE reference='REF-SAME'`)).c === 0
    && Number((await one(db, `SELECT cached_balance b FROM kunity.accounts WHERE id='${ACC_B}'`)).b) === 0);
  record('the retry fails identically (the payment can never be recovered)',
    (await call(db, { ref: 'REF-SAME', amount: 2000 }))?.success === false);

  // Cross-tenant: the engine has NO organization filter on the lookup.
  await intent(db, { org: ORG2, ref: 'REF-X-TENANT', member: C_OTHER_ORG, amount: 3000, idem: 'i-x1' });
  await intent(db, { ref: 'REF-X-TENANT', member: B, amount: 3000, idem: 'i-x2' });
  record('a reference can also collide ACROSS two SACCOs (the worse case)', (await one(db, `SELECT count(*)::int c FROM kunity.payment_requests WHERE internal_reference='REF-X-TENANT'`)).c === 2);

  console.log('\n== A2. The migration refuses to build on dirty data, and says why ==');
  let dirtyErr = null;
  try { await db.exec(read('supabase/migrations/42_payment_reference_uniqueness.sql')); }
  catch (e) { dirtyErr = e.message; }
  // The migration is atomic, so a failure has aborted its transaction. In
  // production `create_migration` rolls back automatically; PGlite exec does not.
  await db.exec('ROLLBACK;');
  record('applying 42 with duplicates present RAISES instead of pretending',
    !!dirtyErr && /duplicate references exist/.test(String(dirtyErr)), String(dirtyErr).slice(0, 130));
  record('...and it names the offending references', /REF-SAME/.test(String(dirtyErr)), String(dirtyErr).slice(0, 130));

  // An operator resolves them by hand (here: drop the unpaid duplicates).
  await db.exec(`DELETE FROM kunity.payment_requests WHERE internal_reference IN ('REF-SAME','REF-X-TENANT')`);
  await db.exec(read('supabase/migrations/42_payment_reference_uniqueness.sql'));
  record('after cleanup, 42 builds the constraint',
    (await one(db, `SELECT count(*)::int c FROM pg_indexes WHERE schemaname='kunity' AND indexname='payment_requests_internal_reference_key'`)).c === 1);

  console.log('\n== A3. Uniqueness is now enforced, globally (not per organization) ==');
  let dupErr = null;
  try { await intent(db, { ref: 'REF-NEW', member: A, amount: 500, idem: 'i-c' });
        await intent(db, { ref: 'REF-NEW', member: B, amount: 700, idem: 'i-d' }); }
  catch (e) { dupErr = e.message; }
  record('a duplicate reference in the same organization is now refused',
    !!dupErr && /payment_requests_internal_reference_key/.test(String(dupErr)), String(dupErr).slice(0, 110));

  let crossErr = null;
  try { await intent(db, { ref: 'REF-CROSS', member: A, amount: 500, idem: 'i-e' });
        await intent(db, { org: ORG2, ref: 'REF-CROSS', member: C_OTHER_ORG, amount: 500, idem: 'i-f' }); }
  catch (e) { crossErr = e.message; }
  record('a cross-tenant duplicate is ALSO refused (uniqueness is global)',
    !!crossErr && /payment_requests_internal_reference_key/.test(String(crossErr)), String(crossErr).slice(0, 110));

  console.log('\n== A4/A5. Nothing else changed ==');
  await intent(db, { ref: 'NORMAL-1', member: A, amount: 1500, idem: 'i-g' });
  const ok = await call(db, { ref: 'NORMAL-1', amount: 1500 });
  record('a normal deposit still succeeds', ok?.message === 'Success recorded. Journal entries created.', JSON.stringify(ok).slice(0, 100));
  record('the member is credited 1500', (await one(db, `SELECT cached_balance::text b FROM kunity.accounts WHERE id='${ACC_A}'`)).b === '1500.00');
  const again = await call(db, { ref: 'NORMAL-1', amount: 1500 });
  record('replay is refused', again?.message === 'Already processed');
  record('replay did not double credit', (await one(db, `SELECT cached_balance::text b FROM kunity.accounts WHERE id='${ACC_A}'`)).b === '1500.00');

  console.log('\n== A6. pending_approval is no longer a dead end ==');
  await db.exec(`UPDATE kunity.members SET status='pending_approval' WHERE id='${B}'`);
  await intent(db, { ref: 'PAY-ACT-APPROVAL-1', member: B, amount: 5000, type: 'account_activation', idem: 'i-h' });
  const act = await call(db, { ref: 'PAY-ACT-APPROVAL-1', amount: 5000, type: 'account_activation' });
  record('an approved-pending member can pay and activate', act?.message === 'Account activation successful', JSON.stringify(act).slice(0, 100));
  record('their membership is now active', (await one(db, `SELECT status s FROM kunity.members WHERE id='${B}'`)).s === 'active');

  await db.close();
}

const passed = results.filter(Boolean).length;
console.log(`\nRESULTS: ${passed}/${results.length} passed`);
if (passed === results.length) console.log('ALL PAYMENT-REFERENCE CHECKS PASSED');
else process.exit(1);
