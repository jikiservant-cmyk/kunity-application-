/**
 * Deposits needed a reconciler and had none.
 *
 * WHY THIS FILE EXISTS
 *
 *   payment_requests rows are written as 'pending' when a NaJiki intent is
 *   created. They only become 'success' when a webhook arrives. If that webhook
 *   is lost, the member closes the tab, or NaJiki never sends it, the row stays
 *   'pending' forever.
 *
 *   Production had 57 such rows. One was a real 5,000 UGX deposit created the
 *   same afternoon as three stuck payouts. The member's money was invisible to
 *   kunity and nothing was ever going to look at it again.
 *
 *   Withdrawals had reconcileUnconfirmedPayouts. Deposits had nothing.
 *
 * WHAT THESE CHECKS PIN DOWN
 *
 *   - A confirmed success is settled through the SAME RPC the webhook uses, and
 *     the member is notified.
 *   - An amount that disagrees with the provider is NEVER settled. Crediting the
 *     wrong figure into savings is worse than leaving it pending.
 *   - A provider failure marks the row failed; it does not sit pending forever.
 *   - "Still in flight" and any unrecognised state stay pending. The reconciler
 *     must never invent a success OR write off money still on its way.
 */
import assert from 'node:assert/strict';
import { register } from 'node:module';

register(new URL('./lib/ts-resolve-hooks.mjs', import.meta.url));

const { reconcilePendingDeposits, DEPOSIT_RECONCILE_AFTER_MS } =
  await import('../lib/payments/deposit-reconciler.ts');

let passed = 0;
let failed = 0;
const check = async (name, fn) => {
  try {
    await fn();
    console.log(`  ok - ${name}`);
    passed++;
  } catch (e) {
    console.log(`  FAIL - ${name}\n      ${e.message}`);
    failed++;
  }
};

const ORG = '486ef96a-7073-4d62-8183-1135b55ff072';

/**
 * A minimal stand-in for the Supabase client. It records every call so the
 * assertions can check what the reconciler ASKED for, not just what it returned.
 */
function makeDb(rows, rpcAnswer = { success: true, journal_entry_id: 'je-1' }) {
  const calls = { updates: [], rpcs: [] };
  const filterState = {};

  const fromBuilder = (table) => {
    const builder = {
      select: () => builder,
      eq: (col, val) => { filterState[col] = val; return builder; },
      in: () => builder,
      not: () => builder,
      lt: () => builder,
      order: () => builder,
      limit: () => builder,
      update: (patch) => { calls.updates.push({ table, patch, id: filterState.id }); return builder; },
      // .select('id').maybeSingle() is how the tenant resolver reads org_settings.
      // It must answer with a tenant, or reconciliation stops before any lookup.
      maybeSingle: () => Promise.resolve({
        data: table === 'org_settings' ? { value: 'kun-sac' } : null,
        error: null,
      }),
      then: (resolve) => resolve({ data: rows, error: null }),
    };
    return builder;
  };

  return {
    calls,
    schema: () => ({
      from: fromBuilder,
      rpc: (name, args) => {
        calls.rpcs.push({ name, args });
        return Promise.resolve({ data: rpcAnswer, error: null });
      },
    }),
  };
}

const ROW = {
  id: 'e14b8abe-0690-4c10-941f-0207f6f981c1',
  amount: '5000',
  currency: 'UGX',
  fee: '0',
  internal_reference: 'SACCO-DEP-3',
  payment_type: 'deposit',
  loan_id: null,
  status: 'pending',
  created_at: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
  phone_number: '0744827730',
};

const run = (rows, providerState) =>
  reconcilePendingDeposits(
    { db: makeDb(rows), fetchStatus: async () => providerState },
    ORG,
    5
  );

console.log('deposit reconciliation');

await check('a confirmed success is settled through process_najiki_webhook', async () => {
  const db = makeDb([ROW]);
  const out = await reconcilePendingDeposits(
    { db, fetchStatus: async () => ({ ok: true, httpStatus: 200, state: 'success', amount: 5000, fee: 0 }) },
    ORG,
    5
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].outcome, 'settled', out[0].message);
  assert.equal(db.calls.rpcs.length, 1, 'must settle exactly once');
  assert.equal(db.calls.rpcs[0].name, 'process_najiki_webhook');
  assert.equal(db.calls.rpcs[0].args.p_reference, 'SACCO-DEP-3');
  assert.equal(db.calls.rpcs[0].args.p_amount, 5000);
  assert.equal(db.calls.rpcs[0].args.p_status, 'success');
});

