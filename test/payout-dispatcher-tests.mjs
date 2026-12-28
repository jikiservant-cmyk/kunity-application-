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
  reconcileUnconfirmedPayouts,
  recoverOrphanedPayouts,
  ORPHANED_CLAIM_AFTER_MS,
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
    const matchesFilter = (p) =>
      Object.entries(filter).every(([k, v]) =>
        v === null ? p[k] === null || p[k] === undefined : p[k] === v
      );
    const api = {
      select: () => api,
      eq: (col, val) => { filter[col] = val; return api; },
      is: (col, val) => { filter[col] = val; return api; },
      in: () => api,
      order: () => api,
      limit: () => api,
      maybeSingle: async () => {
        if (table === 'org_settings') return { data: null };
        if (table === 'organizations') return { data: null };
        const hit = state.payouts.find(matchesFilter);
        return { data: hit ? { ...hit } : null, error: null };
      },
      // `select(...).eq(...).order(...).limit(...)` awaited without maybeSingle.
      // The claim uses this shape AND passes an explicit payout id, so the fake
      // must apply the filters exactly as PostgREST would — otherwise a test
      // "proves" a targeted claim is targeted when it is not.
      then: (resolve) =>
        Promise.resolve({ data: state.payouts.filter(matchesFilter), error: null }).then(resolve),
      // Filter-accumulating update chain. Supports eq (equality) and is (null
      // test), which is what the claim condition and the reconciliation query
      // actually use.
      update: (patch) => {
        const filters = [];
        const apply = () => {
          const idx = state.payouts.findIndex((p) =>
            filters.every(([col, val]) => (val === null ? p[col] === null || p[col] === undefined : p[col] === val))
          );
          if (idx === -1) return null;
          log.updates.push({ table, patch, match: Object.fromEntries(filters) });
          Object.assign(state.payouts[idx], patch);
          return { ...state.payouts[idx] };
        };
        const chain = {
          eq: (col, val) => { filters.push([col, val]); return chain; },
          is: (col, val) => { filters.push([col, val]); return chain; },
          select: () => ({ maybeSingle: async () => ({ data: apply(), error: null }) }),
          then: (resolve) => { apply(); return Promise.resolve({ error: null }).then(resolve); },
        };
        return chain;
      },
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
  attempts: 0,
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
  const ownershipDb = makeDb({ payouts: [baseRow({ id: 'claim-a' }), baseRow({ id: 'claim-b' })] });
  const claimA = await claimNextPayout(ownershipDb, 'org-1');
  const claimB = await claimNextPayout(ownershipDb, 'org-1');
  record('successive send claims have distinct ownership tokens', !!claimA?.claimed_by && !!claimB?.claimed_by && claimA.claimed_by !== claimB.claimed_by);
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
    fundingStatus: 'unbacked', httpStatus: 400, raw: {},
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
  // REGRESSION GUARD. This used to park the row in 'pending', which is the
  // claimable state — so the very next worker run claimed it and sent it again.
  // For an ambiguous send that is a double payment. 'sending' is not claimable.
  record('the row is parked OUTSIDE the claimable state (regression: pending caused a resend)',
    db.state.payouts[0].status === 'sending', db.state.payouts[0].status);
  record('it is flagged unconfirmed',
    String(db.state.payouts[0].failure_reason).includes('unconfirmed'),
    String(db.state.payouts[0].failure_reason));
}

