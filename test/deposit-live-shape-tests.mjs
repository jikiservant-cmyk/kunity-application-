/**
 * Run the reconciler against the EXACT shape production has right now.
 *
 * WHY THIS FILE EXISTS
 *
 *   The previous two rounds of bugs both survived because the tests matched my
 *   own mental model: a tidy fixture with a mix of rows, none of them old. The
 *   live database looked nothing like it.
 *
 *   Measured 2026-12-03:
 *
 *     19 pending inbound deposits
 *     18 of them older than the 7-day polling window
 *      1 inside it
 *
 *   That is a shape where `candidates` is nearly empty and `stale` is nearly
 *   everything — exactly the case where an early return could hide the alert, and
 *   did. This test builds that shape and asserts the reconciler's observable
 *   behaviour on it: what it reports, what it polls, and what it refuses to do.
 */
import assert from 'node:assert/strict';
import { register } from 'node:module';

register(new URL('./lib/ts-resolve-hooks.mjs', import.meta.url));

const { reconcilePendingDeposits, DEPOSIT_REFERENCE_STALE_AFTER_MS } =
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
const DAY = 24 * 3600 * 1000;

/** 19 rows: 18 ancient SACCO- placeholders and one recent, real reference. */
function liveShape() {
  const rows = [];
  for (let i = 0; i < 18; i++) {
    rows.push({
      id: `old-${i}`,
      amount: '5000',
      currency: 'UGX',
      fee: '0',
      internal_reference: `SACCO-DEP-${i}`,
      payment_type: 'deposit',
      loan_id: null,
      status: 'pending',
      created_at: new Date(Date.now() - (30 + i) * DAY).toISOString(),
      updated_at: new Date(Date.now() - (30 + i) * DAY).toISOString(),
      phone_number: '0744827730',
    });
  }
  rows.push({
    id: 'recent-1',
    amount: '2000',
    currency: 'UGX',
    fee: '0',
    internal_reference: 'KUNITY-DEP-RECENT',
    payment_type: 'deposit',
    loan_id: null,
    status: 'pending',
    created_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    updated_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    phone_number: '0744827730',
  });
  return rows;
}

function makeDb(rows) {
  const calls = { updates: [] };
  const schema = () => ({
    from: (table) => {
      const b = {
        select: () => b, eq: () => b, not: () => b, lt: () => b,
        order: () => b, limit: () => b,
        update: (patch) => { calls.updates.push({ table, patch }); return b; },
        maybeSingle: () => Promise.resolve({
          data: table === 'tenants' ? { code: 'kun-sac', is_active: true } : null, error: null,
        }),
        then: (r) => Promise.resolve({ data: table === 'payment_requests' ? rows : [], error: null }).then(r),
      };
      return b;
    },
    rpc: () => Promise.resolve({ data: { success: true, journal_entry_id: 'je-1' }, error: null }),
  });
  return { calls, schema };
}

console.log('deposit reconciler against the live production shape');

await check('18 stale rows are all REPORTED, not silently dropped', async () => {
  const out = await reconcilePendingDeposits(
    { db: makeDb(liveShape()), fetchStatus: async () => ({ ok: true, httpStatus: 200, state: 'success', amount: 2000, fee: 0 }) },
    ORG,
    5
  );
  const stale = out.filter((o) => o.outcome === 'stale');
  assert.equal(stale.length, 18, `expected all 18 to be reported, got ${stale.length}`);
});

await check('the one in-window row IS polled', async () => {
  const polled = [];
  await reconcilePendingDeposits(
    {
      db: makeDb(liveShape()),
      fetchStatus: async (ref) => { polled.push(ref); return { ok: true, httpStatus: 200, state: 'processing' }; },
    },
    ORG,
    5
  );
  assert.deepEqual(polled, ['KUNITY-DEP-RECENT'], 'only the live reference should cost a provider call');
});

await check('MONEY: a stale placeholder is never sent upstream, even if the provider would say success', async () => {
  // These references do not exist at the provider. A "success" answer for one
  // would be a hallucinated settlement, so the row must never be polled at all.
  const polled = [];
  const out = await reconcilePendingDeposits(
    {
      db: makeDb(liveShape()),
      fetchStatus: async (ref) => { polled.push(ref); return { ok: true, httpStatus: 200, state: 'success', amount: 5000 }; },
    },
    ORG,
    5
  );
  assert.ok(polled.every((r) => !r.startsWith('SACCO-')), `polled a placeholder: ${polled.join(',')}`);
  assert.ok(!out.some((o) => o.outcome === 'settled'), 'nothing may be settled from the placeholder backlog');
});

await check('the live shape costs at most one provider call per tick', async () => {
  let callCount = 0;
  await reconcilePendingDeposits(
    { db: makeDb(liveShape()), fetchStatus: async () => { callCount++; return { ok: true, httpStatus: 200, state: 'processing' }; } },
    ORG,
    5
  );
  assert.ok(callCount <= 1, `a 19-row backlog made ${callCount} provider calls in one tick`);
});

await check('the window boundary is 7 days', async () => {
  assert.equal(DEPOSIT_REFERENCE_STALE_AFTER_MS, 7 * DAY);
});

console.log(`\n${passed} checks passed${failed ? `, ${failed} FAILED` : ''}`);
if (failed) process.exit(1);