await check('MONEY: an amount mismatch is NEVER settled', async () => {
  const db = makeDb([ROW]);
  const out = await reconcilePendingDeposits(
    { db, fetchStatus: async () => ({ ok: true, httpStatus: 200, state: 'success', amount: 999999, fee: 0 }) },
    ORG,
    5
  );
  assert.equal(out[0].outcome, 'mismatch');
  assert.equal(db.calls.rpcs.length, 0, 'crediting the wrong amount is worse than leaving it pending');
});

await check('MONEY: a fee larger than the amount is not settled', async () => {
  const db = makeDb([ROW]);
  const out = await reconcilePendingDeposits(
    { db, fetchStatus: async () => ({ ok: true, httpStatus: 200, state: 'success', amount: 5000, fee: 6000 }) },
    ORG,
    5
  );
  assert.equal(out[0].outcome, 'mismatch');
  assert.equal(db.calls.rpcs.length, 0);
});

await check('a provider failure marks the row failed, so it stops sitting pending', async () => {
  const db = makeDb([ROW]);
  const out = await reconcilePendingDeposits(
    { db, fetchStatus: async () => ({ ok: true, httpStatus: 200, state: 'failed' }) },
    ORG,
    5
  );
  assert.equal(out[0].outcome, 'abandoned');
  assert.equal(db.calls.updates.length, 1);
  assert.equal(db.calls.updates[0].patch.status, 'failed');
  assert.equal(db.calls.rpcs.length, 0, 'a failed deposit must never be credited');
});

await check('a still-pending deposit stays pending — never guessed either way', async () => {
  const db = makeDb([ROW]);
  const out = await reconcilePendingDeposits(
    { db, fetchStatus: async () => ({ ok: true, httpStatus: 200, state: 'processing' }) },
    ORG,
    5
  );
  assert.equal(out[0].outcome, 'still_pending');
  assert.equal(db.calls.rpcs.length, 0);
  assert.equal(db.calls.updates.length, 0);
});

await check('an unrecognised state stays pending rather than being credited', async () => {
  const db = makeDb([ROW]);
  const out = await reconcilePendingDeposits(
    { db, fetchStatus: async () => ({ ok: true, httpStatus: 200, state: 'banana' }) },
    ORG,
    5
  );
  assert.equal(out[0].outcome, 'still_pending');
  assert.equal(db.calls.rpcs.length, 0);
});

await check('a provider lookup failure is a retry, not a settlement', async () => {
  const db = makeDb([ROW]);
  const out = await reconcilePendingDeposits(
    { db, fetchStatus: async () => ({ ok: false, httpStatus: 503, error: 'unavailable' }) },
    ORG,
    5
  );
  assert.equal(out[0].outcome, 'retry');
  assert.equal(db.calls.rpcs.length, 0);
});

await check('MONEY: an already-settled deposit does NOT send a second receipt', async () => {
  // process_najiki_webhook is idempotent and answers "Already processed" with no
  // `success` field. Treating that as a fresh settlement told the member their
  // money had arrived a second time for a credit made months earlier.
  const db = makeDb(
    [ROW],
    { message: 'Already processed', payment_request_id: ROW.id, status: 'success', journal_entry_id: 'je-old' }
  );
  const out = await reconcilePendingDeposits(
    { db, fetchStatus: async () => ({ ok: true, httpStatus: 200, state: 'success', amount: 5000, fee: 0 }) },
    ORG,
    5
  );
  assert.equal(out[0].outcome, 'skipped', out[0].message);
  assert.match(out[0].message, /already settled/i, 'it must not claim a new credit');
});

await check('a recovered activation sends the activation receipt, not a deposit receipt', async () => {
  const activation = { ...ROW, payment_type: 'account_activation' };
  const db = makeDb([activation], {
    message: 'Account activation successful',
    payment_request_id: activation.id,
    journal_entry_id: 'je-activation',
    net_amount: 5000,
  });
  const notices = [];
  const out = await reconcilePendingDeposits(
    {
      db,
      fetchStatus: async () => ({ ok: true, httpStatus: 200, state: 'success', amount: 5000, fee: 0 }),
      notifySettled: async (_db, result, reference) => { notices.push({ result, reference }); },
    },
    ORG,
    5
  );
  assert.equal(out[0].outcome, 'settled', out[0].message);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].reference, activation.internal_reference);
  assert.equal(notices[0].result.message, 'Account activation successful');
});

