// Dispatcher state-machine tests. No database, no network: a fake supabase
// client records the writes and a fake sender returns scripted outcomes.
//
// Run: node test/payout-dispatcher-tests.mjs
//
// WHY THIS FILE EXISTS
//
// The dispatcher is the code that decides whether a member's money comes back.
// Its failure modes are all silent — a wrong status, a missed reversal, a
// double payment — so each one is asserted directly rather than inferred from a
// successful run.

// Register the extensionless-TS resolve hook BEFORE importing the application
// module: static imports are resolved before any file body runs, so the hook
// would be too late. See test/lib/ts-resolve.mjs.
import { register } from 'node:module';
register(new URL('./lib/ts-resolve-hooks.mjs', import.meta.url));

const {
  claimNextPayout,
  settlePayout,
  dispatchPendingPayouts,
} = await import('../lib/payments/payout-dispatcher.ts');

const results = [];
const record = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  console.log(`  ${pass ? '✅ PASS' : '❌ FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

// ---------------------------------------------------------------------------
// A tiny fake of the supabase query builder, good enough for these call paths.
// ---------------------------------------------------------------------------
function makeDb({ payouts = [], rpcResult = { reversed: true }, tenantCode = 'kun-sac' } = {}) {
  const log = { updates: [], rpc: [], deletes: [] };
  const state = { payouts: payouts.map((p) => ({ ...p })) };

  const tableApi = (table) => {
    let filter = {};
    const api = {
      select: () => api,
      eq: (col, val) => { filter[col] = val; return api; },
      in: () => api,
      order: () => api,
      limit: () => api,
      maybeSingle: async () => {
        if (table === 'org_settings') return { data: null };
        if (table === 'organizations') return { data: null };
        const hit = state.payouts.find((p) => Object.entries(filter).every(([k, v]) => p[k] === v));
        return { data: hit ? { ...hit } : null, error: null };
      },
      update: (patch) => ({
        eq: (col, val) => ({
          eq: (col2, val2) => {
            const idx = state.payouts.findIndex((p) => p[col] === val && p[col2] === val2);
            if (idx === -1) return { select: () => ({ maybeSingle: async () => ({ data: null }) }) };
            log.updates.push({ table, patch, match: { [col]: val, [col2]: val2 } });
            Object.assign(state.payouts[idx], patch);
            return { select: () => ({ maybeSingle: async () => ({ data: { ...state.payouts[idx] } }) }) };
          },
          then: (resolve) => {
            const idx = state.payouts.findIndex((p) => p[col] === val);
            if (idx !== -1) {
              log.updates.push({ table, patch, match: { [col]: val } });
              Object.assign(state.payouts[idx], patch);
            }
            return Promise.resolve({ error: null }).then(resolve);
          },
        }),
      }),
      then: (resolve) => Promise.resolve({ data: state.payouts, error: null }).then(resolve),
    };
    return api;
  };

  const db = {
    state,
    log,
    schema: (schemaName) => ({
      from: (table) => {
        if (schemaName === 'public' && table === 'tenants') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: { code: tenantCode, is_active: true } }),
              }),
            }),
          };
        }
        return tableApi(table);
      },
      rpc: async (fn, args) => {
        log.rpc.push({ fn, args });
        return { data: rpcResult, error: null };
      },
    }),
  };
  return db;
}

const baseRow = (over = {}) => ({
  id: 'payout-1',
  organization_id: 'org-1',
  member_id: 'member-1',
  account_id: 'acct-1',
  journal_entry_id: 'entry-1',
  idempotency_key: 'wd-1',
  amount: '5000',
  currency: 'UGX',
  destination_phone: '0772123456',
  status: 'pending',
  created_at: '2026-11-01T00:00:00Z',
  ...over,
});

console.log('== 1. claim is conditional, so two workers cannot take one row ==');
{
  const db = makeDb({ payouts: [baseRow()] });
  const claimed = await claimNextPayout(db, 'org-1');
  record('a pending row is claimed', !!claimed && claimed.status === 'sending');
  record('claimed_at is recorded', !!(claimed && claimed.claimed_at));
  const again = await claimNextPayout(db, 'org-1');
  record('the same row cannot be claimed twice', again === null);
}

console.log('\n== 2. a confirmed send marks the row sent ==');
{
  const db = makeDb({ payouts: [baseRow({ status: 'sending' })] });
  const out = await settlePayout(db, baseRow({ status: 'sending' }), {
    ok: true, ambiguous: false, status: 'success',
    payoutId: 'np-1', reference: 'REF1', providerPayoutId: 'PP1',
    amount: 5000, currency: 'UGX', failureReason: null, fundingStatus: 'backed',
    httpStatus: 200, raw: {},
  });
  record('outcome is sent', out.outcome === 'sent');
  record('no reversal is written on success', out.reversed === false);
  record('no reversal RPC is called', db.log.rpc.length === 0);
  const row = db.state.payouts[0];
  record('status is sent', row.status === 'sent', row.status);
  record('provider_ref is stored', row.provider_ref === 'PP1' || row.provider_ref === 'REF1', String(row.provider_ref));
}

console.log('\n== 3. a hard rejection reverses the member debit ==');
{
  const db = makeDb({ payouts: [baseRow({ status: 'sending' })], rpcResult: { reversed: true } });
  const out = await settlePayout(db, baseRow({ status: 'sending' }), {
    ok: false, ambiguous: false, status: 'failed',
    payoutId: null, reference: null, providerPayoutId: null,
    amount: 5000, currency: 'UGX', failureReason: 'insufficient float',
    fundingStatus: 'unbacked', httpStatus: 409, raw: {},
  });
  record('outcome is failed', out.outcome === 'failed');
  record('the reversal happened', out.reversed === true);
  record('reverse_failed_payout was called exactly once',
    db.log.rpc.length === 1 && db.log.rpc[0].fn === 'reverse_failed_payout',
    db.log.rpc.map((r) => r.fn).join(','));
  record('the reversal carries the payout id', db.log.rpc[0].args.p_payout_id === 'payout-1');
  record('the reversal carries a reason', String(db.log.rpc[0].args.p_reason).length > 0);
}

console.log('\n== 4. an ambiguous send is NEVER reversed and NEVER marked failed ==');
{
  // This is the single most dangerous case in the whole system. NaJiki timed out
  // after the debit; the money may have left. Reversing would pay the member
  // twice. Marking 'failed' would authorise exactly that reversal.
  const db = makeDb({ payouts: [baseRow({ status: 'sending' })] });
  const out = await settlePayout(db, baseRow({ status: 'sending' }), {
    ok: false, ambiguous: true, status: 'unknown',
    payoutId: null, reference: 'REF?', providerPayoutId: null,
    amount: 5000, currency: 'UGX', failureReason: null,
    fundingStatus: null, httpStatus: 0, raw: {},
  });
  record('outcome is retry, not failed', out.outcome === 'retry', out.outcome);
  record('no reversal RPC is called', db.log.rpc.length === 0);
  record('the row is NOT marked failed', db.state.payouts[0].status !== 'failed', db.state.payouts[0].status);
  record('the row goes back to pending for reconciliation',
    db.state.payouts[0].status === 'pending', db.state.payouts[0].status);
  record('it is flagged unconfirmed',
    String(db.state.payouts[0].failure_reason).includes('unconfirmed'),
    String(db.state.payouts[0].failure_reason));
}

console.log('\n== 5. a reversal failure is surfaced, not swallowed ==');
{
  const db = makeDb({ payouts: [baseRow({ status: 'sending' })] });
  // Simulate the RPC erroring (e.g. missing SYS-WALLET-01).
  db.schema = ((orig) => (s) => {
    const inner = orig(s);
    return { ...inner, rpc: async () => ({ data: null, error: { message: 'Missing cash account' } }) };
  })(db.schema);
  const out = await settlePayout(db, baseRow({ status: 'sending' }), {
    ok: false, ambiguous: false, status: 'failed',
    payoutId: null, reference: null, providerPayoutId: null,
    amount: 5000, currency: 'UGX', failureReason: 'rejected',
    fundingStatus: null, httpStatus: 422, raw: {},
  });
  record('the outcome is retry so it is retried, not lost', out.outcome === 'retry');
  record('the message says a manual correction is needed',
    /manual correction required/i.test(out.message), out.message);
  record('reversed is false because it did not happen', out.reversed === false);
}

console.log('\n== 6. the queue drainer sends with the SACCO tenant code ==');
{
  const db = makeDb({ payouts: [baseRow()], tenantCode: 'kun-sac' });
  const sent = [];
  const outcomes = await dispatchPendingPayouts(
    { db, sender: async (req) => { sent.push(req); return {
      ok: true, ambiguous: false, status: 'success', payoutId: 'np', reference: 'R',
      providerPayoutId: 'PP', amount: req.amount, currency: 'UGX',
      failureReason: null, fundingStatus: 'backed', httpStatus: 200, raw: {},
    }; } },
    'org-1',
    5
  );

  record('one payout was dispatched', outcomes.length === 1 && outcomes[0].outcome === 'sent');
  record('the sender was called once', sent.length === 1);
  record('tenantCode is the NaJiki tenant code, not the org uuid',
    sent[0].tenantCode === 'kun-sac', sent[0].tenantCode);
  record('amount is a number', typeof sent[0].amount === 'number', typeof sent[0].amount);
  record('the idempotency key is derived from the payout id',
    sent[0].idempotencyKey === 'kunity-payout-payout-1', sent[0].idempotencyKey);
  record('the phone is the recorded destination', sent[0].phoneNumber === '0772123456', sent[0].phoneNumber);
  record('metadata carries the ledger ids',
    sent[0].metadata.kunityPayoutId === 'payout-1' && sent[0].metadata.journalEntryId === 'entry-1');
}

console.log('\n== 7. a payout with no destination phone is reversed, not stranded ==');
{
  const db = makeDb({ payouts: [baseRow({ destination_phone: null })] });
  const outcomes = await dispatchPendingPayouts({ db, sender: async () => { throw new Error('must not be called'); } }, 'org-1', 5);
  record('it is reported as failed', outcomes[0].outcome === 'failed', outcomes[0].outcome);
  record('the debit was reversed', outcomes[0].reversed === true);
  record('reverse_failed_payout was called', db.log.rpc.some((r) => r.fn === 'reverse_failed_payout'));
}

console.log('\n== 8. a missing tenant mapping stops the payout without losing it ==');
{
  const db = makeDb({ payouts: [baseRow()], tenantCode: '' });
  // Empty tenant code -> the tenants lookup returns '' which the resolver treats
  // as absent; organizations also returns null, so resolution fails.
  const outcomes = await dispatchPendingPayouts({ db, sender: async () => { throw new Error('must not be called'); } }, 'org-1', 5);
  record('nothing was sent', outcomes[0].outcome === 'retry', outcomes[0].outcome);
  record('the row stays pending so it can be retried later',
    db.state.payouts[0].status === 'pending', db.state.payouts[0].status);
  record('the message explains what to configure',
    /tenant/i.test(outcomes[0].message), outcomes[0].message);
}

console.log(`\n${results.filter((r) => r.pass).length}/${results.length} passed`);
const failed = results.filter((r) => !r.pass);
if (failed.length) {
  console.log('\nFAILURES:');
  for (const f of failed) console.log(`  - ${f.name} (${f.detail})`);
  process.exit(1);
}
