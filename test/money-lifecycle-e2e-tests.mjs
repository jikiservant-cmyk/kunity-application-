/**
 * END-TO-END money lifecycle: can this application actually handle a person's money?
 *
 * Everything below runs against a real Postgres (PGlite) built from the migration
 * folder, driving the SAME code the routes use — not re-implementations:
 *
 *   lib/payments/payout-dispatcher.ts   (claimNextPayout / settlePayout /
 *                                        dispatchPendingPayouts / reconcileUnconfirmedPayouts)
 *   lib/payments/najiki-payout.ts       (mapPayoutStatus)
 *
 * The one thing stubbed is the network to NaJiki, which is the boundary, not the
 * logic. The dispatcher's db handle is a thin adapter that turns the Supabase
 * query builder's method chain into SQL, so the real code path is exercised.
 *
 * THE CHAIN THIS PROVES
 *
 *   member has savings
 *     -> member_withdraw_atomic debits the member and enqueues a payout
 *     -> the dispatcher claims it (pending -> sending)
 *     -> NaJiki confirms  => payout 'sent', ledger balanced, no double pay
 *     -> NaJiki rejects   => payout 'failed', member REFUNDED exactly once
 *     -> NaJiki ambiguous => parked in 'sending', NOT resent, NOT refunded
 *     -> reconciliation confirms a parked payout, or reverses a failed one
 *
 * Run: node test/money-lifecycle-e2e-tests.mjs
 */
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIG = join(ROOT, 'supabase', 'migrations');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