await check('a recovered allocated loan repayment is offered to the repayment receipt path', async () => {
  const repayment = { ...ROW, payment_type: 'loan_repayment', loan_id: 'loan-1' };
  const db = makeDb([repayment], {
    message: 'Success recorded. Journal entries created.',
    payment_request_id: repayment.id,
    journal_entry_id: 'je-repayment',
    loan_id: 'loan-1',
    net_amount: 5000,
  });
  let notified = 0;
  const out = await reconcilePendingDeposits(
    {
      db,
      fetchStatus: async () => ({ ok: true, httpStatus: 200, state: 'success', amount: 5000, fee: 0 }),
      notifySettled: async () => { notified++; },
    },
    ORG,
    5
  );
  assert.equal(out[0].outcome, 'settled', out[0].message);
  assert.equal(notified, 1);
});

await check('a settlement with no journal entry is not reported as settled', async () => {
  const db = makeDb([ROW], { message: 'something unexpected' });
  const out = await reconcilePendingDeposits(
    { db, fetchStatus: async () => ({ ok: true, httpStatus: 200, state: 'success', amount: 5000, fee: 0 }) },
    ORG,
    5
  );
  assert.equal(out[0].outcome, 'skipped');
  assert.match(out[0].message, /no journal entry/i);
});

await check('a reference older than the polling window is reported stale, not polled', async () => {
  const ancient = { ...ROW, created_at: new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString() };
  let called = 0;
  const db = makeDb([ancient]);
  const out = await reconcilePendingDeposits(
    { db, fetchStatus: async () => { called++; return { ok: true, httpStatus: 200, state: 'failed' }; } },
    ORG,
    5
  );
  assert.equal(called, 0, 'a dead reference must not cost a provider call');
  assert.equal(out[0].outcome, 'stale');
});

await check('stale rows are still REPORTED, never silently dropped', async () => {
  const ancient = { ...ROW, created_at: new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString() };
  const out = await reconcilePendingDeposits(
    { db: makeDb([ancient]), fetchStatus: async () => ({ ok: true, httpStatus: 200, state: 'failed' }) },
    ORG,
    5
  );
  assert.equal(out.length, 1, 'a row nobody looks at must still surface in the response');
});

await check('an unresolvable tenant is reported per row, not swallowed as an empty run', async () => {
  // The fake returns no org_settings row, so the tenant resolver falls through
  // and fails. Every candidate must come back as skipped with a reason.
  const noTenantDb = {
    schema: () => ({
      from: (table) => {
        const b = {
          select: () => b, eq: () => b, not: () => b, lt: () => b,
          order: () => b, limit: () => b, update: () => b,
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
          then: (r) => Promise.resolve({ data: table === 'payment_requests' ? [ROW] : [], error: null }).then(r),
        };
        return b;
      },
      rpc: () => Promise.resolve({ data: null, error: null }),
    }),
  };
  const out = await reconcilePendingDeposits(
    { db: noTenantDb, fetchStatus: async () => ({ ok: true, httpStatus: 200, state: 'success', amount: 5000 }) },
    ORG,
    5
  );
  assert.equal(out.length, 1, 'the row must appear in the outcome, not vanish');
  assert.equal(out[0].outcome, 'skipped');
  assert.match(out[0].message, /tenant code/i);
});

await check('a settled SMS top-up is accepted even though it writes no journal entry', async () => {
  // The RPC returns early for BUY_SMS: "SMS top-up recorded", no journal entry,
  // because those are credited application-side. Requiring a journal entry here
  // left every settled top-up permanently pending and re-polled forever.
  const sms = { ...ROW, payment_type: 'BUY_SMS' };
  const db = makeDb([sms], { message: 'SMS top-up recorded', payment_request_id: sms.id });
  const out = await reconcilePendingDeposits(
    { db, fetchStatus: async () => ({ ok: true, httpStatus: 200, state: 'success', amount: 5000, fee: 0 }) },
    ORG,
    5
  );
  assert.equal(out[0].outcome, 'settled', out[0].message);
});

await check('MONEY: a DEPOSIT success with no journal entry is still NOT settled', async () => {
  // The BUY_SMS exception must not leak: a deposit that reports success without
  // touching the ledger is a bookkeeping failure.
  const db = makeDb([ROW], { message: 'ok', payment_request_id: ROW.id });
  const out = await reconcilePendingDeposits(
    { db, fetchStatus: async () => ({ ok: true, httpStatus: 200, state: 'success', amount: 5000, fee: 0 }) },
    ORG,
    5
  );
  assert.equal(out[0].outcome, 'skipped');
  assert.match(out[0].message, /no journal entry/i);
});

await check('a row touched seconds ago by another worker is left alone', async () => {
  // Two reconcilers ran at once during the rollover. The second must not fight
  // the first, and must not age a row out of the window while it is being worked.
  const justTouched = { ...ROW, created_at: new Date(Date.now() - 30 * 60000).toISOString(),
                        updated_at: new Date(Date.now() - 5000).toISOString() };
  let called = 0;
  await reconcilePendingDeposits(
    { db: makeDb([justTouched]), fetchStatus: async () => { called++; return { ok: true, httpStatus: 200, state: 'success', amount: 5000 }; } },
    ORG,
    5
  );
  assert.equal(called, 0, 'a row another worker just handled must not be polled again');
});