console.log('\n== 4h. an HTTP error body cannot authorize a reversal ==');
{
  const row = baseRow({ status: 'sending', claimed_at: '2026-01-01T00:00:00.000Z', claimed_by: 'worker-old' });
  const db = makeDb({ payouts: [row] });
  const out = await settlePayout(db, row, {
    ok: false, ambiguous: false, status: 'failed', httpStatus: 500,
    reference: 'NJK-ERROR', failureReason: 'proxy error body',
  });
  record('a 500 body with status=failed is parked, not reversed', out.outcome === 'retry' && db.log.rpc.length === 0);
  record('the ambiguous row remains out of the claimable state', db.state.payouts[0].status === 'sending' && db.state.payouts[0].failure_reason === 'unconfirmed:awaiting_reconciliation');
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

console.log('\n== 9. an unconfirmed payout is NOT re-claimable (double-payment guard) ==');
{
  // The row left by an ambiguous send, exactly as settlePayout leaves it.
  const parked = baseRow({
    status: 'sending',
    failure_reason: 'unconfirmed:awaiting_reconciliation',
    provider_ref: 'NJK-REF-1',
  });
  {
    const db = makeDb({ payouts: [{ ...parked }] });
    const claimed = await claimNextPayout(db, 'org-1');
    record('a parked unconfirmed row cannot be claimed', claimed === null,
      claimed ? `claimed ${claimed.id}` : 'null');
  }
  {
    // Even if the status were somehow 'pending' again, the reconciliation
    // marker must still make it unclaimable.
    const db = makeDb({ payouts: [{ ...parked, status: 'pending' }] });
    const claimed = await claimNextPayout(db, 'org-1');
    record('a pending row carrying the reconciliation marker cannot be claimed', claimed === null,
      claimed ? `claimed ${claimed.id}` : 'null');
  }
}

console.log('\n== 10. reconciliation drives a parked payout to a terminal state ==');
{
  const parked = baseRow({
    status: 'sending',
    failure_reason: 'unconfirmed:awaiting_reconciliation',
    provider_ref: 'NJK-REF-1',
    updated_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
  });

  {
    const db = makeDb({ payouts: [{ ...parked }] });
    const out = await reconcileUnconfirmedPayouts(
      {
        db,
        statusFetcher: async () => ({
          ok: true, ambiguous: false, status: 'success', payoutId: 'np-1',
          reference: 'NJK-REF-1', providerPayoutId: 'PP9', amount: 5000,
          currency: 'UGX', failureReason: null, fundingStatus: 'backed',
          httpStatus: 200, raw: {},
        }),
      },
      'org-1', 5, 60_000
    );
    record('NaJiki success reconciles the row to sent', out[0].outcome === 'sent', out[0].outcome);
    record('the row is now sent', db.state.payouts[0].status === 'sent', db.state.payouts[0].status);
    record('the reconciliation marker is cleared',
      !db.state.payouts[0].failure_reason, String(db.state.payouts[0].failure_reason));
    record('nothing is reversed on success', db.log.rpc.length === 0, `${db.log.rpc.length} rpc calls`);
  }

  {
    const db = makeDb({ payouts: [{ ...parked }], rpcResult: { reversed: true } });
    const out = await reconcileUnconfirmedPayouts(
      {
        db,
        statusFetcher: async () => ({
          ok: false, ambiguous: false, status: 'failed', payoutId: 'np-1',
          reference: 'NJK-REF-1', providerPayoutId: null, amount: 5000,
          currency: 'UGX', failureReason: 'insufficient funds at provider',
          fundingStatus: null, httpStatus: 200, raw: {},
        }),
      },
      'org-1', 5, 60_000
    );
    record('NaJiki failure reconciles to failed', out[0].outcome === 'failed', out[0].outcome);
    record('the member debit is reversed exactly once',
      db.log.rpc.filter((c) => c.fn === 'reverse_failed_payout').length === 1,
      `${db.log.rpc.length} rpc calls`);
    record('the reconciliation lease is cleared after reversal',
      db.state.payouts[0].claimed_at === null && db.state.payouts[0].claimed_by === null,
      `claim=${db.state.payouts[0].claimed_by}`);
  }

  {
    // Still in flight: the row must stay parked, not be reversed.
    const db = makeDb({ payouts: [{ ...parked }] });
    const out = await reconcileUnconfirmedPayouts(
      {
        db,
        statusFetcher: async () => ({
          ok: false, ambiguous: true, status: 'processing', payoutId: 'np-1',
          reference: 'NJK-REF-1', providerPayoutId: null, amount: 5000,
          currency: 'UGX', failureReason: null, fundingStatus: null,
          httpStatus: 200, raw: {},
        }),
      },
      'org-1', 5, 60_000
    );
    record('a still-processing payout stays parked', out[0].outcome === 'retry', out[0].outcome);
    record('a still-processing payout is not reversed', db.log.rpc.length === 0, `${db.log.rpc.length} rpc calls`);
    record('the row stays unconfirmed', db.state.payouts[0].status === 'sending', db.state.payouts[0].status);
  }

  {
    // Too recent to poll.
    const fresh = baseRow({
      status: 'sending',
      failure_reason: 'unconfirmed:awaiting_reconciliation',
      provider_ref: 'NJK-REF-1',
      updated_at: new Date().toISOString(),
    });
    const db = makeDb({ payouts: [{ ...fresh }] });
    let polled = false;
    const out = await reconcileUnconfirmedPayouts(
      { db, statusFetcher: async () => { polled = true; throw new Error('must not poll'); } },
      'org-1', 5, 60_000
    );
    record('a just-sent payout is not polled yet', polled === false);
    record('it stays in the queue', out[0].outcome === 'retry', out[0].outcome);
  }

  {
    // No reference recorded: cannot poll, must not reverse.
    const db = makeDb({ payouts: [{ ...parked, provider_ref: null }] });
    let polled = false;
    const out = await reconcileUnconfirmedPayouts(
      { db, statusFetcher: async () => { polled = true; throw new Error('must not poll'); } },
      'org-1', 5, 60_000
    );
    record('without a NaJiki reference it is not polled', polled === false);
    record('without a reference the debit is NOT reversed', db.log.rpc.length === 0, `${db.log.rpc.length} rpc calls`);
  }
}

console.log('\n== reconciliation never trusts an error body or an ambiguous verdict ==');
{
  const parked = baseRow({
    status: 'sending',
    failure_reason: 'unconfirmed:awaiting_reconciliation',
    provider_ref: 'NJK-REF-SAFE',
    updated_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
  });

  {
    const db = makeDb({ payouts: [{ ...parked }] });
    const [out] = await reconcileUnconfirmedPayouts({
      db,
      statusFetcher: async () => ({
        ok: false, ambiguous: false, status: 'success', httpStatus: 500,
        reference: 'NJK-REF-SAFE', providerPayoutId: null,
      }),
    }, 'org-1', 5, 0);
    record('a 500 body cannot mark an unpaid row sent', out?.outcome === 'retry' && db.state.payouts[0].status === 'sending', out?.outcome);
    record('a 500 body causes no reversal', db.log.rpc.length === 0, `${db.log.rpc.length} rpc calls`);
  }

  {
    const db = makeDb({ payouts: [{ ...parked }] });
    const [out] = await reconcileUnconfirmedPayouts({
      db,
      statusFetcher: async () => ({
        ok: false, ambiguous: true, status: 'failed', httpStatus: 200,
        reference: 'NJK-REF-SAFE', providerPayoutId: null,
      }),
    }, 'org-1', 5, 0);
    record('an ambiguous failed verdict stays parked', out?.outcome === 'retry' && db.state.payouts[0].status === 'sending', out?.outcome);
    record('an ambiguous failed verdict is never reversed', db.log.rpc.length === 0, `${db.log.rpc.length} rpc calls`);
  }
}

console.log('\n== 11. NaJiki idempotency replays are not mistaken for rejections ==');
{
  // sendPayout must translate the two replay codes into opposite outcomes.
  const { sendPayout } = await import('../lib/payments/najiki-payout.ts');
  process.env.NAJIKI_API_URL = 'https://najiki.test';
  process.env.NAJIKI_API_KEY = 'test-key';

  const req = {
    tenantCode: 'kun-sac', amount: 5000, currency: 'UGX',
    phoneNumber: '0772123456', idempotencyKey: 'kunity-payout-payout-1',
    externalEntityId: 'member-1', reasonCode: 'savings_withdrawal',
    description: 'SACCO withdrawal', metadata: {},
  };
  const realFetch = globalThis.fetch;

  {
    globalThis.fetch = async () => new Response(JSON.stringify({
      error: 'already in flight', code: 'PAYOUT_IDEMPOTENCY_AMBIGUOUS',
      ambiguous: true, duplicate: true, reference: 'NJK-REF-1', status: 'processing',
    }), { status: 409, headers: { 'content-type': 'application/json' } });
    const r = await sendPayout(req);
    record('a replay with AMBIGUOUS stays ambiguous', r.ambiguous === true, `ambiguous=${r.ambiguous}`);
    record('a replay with AMBIGUOUS is never reported as failed', r.status !== 'failed', r.status);
    record('the replay is flagged as a duplicate', r.duplicate === true);
  }

  {
    globalThis.fetch = async () => new Response(JSON.stringify({
      error: 'key spent', code: 'PAYOUT_IDEMPOTENCY_SPENT',
      duplicate: true, reference: 'NJK-REF-1', status: 'failed',
      failureReason: 'provider rejected',
    }), { status: 409, headers: { 'content-type': 'application/json' } });
    const r = await sendPayout(req);
    record('a replay with SPENT maps to failed', r.status === 'failed', r.status);
    record('a SPENT replay is not ambiguous', r.ambiguous === false, `ambiguous=${r.ambiguous}`);
  }

  globalThis.fetch = realFetch;
}

// ---------------------------------------------------------------------------
// Round 22 regressions. Both of these were real, and both were live.
// ---------------------------------------------------------------------------
console.log('\n== round 22: hard failure on a sending row must still reverse ==');
{
  // The row is 'sending' at the moment NaJiki reports a hard failure. Round 21's
  // blanket 'sending' guard made the reversal raise, which stranded the member's
  // money: the webhook 500s, NaJiki retries, it raises again, forever.
  //
  // p_confirm_not_sent is the provider's "nothing was sent" verdict. If this
  // stops being passed, money gets stranded again — so assert the call shape.
  const calls = [];
  const db = {
    schema() { return this; },
    from() { return this; },
    update() { return this; },
    eq() { return this; },
    is() { return this; },
    select() { return this; },
    maybeSingle() { return Promise.resolve({ data: null, error: null }); },
    rpc(name, args) {
      calls.push({ name, args });
      return Promise.resolve({ data: { reversed: true, already_reversed: false }, error: null });
    },
    then(res) { return Promise.resolve({ data: null, error: null }).then(res); },
  };

  const out = await settlePayout(db, baseRow({ status: 'sending' }), {
    status: 'failed',
    reference: 'NJK-REF-1',
    providerPayoutId: 'PP-1',
    failureReason: 'insufficient funds at provider',
  });

  const rev = calls.find((c) => c.name === 'reverse_failed_payout');
  record('a hard failure calls reverse_failed_payout', !!rev);
  record('it passes the provider verdict p_confirm_not_sent=true', rev?.args?.p_confirm_not_sent === true,
    `got ${JSON.stringify(rev?.args?.p_confirm_not_sent)}`);
  record('the payout is reported failed, not retried forever', out.outcome === 'failed', out.outcome);
}

console.log('\n== round 22: an ambiguous send must NOT claim a provider verdict ==');
{
  // The mirror image. Here NaJiki did not tell us anything conclusive, so the
  // money may be in the air. Passing p_confirm_not_sent here would re-open the
  // double-pay hole, so assert the opposite: no reversal at all.
  const calls = [];
  const db = {
    schema() { return this; },
    from() { return this; },
    update() { return this; },
    eq() { return this; },
    is() { return this; },
    select() { return this; },
    maybeSingle() { return Promise.resolve({ data: null, error: null }); },
    rpc(name, args) {
      calls.push({ name, args });
      return Promise.resolve({ data: null, error: null });
    },
    then(res) { return Promise.resolve({ data: null, error: null }).then(res); },
  };

  const out = await settlePayout(db, baseRow({ status: 'sending' }), {
    status: 'processing',
    reference: 'NJK-REF-2',
  });

  record('an ambiguous send never calls reverse_failed_payout',
    !calls.some((c) => c.name === 'reverse_failed_payout'));
  record('the row stays parked as sending for reconciliation', out.reversed === false);
  record('it is reported as retry, not failed', out.outcome === 'retry', out.outcome);
}

// ---------------------------------------------------------------------------
// Targeted dispatch.
//
// Live incident: a member withdrew UGX 2,500 and was debited, but the payout row
// sat 'pending' with attempts = 0 forever because no scheduler was ever wired to
// /api/cron/payouts. The withdrawal route now drains the payout it just created.
//
// The drain must be TARGETED. If it simply took the oldest pending row, one
// stuck row at the head of the queue would starve every later withdrawal — the
// same bug, permanently.
// ---------------------------------------------------------------------------
console.log('\n== targeted dispatch (the "wallet deducted, money never arrived" fix) ==');
{
  // The stuck row is OLDER, so an untargeted drain would claim it first.
  const olderStuck = baseRow({
    id: 'payout-stuck',
    created_at: '2026-11-01T00:00:00Z',
    status: 'pending',
    failure_reason: 'unconfirmed:awaiting_reconciliation',
  });
  // The row this withdrawal just created is NEWER.
  const fresh = baseRow({
    id: 'payout-fresh',
    created_at: '2026-11-02T00:00:00Z',
    status: 'pending',
    failure_reason: null,
  });

  const sent = [];
  const db = makeDb({ payouts: [olderStuck, fresh] });
  const outcomes = await dispatchPendingPayouts(
    { db, sender: async (req) => { sent.push(req.idempotencyKey); return {
      ok: true, ambiguous: false, status: 'success',
      payoutId: 'np-2', reference: 'REF2', providerPayoutId: 'PP2',
      amount: 5000, currency: 'UGX', failureReason: null, fundingStatus: 'backed',
      httpStatus: 200, raw: {},
    }; } },
    'org-1',
    1,
    'payout-fresh'
  );

  record('a targeted dispatch sends the requested payout even when an older row is pending',
    sent.includes('kunity-payout-payout-fresh'), JSON.stringify(sent));
  record('it does not send the older stuck row',
    !sent.includes('kunity-payout-payout-stuck'), JSON.stringify(sent));
  record('the targeted payout reaches a terminal state', outcomes[0]?.outcome === 'sent', outcomes[0]?.outcome);

  const stuckAfter = db.state.payouts.find((p) => p.id === 'payout-stuck');
  record('the older stuck row is left untouched, not silently skipped or reversed',
    stuckAfter.status === 'pending', stuckAfter.status);
}
{
  const db = makeDb({ payouts: [baseRow({ id: 'payout-a', status: 'pending' })] });
  const sent = [];
  const outcomes = await dispatchPendingPayouts(
    { db, sender: async (req) => { sent.push(req.idempotencyKey); return {
      ok: true, ambiguous: false, status: 'success',
      payoutId: 'np-3', reference: 'REF3', providerPayoutId: 'PP3',
      amount: 5000, currency: 'UGX', failureReason: null, fundingStatus: 'backed',
      httpStatus: 200, raw: {},
    }; } },
    'org-1',
    1,
    'payout-does-not-exist'
  );
  record('a targeted dispatch for an unknown/already-sent payout sends nothing',
    sent.length === 0 && outcomes.length === 0, `${JSON.stringify(sent)} ${outcomes.length}`);

  const otherAfter = db.state.payouts.find((p) => p.id === 'payout-a');
  record('and it does not fall back to draining an unrelated pending payout',
    otherAfter.status === 'pending', otherAfter.status);
}

// ---------------------------------------------------------------------------
// Interrupted claims.
//
// The inline send runs inside an HTTP request, so the host can kill it mid-send.
// The row is then 'sending' with failure_reason IS NULL — a shape reconciliation
// never selects, because it only looks for 'unconfirmed:awaiting_reconciliation'.
// Left alone, the member's money is in limbo with no automatic path out.
// ---------------------------------------------------------------------------
console.log('\n== a claim whose worker died can be recovered, and never re-sent ==');
{
  // Claimed moments ago: a send may still be running, so recovery must wait.
  const justNow = new Date().toISOString();
  const orphan = baseRow({
    id: 'payout-orphan',
    status: 'sending',
    failure_reason: null,
    created_at: justNow,
    claimed_at: justNow,
    updated_at: justNow,
  });
  const db = makeDb({ payouts: [orphan] });

  // A row that was just claimed must NOT be touched: a send may still be running.
  const tooSoon = await recoverOrphanedPayouts({ db }, 'org-1', 10);
  record('a claim that is still in flight is left alone', tooSoon === 0, String(tooSoon));
  record('and it keeps its null failure_reason',
    db.state.payouts[0].failure_reason === null, String(db.state.payouts[0].failure_reason));

  // Age past the window (simulated with a zero-length window): now it is marked.
  const recovered = await recoverOrphanedPayouts({ db }, 'org-1', 10, 0);
  record('an interrupted claim is marked for reconciliation', recovered === 1, String(recovered));
  record('the marker is the one the reconciler already understands',
    db.state.payouts[0].failure_reason === 'unconfirmed:awaiting_reconciliation',
    String(db.state.payouts[0].failure_reason));
  record('it stays sending, so it is still not claimable and cannot be re-sent',
    db.state.payouts[0].status === 'sending', String(db.state.payouts[0].status));
  record('recovery never calls the sender',
    db.log.updates.every((u) => u.patch.status === undefined),
    JSON.stringify(db.log.updates.map((u) => Object.keys(u.patch))));
  record('recovery never calls reverse_failed_payout',
    !db.log.rpc.some((c) => c.fn === 'reverse_failed_payout'),
    JSON.stringify(db.log.rpc.map((c) => c.fn)));

  const again = await recoverOrphanedPayouts({ db }, 'org-1', 10, 0);
  record('running it again is a no-op (no double marking)', again === 0, String(again));

  record('the recovery window is longer than any provider call we make (35s)',
    ORPHANED_CLAIM_AFTER_MS > 35000, String(ORPHANED_CLAIM_AFTER_MS));
}
{
  // A row that settled before recovery ran must not be re-marked.
  const longAgo = new Date(Date.now() - 3600_000).toISOString();
  const settled = baseRow({
    id: 'payout-settled',
    status: 'sent',
    failure_reason: null,
    created_at: longAgo,
    claimed_at: longAgo,
    updated_at: longAgo,
  });
  const db = makeDb({ payouts: [settled] });
  const recovered = await recoverOrphanedPayouts({ db }, 'org-1', 10, 0);
  record('a settled payout is never touched by recovery', recovered === 0, String(recovered));
  record('and it stays sent', db.state.payouts[0].status === 'sent', String(db.state.payouts[0].status));
}

console.log('\n== a reconciliation lease prevents concurrent provider polls ==');
{
  const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const db = makeDb({
    payouts: [baseRow({
      status: 'sending',
      failure_reason: 'unconfirmed:awaiting_reconciliation',
      provider_ref: 'NJK-REF-LEASE',
      claimed_at: null,
      claimed_by: null,
      updated_at: old,
    })],
  });

  let polls = 0;
  let announcePolling;
  let releasePolling;
  const polling = new Promise((resolve) => { announcePolling = resolve; });
  const gate = new Promise((resolve) => { releasePolling = resolve; });
  const first = reconcileUnconfirmedPayouts({
    db,
    statusFetcher: async () => {
      polls += 1;
      announcePolling();
      await gate;
      return {
        ok: false,
        ambiguous: false,
        status: 'processing',
        reference: 'NJK-REF-LEASE',
        providerPayoutId: null,
      };
    },
  }, 'org-1', 5, 0);

  await polling;
  try {
    const second = await reconcileUnconfirmedPayouts({
      db,
      statusFetcher: async () => {
        polls += 1;
        throw new Error('a concurrent poll must not happen');
      },
    }, 'org-1', 5, 0);
    record('a second worker does not call the provider while the lease is held', polls === 1, `polls=${polls}`);
    record('the second worker reports the lease instead of polling', /lease/.test(second[0]?.message || ''), second[0]?.message);
    record('the first worker still owns the claim', typeof db.state.payouts[0].claimed_by === 'string', String(db.state.payouts[0].claimed_by));
  } finally {
    releasePolling();
  }
  const firstOutcome = await first;
  record('the original provider read can finish normally', firstOutcome[0]?.outcome === 'retry', firstOutcome[0]?.outcome);
  record('finishing releases the lease without sending or reversing', db.state.payouts[0].claimed_at === null && polls === 1 && db.log.rpc.length === 0, `polls=${polls}, rpc=${db.log.rpc.length}`);
}

console.log(`\n${results.filter((r) => r.pass).length}/${results.length} passed`);
const failed = results.filter((r) => !r.pass);
if (failed.length) {
  console.log('\nFAILURES:');
  for (const f of failed) console.log(`  - ${f.name} (${f.detail})`);
  process.exit(1);
}