const results = [];
const record = (name, pass, detail = '') => {
  results.push({ name, pass });
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const section = (t) => console.log(`\n== ${t} ==`);

// ---------------------------------------------------------------- fixtures --
const ORG = '11111111-0000-0000-0000-00000000aaa1';
const PROF = '33333333-0000-0000-0000-00000000bbb1';
const MEM = '22222222-0000-0000-0000-00000000ccc1';
const ACC = '44444444-0000-0000-0000-00000000ddd1';
const PROD_SV = '55555555-0000-0000-0000-00000000eee1';
const SYSW = '66666666-0000-0000-0000-00000000fff1';
const OPENING = 1_000_000;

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

async function build() {
  const db = new PGlite();
  await db.exec(PLATFORM);
  // The live shape is test/financial-base-schema.sql, then the live pack. This
  // mirrors test/live-pack-verify.mjs exactly: the base migration folder ALSO
  // contains the later payoff migrations, which conflict with the pack.
  const files = ['test/financial-base-schema.sql'];
  const failures = [];
  try {
    await db.exec(read('test/financial-base-schema.sql'));
  } catch (e) {
    failures.push(`baseline: ${String(e.message).split('\n')[0].slice(0, 140)}`);
  }

  const PACK = join(MIG, 'live-2026-11-30');
  // These three files are deliberately production-state patches, not generic
  // migrations. 25 requires the exact reviewed production function and hash;
  // 28/29 revoke objects in the legacy sacco schema, which this kunity-only
  // fixture does not contain. Their dedicated migration/security suites cover
  // them; applying them here would manufacture a false failure.
  const productionOnlyPackFiles = new Set([
    '25_plan_specific_deposit_settlement.sql',
    '28_revoke_inherited_schema_escalation.sql',
    '29_revoke_sacco_balance_helper.sql',
  ]);
  const skipped = [];
  const packFiles = readdirSync(PACK).filter((f) => f.endsWith('.sql') && !f.startsWith('rollback'))
    .sort((a, b) => {
      const n = (f) => parseInt(String(f).match(/^(\d+)/)?.[1] ?? '0', 10);
      return n(a) - n(b) || a.localeCompare(b);
    });
  for (const f of packFiles) {
    if (productionOnlyPackFiles.has(f)) {
      skipped.push(f);
      continue;
    }
    try {
      await db.exec(read(join('supabase', 'migrations', 'live-2026-11-30', f)));
      files.push(`pack/${f}`);
    } catch (e) {
      failures.push(`pack/${f}: ${String(e.message).split('\n')[0].slice(0, 140)}`);
      try { await db.exec('ROLLBACK;'); } catch { /* already closed */ }
    }
  }

  await db.exec(`
    INSERT INTO auth.users (id, email) VALUES ('${PROF}', 'admin@test.ug');
    INSERT INTO kunity.profiles (id, email, full_name) VALUES ('${PROF}', 'admin@test.ug', 'Admin');
    INSERT INTO kunity.organizations (id, name, code) VALUES ('${ORG}', 'Lifecycle SACCO', 'LC1');
    -- The current dispatcher resolves NaJiki's tenant through public.tenants,
    -- not the legacy org_settings value. Provide the real foreign-key chain.
    INSERT INTO public.applications (id, code, name, base_url, internal_secret_ref, updated_at)
      VALUES ('lc-app', 'lc', 'Lifecycle', 'http://localhost', 'lc-secret-ref', now());
    INSERT INTO public.tenants (id, application_id, code, name, is_active)
      VALUES ('${ORG}', 'lc-app', 'lc-sac', 'Lifecycle tenant', true);
    INSERT INTO kunity.members (id, organization_id, profile_id, member_number, first_name, last_name, status, phone)
      VALUES ('${MEM}', '${ORG}', NULL, 'MN-LC-1', 'Alice', 'A', 'active', '0771000001');
    INSERT INTO kunity.accounts
      (id, organization_id, member_id, name, code, account_category, currency, cached_balance, is_active, is_system, created_at)
      VALUES ('${ACC}', '${ORG}', '${MEM}', 'Alice Savings', 'SAV-LC', 'liability', 'UGX', ${OPENING}, true, false, now());
    -- The SACCO float wallet the withdrawal path pays out of. File 06 refuses to
    -- invent one inside a money path, so the fixture must provide it (mirrors live).
    INSERT INTO kunity.sacco_wallets (id, organization_id, balance, last_updated, app_type)
      VALUES (gen_random_uuid(), '${ORG}', 5000000, NOW(), 'sacco');
    -- The system cash account the float is mirrored to.
    INSERT INTO kunity.accounts (id, organization_id, member_id, name, code, account_category, cached_balance, is_active, is_system)
      VALUES ('${SYSW}', '${ORG}', NULL, 'Organizational Mobile Money Wallet', 'SYS-WALLET-01', 'asset', 0, true, true);
    INSERT INTO kunity.savings_products (id, organization_id, name) VALUES ('${PROD_SV}', '${ORG}', 'Ordinary');
    INSERT INTO kunity.member_savings (organization_id, member_id, savings_product_id, account_id, status)
      VALUES ('${ORG}', '${MEM}', '${PROD_SV}', '${ACC}', 'active');
  `);
  return { db, failures, files, skipped };
}

// ------------------------------------------------------- supabase adapter --
/**
 * Minimal stand-in for the subset of the supabase-js query builder that
 * lib/payments/payout-dispatcher.ts uses: .schema().from().select/update/eq/is/
 * order/limit/maybeSingle, plus .rpc(). Written as SQL so the real dispatcher
 * runs unchanged.
 */
function makeDb(pg) {
  const q = (sql, params) => pg.query(sql, params).then((r) => r.rows);

  function builder(table) {
    const st = { table, op: 'select', cols: '*', filters: [], limit: null, order: null, payload: null };
    const b = {
      // PostgREST: .update(...).select('*') is still an UPDATE that returns rows.
      // Only a plain .select() starts a read.
      select(cols) { if (st.op !== 'update') st.op = 'select'; st.cols = cols || '*'; return b; },
      update(payload) { st.op = 'update'; st.payload = payload; return b; },
      eq(k, v) { st.filters.push({ k, v, kind: 'eq' }); return b; },
      is(k, v) { st.filters.push({ k, v, kind: 'is' }); return b; },
      in(k, v) { st.filters.push({ k, v, kind: 'in' }); return b; },
      order(col, o) { st.order = { col, asc: (o?.ascending ?? true) }; return b; },
      limit(n) { st.limit = n; return b; },
      maybeSingle() { return run().then((rows) => ({ data: rows[0] ?? null, error: null })); },
      single() { return run().then((rows) => ({ data: rows[0] ?? null, error: null })); },
      then(res, rej) { return run().then((rows) => ({ data: rows, error: null })).then(res, rej); },
    };

    async function run() {
      const args = [];
      const where = st.filters.map((f) => {
        if (f.kind === 'is') {
          if (f.v === null) return `"${f.k}" IS NULL`;
          args.push(f.v);
          return `"${f.k}" = $${args.length}`;
        }
        if (f.kind === 'in') {
          args.push(f.v);
          return `"${f.k}" = ANY($${args.length})`;
        }
        args.push(f.v);
        return `"${f.k}" = $${args.length}`;
      });
      const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : '';

      if (st.op === 'update') {
        const sets = Object.entries(st.payload).map(([k, v]) => {
          args.push(v);
          return `"${k}" = $${args.length}`;
        });
        const sql = `UPDATE ${st.table} SET ${sets.join(', ')}${whereSql} RETURNING *`;
        return q(sql, args);
      }

      let sql = `SELECT ${st.cols === '*' ? '*' : st.cols} FROM ${st.table}${whereSql}`;
      if (st.order) sql += ` ORDER BY "${st.order.col}" ${st.order.asc ? 'ASC' : 'DESC'}`;
      if (st.limit) sql += ` LIMIT ${Number(st.limit)}`;
      return q(sql, args);
    }

    return b;
  }

  return {
    schema(name) {
      return {
        from(table) { return builder(`${name}.${table}`); },
        rpc: this.rpc,
      };
    },
    from(table) { return builder(`kunity.${table}`); },
    async rpc(name, args = {}) {
      const keys = Object.keys(args);
      const placeholders = keys.map((_, i) => `$${i + 1}`).join(', ');
      const sql = `SELECT kunity.${name}(${placeholders}) AS result`;
      try {
        const rows = await q(sql, keys.map((k) => args[k]));
        const raw = rows[0]?.result;
        return { data: raw ?? null, error: null };
      } catch (e) {
        return { data: null, error: { message: String(e.message) } };
      }
    },
  };
}

// ------------------------------------------------------------- the run -----
console.log('Building a database from the migration folder...\n');
const { db, failures, files, skipped } = await build();

section('0. the folder still builds');
record(`all ${files.length + failures.length} applicable migration files apply`, failures.length === 0,
  failures.length ? failures.slice(0, 3).join(' | ') : '');
if (skipped.length) {
  console.log(`    SKIPPED production-only pack files: ${skipped.join(', ')}`);
}
if (failures.length) {
  console.log('\nA database that did not build proves nothing. Stopping.\n');
  for (const f of failures) console.log('   ' + f);
  process.exit(1);
}

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const all = async (sql, params) => (await db.query(sql, params)).rows;
const num = (v) => Number(v);

const balance = async () => num((await one(`SELECT cached_balance FROM kunity.accounts WHERE id=$1`, [ACC])).cached_balance);
const ledger = async () => {
  const r = await one(`SELECT COALESCE(SUM(debit),0) d, COALESCE(SUM(credit),0) c FROM kunity.journal_lines`);
  return { d: num(r.d), c: num(r.c), balanced: Math.abs(num(r.d) - num(r.c)) < 0.005 };
};

// The dispatcher imports process.env at module scope for the NaJiki URL, so give
// it a value; the sender is injected and never reaches the network.
process.env.NAJIKI_APPLICATION_CODE = 'sacco';

const { claimNextPayout, settlePayout, dispatchPendingPayouts, reconcileUnconfirmedPayouts } =
  await import('../lib/payments/payout-dispatcher.ts');

const adapter = makeDb(db);

// A tenant code so the dispatcher's tenant resolution succeeds.
await db.exec(`
  INSERT INTO kunity.org_settings (organization_id, key, value)
  VALUES ('${ORG}', 'najiki.tenant_code', 'lc-sac')
  ON CONFLICT (organization_id, key) DO UPDATE SET value = EXCLUDED.value;
  INSERT INTO kunity.org_settings (organization_id, key, value)
  VALUES ('${ORG}', 'withdraw.enabled', 'true')
  ON CONFLICT (organization_id, key) DO UPDATE SET value = EXCLUDED.value;
  INSERT INTO kunity.org_settings (organization_id, key, value)
  VALUES ('${ORG}', 'withdraw.max_per_txn', '500000')
  ON CONFLICT (organization_id, key) DO UPDATE SET value = EXCLUDED.value;
  INSERT INTO kunity.org_settings (organization_id, key, value)
  VALUES ('${ORG}', 'withdraw.max_per_day', '2000000')
  ON CONFLICT (organization_id, key) DO UPDATE SET value = EXCLUDED.value;
`);

/** Upsert one org setting. An UPDATE that matches no row is a silent no-op,
 *  which is exactly how a cap test can lie to itself. */
const setSetting = (key, value) =>
  db.query(
    `INSERT INTO kunity.org_settings (organization_id, key, value)
     VALUES ($1, $2, $3)
     ON CONFLICT (organization_id, key) DO UPDATE SET value = EXCLUDED.value`,
    [ORG, key, value]
  );

const withdraw = async (amount, key) => {
  try {
    const r = await one(
      `SELECT kunity.member_withdraw_atomic($1::uuid,$2::uuid,$3::uuid,$4::numeric,$5::text,$6::uuid,NULL::inet,NULL::text) AS r`,
      [MEM, ORG, ACC, amount, key, null]
    );
    const v = r.r;
    return { ok: true, payoutId: v?.payout_id ?? v?.payoutId ?? null, raw: v };
  } catch (e) {
    return { ok: false, err: String(e.message) };
  }
};

// The shape of member_withdraw_atomic's return is not assumed below: the payout
// id is read back from the queue instead.
const lastPayout = async () =>
  (await all(`SELECT * FROM kunity.withdrawal_payouts ORDER BY created_at DESC LIMIT 1`))[0];

// ===========================================================================
section('1. a member can move money out (withdraw -> queue)');
const opening = await balance();
const w1 = await withdraw(5000, 'lc-key-0001');
const p1 = await lastPayout();
record('withdraw succeeds', w1.ok, w1.ok ? '' : w1.err);
record('the member was debited', (await balance()) === opening - 5000, `balance ${await balance()}`);
record('a payout row was enqueued', !!p1, p1 ? `status ${p1.status}` : 'no row');
record('the enqueued payout is pending', p1?.status === 'pending');
record('the payout amount matches the withdrawal', num(p1?.amount) === 5000, String(p1?.amount));
record('the ledger still balances after a withdrawal', (await ledger()).balanced);

// ===========================================================================
section('2. the switch and the caps are enforced before any money moves');
{
  const before = await balance();
  const r = await withdraw(5000, 'lc-key-0001'); // replay of the idempotency key
  record('a replayed withdrawal key does not debit twice', (await balance()) === before,
    r.ok ? 'returned ok (idempotent replay)' : `rejected: ${r.err}`);

  const tooBig = await withdraw(500001, 'lc-key-toolarge');
  record('a withdrawal over the per-transaction cap is refused', !tooBig.ok, tooBig.ok ? 'ACCEPTED' : tooBig.err?.slice(0, 60));

  await db.exec(`UPDATE kunity.org_settings SET value='false' WHERE organization_id='${ORG}' AND key='withdraw.enabled'`);
  const disabled = await withdraw(100, 'lc-key-disabled');
  record('withdrawals disabled by the SACCO are refused', !disabled.ok, disabled.ok ? 'ACCEPTED' : disabled.err?.slice(0, 60));
  await db.exec(`UPDATE kunity.org_settings SET value='true' WHERE organization_id='${ORG}' AND key='withdraw.enabled'`);
  record('balance unchanged by all three refusals', (await balance()) === before);
}

// ===========================================================================
section('3. the dispatcher claims the payout and it reaches NaJiki once');
let sentCalls = 0;
const senderOk = async () => {
  sentCalls++;
  return {
    ok: true, ambiguous: false, status: 'success',
    payoutId: 'naj-1', reference: 'NJ-LC-1', providerPayoutId: 'NJ-PROV-1',
  };
};
{
  const claimed = await claimNextPayout(adapter, ORG);
  record('the dispatcher claims the pending payout', !!claimed && claimed.id === p1.id);
  record('claiming moved it to sending', claimed?.status === 'sending');

  const again = await claimNextPayout(adapter, ORG);
  record('a claimed payout cannot be claimed a second time', again === null,
    again ? `claimed ${again.id} again` : '');
}

// ===========================================================================
section('4. NaJiki confirms: sent, idempotent, balanced');
{
  const row = await lastPayout();
  const outcome = await settlePayout(adapter, row, await senderOk());
  record('settle reports the payout sent', outcome.outcome === 'sent' && outcome.reversed === false);
  const after = await lastPayout();
  record('the payout row is sent', after.status === 'sent');
  record('the provider reference was stored', after.provider_ref === 'NJ-PROV-1', String(after.provider_ref));
  record('the ledger balances after settlement', (await ledger()).balanced);

  // Replaying the same settlement must not move money again.
  const balBefore = await balance();
  await settlePayout(adapter, await lastPayout(), await senderOk());
  record('re-settling an already-sent payout does not debit again', (await balance()) === balBefore);
}

// ===========================================================================
section('5. NaJiki REJECTS: the member is made whole, exactly once');
{
  const before = await balance();
  await withdraw(7000, 'lc-key-0002');
  const row = await claimNextPayout(adapter, ORG);
  record('the second withdrawal was claimed', !!row);

  const rejection = {
    ok: false, ambiguous: false, status: 'failed',
    failureReason: 'destination number not registered', reference: 'NJ-LC-2',
  };
  const outcome = await settlePayout(adapter, row, rejection);
  record('settle reports failure', outcome.outcome === 'failed');
  record('the dealer reports the debit was reversed', outcome.reversed === true);

  const after = await balance();
  record('the member got the money back', after === before, `before ${before} after ${after}`);

  const p = await one(`SELECT status, failure_reason FROM kunity.withdrawal_payouts WHERE id=$1`, [row.id]);
  record('the payout row is failed with a reason', p.status === 'failed' && !!p.failure_reason);
  record('the ledger balances after a reversal', (await ledger()).balanced);

  // A retried dispatcher must not refund twice.
  const twice = await settlePayout(adapter, { ...row, status: 'sending' }, rejection);
  record('a replayed failure does not refund a second time', (await balance()) === before,
    `outcome ${twice.outcome}, reversed ${twice.reversed}`);
}

// ===========================================================================
section('6. AMBIGUITY: never resent, never refunded');
{
  await withdraw(9000, 'lc-key-0003');
  const before = await balance();   // after the debit, before the send
  const row = await claimNextPayout(adapter, ORG);

  const ambiguous = {
    ok: false, ambiguous: true, status: 'unknown',
    error: 'NaJiki payout request failed before a response: socket hang up',
    // A transport failure usually still has a reference if the request was
    // built; without one reconciliation could never resolve this row.
    reference: 'NJ-LC-3',
  };
  const outcome = await settlePayout(adapter, row, ambiguous);
  record('an ambiguous send is NOT reported as failed', outcome.outcome === 'retry');
  record('an ambiguous send is NOT reversed', outcome.reversed === false);
  record('the member stays debited (money may have left)', (await balance()) === before,
    `before ${before} after ${await balance()} amount ${num(row.amount)}`);

  const parked = await one(`SELECT status, failure_reason FROM kunity.withdrawal_payouts WHERE id=$1`, [row.id]);
  record('the row is parked in sending', parked.status === 'sending');
  record('the row is marked for reconciliation', parked.failure_reason === 'unconfirmed:awaiting_reconciliation');

  const reclaim = await claimNextPayout(adapter, ORG);
  record('a parked ambiguous payout is NOT re-claimable (no double pay)', reclaim === null,
    reclaim ? `re-claimed ${reclaim.id}` : '');
}

// ===========================================================================
section('7. RECONCILIATION resolves a parked payout');
{
  // Too recent: must be left alone.
  const early = await reconcileUnconfirmedPayouts({ db: adapter }, ORG, 10, 24 * 60 * 60 * 1000);
  record('a payout that is too recent is not polled', early.every((o) => o.outcome === 'retry'));

  // Pretend it aged, then NaJiki says success.
  await db.exec(`UPDATE kunity.withdrawal_payouts SET updated_at = now() - interval '30 minutes'
                 WHERE status='sending' AND failure_reason='unconfirmed:awaiting_reconciliation'`);
  const fetcher = async () => ({
    ok: true, ambiguous: false, status: 'success',
    providerPayoutId: 'NJ-PROV-REC', reference: 'NJ-LC-REC',
  });
  const reconciled = await reconcileUnconfirmedPayouts(
    { db: adapter, statusFetcher: fetcher }, ORG, 10, 0
  );
  record('reconciliation produced an outcome', reconciled.length > 0, `${reconciled.length}`);
  record('a confirmed parked payout becomes sent', reconciled.some((o) => o.outcome === 'sent'),
    JSON.stringify(reconciled[0]));
  const stillParked = await one(`SELECT count(*)::int n FROM kunity.withdrawal_payouts
    WHERE status='sending' AND failure_reason='unconfirmed:awaiting_reconciliation'`);
  record('no payout is left parked after a confirmed reconciliation', num(stillParked.n) === 0);
}

// ===========================================================================
section('8. reconciliation reverses a payout NaJiki says failed');
{
  const before = await balance();
  await withdraw(4000, 'lc-key-0004');
  const row = await claimNextPayout(adapter, ORG);
  await settlePayout(adapter, row, {
    ok: false, ambiguous: true, status: 'unknown', error: 'timeout',
    reference: 'NJ-LC-4',
  });
  await db.exec(`UPDATE kunity.withdrawal_payouts SET updated_at = now() - interval '30 minutes' WHERE id='${row.id}'`);

  const fetcher = async () => ({ ok: false, ambiguous: false, status: 'failed', failureReason: 'recipient invalid' });
  const out = await reconcileUnconfirmedPayouts({ db: adapter, statusFetcher: fetcher }, ORG, 10, 0);
  record('reconciliation reports the failure', out.some((o) => o.outcome === 'failed'));
  record('the member is refunded by reconciliation', (await balance()) === before,
    `before ${before} after ${await balance()}`);
  record('the ledger balances after reconciliaton reversal', (await ledger()).balanced);
}

// ===========================================================================
section('9. the daily withdrawal COUNT cap is enforced, and blocks the queue');
{
  // State the precondition explicitly rather than inheriting it from whatever the
  // earlier sections happened to do: this section is about the CAP, not history.
  // Count EXACTLY the way member_withdraw_atomic does (by member, withdrawal
  // lines, since local midnight). Counting by account instead would set the cap
  // above the number the function actually sees and the cap would never fire.
  const counted = num((await one(
    `SELECT count(*)::int n FROM kunity.journal_lines
      WHERE member_id = $1 AND line_type = 'withdrawal'
        AND created_at >= date_trunc('day', now())`, [MEM])).n);
  console.log(`    (withdrawal lines counted today: ${counted})`);
  await setSetting('withdraw.max_per_day_count', String(counted));

  const before = await balance();
  const pendingBefore = num((await one(`SELECT count(*)::int n FROM kunity.withdrawal_payouts WHERE status='pending'`)).n);
  const sixth = await withdraw(1000, 'lc-key-0006');
  record('a withdrawal beyond the daily COUNT cap is refused', !sixth.ok,
    sixth.ok ? 'ACCEPTED' : sixth.err?.slice(0, 60));
  record('the refused withdrawal created no payout row',
    num((await one(`SELECT count(*)::int n FROM kunity.withdrawal_payouts WHERE status='pending'`)).n) === pendingBefore);
  record('the refused withdrawal moved no money', (await balance()) === before);
}

// ===========================================================================
section('10. raising the caps lets the queue drain in one call');
{
  await setSetting('withdraw.max_per_day_count', '20');
  await setSetting('withdraw.max_per_day', '2000000');
  await setSetting('withdraw.max_per_txn', '500000');
  const before = await balance();
  const w = await withdraw(2000, 'lc-key-0007');
  record('with raised caps the withdrawal is accepted', w.ok, w.ok ? '' : w.err);

  let n = 0;
  const sender = async () => {
    n++;
    return { ok: true, ambiguous: false, status: 'success', providerPayoutId: `P${n}`, reference: `R${n}` };
  };
  const pending = num((await one(`SELECT count(*)::int n FROM kunity.withdrawal_payouts WHERE status='pending'`)).n);
  const outcomes = await dispatchPendingPayouts({ db: adapter, sender }, ORG, 10);
  record('every queued payout was dispatched', outcomes.length === pending,
    `queued ${pending}, dispatched ${outcomes.length}`);
  record('all of them settled as sent', outcomes.length > 0 && outcomes.every((o) => o.outcome === 'sent'));
  record('the member was debited exactly for what was queued', (await balance()) === before - 2000,
    `before ${before} after ${await balance()}`);
  record('the queue is empty', num((await one(`SELECT count(*)::int n FROM kunity.withdrawal_payouts WHERE status='pending'`)).n) === 0);
  record('the ledger balances at the end of the whole run', (await ledger()).balanced,
    JSON.stringify(await ledger()));
}

// ===========================================================================
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) {
  console.log('\nFAILED:');
  for (const f of failed) console.log('  - ' + f.name);
}
process.exit(failed.length ? 1 : 0);