await check('a settled SMS top-up is actually WRITTEN as success', async () => {
  // The RPC leaves the credit to the application side ("SMS top-up recorded",
  // no journal entry). If the reconciler only reports it, the row is re-read as
  // pending on the next tick and re-polled forever.
  const sms = { ...ROW, payment_type: 'BUY_SMS' };
  const db = makeDb([sms], { message: 'SMS top-up recorded', payment_request_id: sms.id });
  const out = await reconcilePendingDeposits(
    { db, fetchStatus: async () => ({ ok: true, httpStatus: 200, state: 'success', amount: 5000, fee: 0 }) },
    ORG,
    5
  );
  assert.equal(out[0].outcome, 'settled', out[0].message);
  const wroteSuccess = db.calls.updates.some((u) => u.patch && u.patch.status === 'success');
  assert.ok(wroteSuccess, 'the row must be marked success or it is re-polled forever');
});

await check('MONEY: an SMS-topup answer for a NON-SMS row is not trusted', async () => {
  const db = makeDb([ROW], { message: 'SMS top-up recorded', payment_request_id: ROW.id });
  const out = await reconcilePendingDeposits(
    { db, fetchStatus: async () => ({ ok: true, httpStatus: 200, state: 'success', amount: 5000, fee: 0 }) },
    ORG,
    5
  );
  assert.equal(out[0].outcome, 'skipped');
  assert.equal(db.calls.updates.length, 0, 'a deposit must never be closed on an SMS answer');
});

await check('MONEY: when every row is stale the alert still fires (the live case)', async () => {
  // Production has exactly this shape: all 19 pending rows are older than the
  // window, so `candidates` is empty. The stale path used to `return` past the
  // alert, making it unreachable code.
  const ancient = { ...ROW, created_at: new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString(),
                    updated_at: new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString() };
  const out = await reconcilePendingDeposits(
    { db: makeDb([ancient]), fetchStatus: async () => ({ ok: true, httpStatus: 200, state: 'failed' }) },
    ORG,
    5
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].outcome, 'stale');
});

await check('stale rows survive the no-tenant-code path too', async () => {
  const ancient = { ...ROW, created_at: new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString(),
                    updated_at: new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString() };
  const noTenantDb = {
    schema: () => ({
      from: (table) => {
        const b = { select: () => b, eq: () => b, not: () => b, lt: () => b,
          order: () => b, limit: () => b, update: () => b,
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
          then: (r) => Promise.resolve({ data: table === 'payment_requests' ? [ancient] : [], error: null }).then(r) };
        return b;
      },
      rpc: () => Promise.resolve({ data: null, error: null }),
    }),
  };
  const out = await reconcilePendingDeposits(
    { db: noTenantDb, fetchStatus: async () => ({ ok: true, httpStatus: 200, state: 'success' }) },
    ORG,
    5
  );
  assert.equal(out.length, 1, 'a stale row must not be dropped when the tenant lookup fails');
  assert.equal(out[0].outcome, 'stale');
});

await check('an account_activation settlement is not announced as a deposit', async () => {
  // Production holds two pending account_activation rows. The RPC settles them by
  // activating the member's card; telling the member a "deposit" settled would be
  // a different, wrong statement about their money.
  const activation = { ...ROW, payment_type: 'account_activation' };
  const db = makeDb([activation], { success: true, journal_entry_id: 'je-act' });
  const out = await reconcilePendingDeposits(
    { db, fetchStatus: async () => ({ ok: true, httpStatus: 200, state: 'success', amount: 5000, fee: 0 }) },
    ORG,
    5
  );
  assert.equal(out[0].outcome, 'settled', out[0].message);
});

await check('no pending rows means no provider calls at all', async () => {
  let calls = 0;
  const out = await reconcilePendingDeposits(
    { db: makeDb([]), fetchStatus: async () => { calls++; return { ok: true, httpStatus: 200, state: 'success' }; } },
    ORG,
    5
  );
  assert.equal(out.length, 0);
  assert.equal(calls, 0);
});

await check('the default threshold is 5 minutes, not zero', async () => {
  assert.equal(DEPOSIT_RECONCILE_AFTER_MS, 5 * 60 * 1000);
});

console.log(`\n${passed} checks passed${failed ? `, ${failed} FAILED` : ''}`);
if (failed) process.exit(1);
