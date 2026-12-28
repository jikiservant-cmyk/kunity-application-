/**
 * Payout production-readiness: the states a real provider outage produces.
 *
 * WHY THIS EXISTS
 *
 *   The existing dispatcher tests check the happy path and the explicit NaJiki
 *   verdicts. They do not cover what happens when the request never returns a
 *   reference at all — a network drop, a 502 from a proxy, a DNS failure. Those
 *   are the common production failures, and they are the ones that strand a
 *   member's money.
 *
 *   Each scenario here is driven through the REAL dispatcher against a stateful
 *   fake database, so the assertion is about the resulting ROW STATE, not about
 *   a function's return value. Row state is what a human later has to act on.
 *
 * Run: node test/payout-production-edge-tests.mjs
 */
import { register } from 'node:module';
register(new URL('./lib/ts-resolve-hooks.mjs', import.meta.url));

const { dispatchPendingPayouts, reconcileUnconfirmedPayouts, claimNextPayout } =
  await import('../lib/payments/payout-dispatcher.ts');
const { mapPayoutStatus } = await import('../lib/payments/najiki-payout.ts');

let passed = 0;
let failed = 0;
const record = (name, ok, detail = '') => {
  if (ok) {
    passed++;
    console.log(`  ✅ PASS  ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.log(`  ❌ FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

// ---------------------------------------------------------------------------
// A fake supabase client with REAL filter semantics, including `.is()`.
//
// The old fake treated `.is('failure_reason', null)` and `.eq('failure_reason',
// null)` identically, so it could not tell a correct claim guard from a broken
// one. PostgREST `.eq(col, null)` means `col = NULL`, which is never true, so
// getting this wrong is the difference between "claims work" and "the queue
// never drains".
// ---------------------------------------------------------------------------
function makeDb({ payouts = [], tenantCode = 'kun-sac', rpc, beforeUpdate, updateError } = {}) {
  const state = { payouts: payouts.map((p) => ({ ...p })) };
  const log = { updates: [], rpc: [], selects: [] };

  const matches = (row, filters) =>
    filters.every(([col, op, val]) => {
      const v = row[col];
      if (op === 'is') return val === null ? v === null || v === undefined : v === val;
      if (op === 'eq') return v === val;
      if (op === 'like') {
        if (typeof v !== 'string' || typeof val !== 'string') return false;
        const rx = new RegExp('^' + val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*') + '$');
        return rx.test(v);
      }
      return false;
    });

  const tableApi = (table) => {
    let filters = [];  // per-call chain: a new from() starts clean
    const api = {
      select() { log.selects.push({ table, filters: [...filters] }); return api; },
      eq(col, val) { filters.push([col, 'eq', val]); return api; },
      is(col, val) { filters.push([col, 'is', val]); return api; },
      like(col, val) { filters.push([col, 'like', val]); return api; },
      in() { return api; },
      order() { return api; },
      limit() { return api; },
      maybeSingle() {
        const hit = state.payouts.find((p) => matches(p, filters));
        return { data: hit ? { ...hit } : null, error: null };
      },
      update(patch) {
        const upd = [];
        const apply = () => {
          beforeUpdate?.(patch, state);
          const idx = state.payouts.findIndex((p) => matches(p, upd));
          if (idx === -1) return null;
          log.updates.push({ table, patch, match: upd.map(([c, , v]) => [c, v]) });
          Object.assign(state.payouts[idx], patch);
          return { ...state.payouts[idx] };
        };
        const chain = {
          eq(c, v) { upd.push([c, 'eq', v]); return chain; },
          is(c, v) { upd.push([c, 'is', v]); return chain; },
          like(c, v) { upd.push([c, 'like', v]); return chain; },
          select() { return { maybeSingle() { const error = updateError?.(patch); return { data: error ? null : apply(), error: error ?? null }; } }; },
          then(resolve) { const error = updateError?.(patch); if (!error) apply(); return Promise.resolve({ error: error ?? null }).then(resolve); },
        };
        return chain;
      },
      then(resolve) {
        const rows = state.payouts.filter((p) => matches(p, filters));
        return Promise.resolve({ data: rows.map((r) => ({ ...r })), error: null }).then(resolve);
      },
    };
    return api;
  };

  return {
    state,
    log,
    schema: () => ({
      from: (table) => {
        if (table === 'tenants') {
          return {
            select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { code: tenantCode, is_active: true } }) }) }),
          };
        }
        return tableApi(table);
      },
      rpc: async (fn, args) => {
        log.rpc.push({ fn, args });
        if (rpc) return rpc(fn, args, state);
        // Emulate the REAL reverse_failed_payout: it writes the member's
        // journal entry, credits the wallet AND moves the payout row to
        // 'failed' + reversal_entry_id in one transaction. A fake that only
        // returns {reversed:true} cannot distinguish a correct double-entry
        // reversal from a caller that forgot to update the row.
        if (fn === 'reverse_failed_payout') {
          const target = state.payouts.find((p) => p.id === args?.p_payout_id);
          if (target) {
            target.status = 'failed';
            target.reversal_entry_id = 'entry-reversal-' + target.id;
            target.failure_reason = String(args?.p_reason ?? 'reversed').slice(0, 200);
          }
          return { data: { reversed: true, already_reversed: false }, error: null };
        }
        return { data: { reversed: true }, error: null };
      },
    }),
  };
}

const row = (over = {}) => ({
  id: 'p1',
  organization_id: 'org-1',
  member_id: 'member-1',
  account_id: 'acct-1',
  journal_entry_id: 'entry-1',
  idempotency_key: 'wd-1',
  amount: '5000',
  currency: 'UGX',
  destination_phone: '0772123456',
  status: 'pending',
  failure_reason: null,
  attempts: 0,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  ...over,
});

// ===========================================================================
console.log('\n== 1. A transport failure with no reference must NOT become a dead end ==');

{
  // Exactly what sendPayout returns on a network drop / 502 with no JSON body.
  const db = makeDb({ payouts: [row()] });
  const outcomes = await dispatchPendingPayouts(
    {
      db,
      sender: async () => ({
        ok: false,
        ambiguous: true,
        status: 'unknown',
        payoutId: null,
        reference: null,
        providerPayoutId: null,
        amount: 5000,
        currency: 'UGX',
        failureReason: null,
        fundingStatus: null,
        httpStatus: 0,
        raw: null,
        error: 'NaJiki payout request failed before a response: ECONNRESET',
      }),
    },
    'org-1',
    5
  );

  const r = db.state.payouts[0];
  record('an ambiguous send leaves the row out of the claimable set',
    r.status !== 'pending', `status=${r.status}`);
  record('the outcome is reported as retry, not as a success',
    outcomes[0]?.outcome === 'retry', String(outcomes[0]?.outcome));

  // THE DEFECT: with no provider reference, the row can never be reconciled,
  // and nothing else ever looks at it again.
  const reclog = await reconcileUnconfirmedPayouts({ db, statusFetcher: async () => { throw new Error('must not be called'); } }, 'org-1', 5, 0);
  record('reconciliation can still find it (an unreconcilable row must be visible)',
    reclog.length === 1, `reconcile outcomes=${reclog.length}`);

  const hasRef = r.provider_ref != null;
  record('a row with no provider reference is reported to a human, not returned as retry',
    !hasRef && reclog[0]?.outcome !== 'retry',
    `provider_ref=${r.provider_ref} outcome=${reclog[0]?.outcome}`);
}

console.log('\n== 2. No ambiguous path may ever reverse the member\'s debit ==');

{
  for (const ambiguity of [
    { label: 'transport failure', status: 'unknown', ambiguous: true },
    { label: 'NaJiki says processing', status: 'processing', ambiguous: false },
    { label: 'NaJiki ambiguous flag', status: 'pending', ambiguous: true },
  ]) {
    const db = makeDb({ payouts: [row()] });
    await dispatchPendingPayouts(
      {
        db,
        sender: async () => ({
          ok: false, ambiguous: ambiguity.ambiguous, status: ambiguity.status,
          payoutId: null, reference: null, providerPayoutId: null,
          amount: 5000, currency: 'UGX', failureReason: null,
          fundingStatus: null, httpStatus: 0, raw: null, error: 'x',
        }),
      },
      'org-1', 5
    );
    const reversed = db.log.rpc.some((c) => c.fn === 'reverse_failed_payout');
    record(`${ambiguity.label} does NOT reverse`, !reversed);
  }
}

console.log('\n== 3. A hard failure MUST reverse, exactly once ==');

{
  // No rpc override: use the emulated reverse_failed_payout so the row state is
  // actually updated, exactly as the real RPC does it.
  const db = makeDb({ payouts: [row()] });
  const out = await dispatchPendingPayouts(
    {
      db,
      sender: async () => ({
        ok: false, ambiguous: false, status: 'failed',
        payoutId: 'n1', reference: 'NJK-1', providerPayoutId: 'pp-1',
        amount: 5000, currency: 'UGX', failureReason: 'insufficient float at provider',
        fundingStatus: 'failed', httpStatus: 200, raw: {},
      }),
    },
    'org-1', 5
  );
  const revCount = db.log.rpc.filter((c) => c.fn === 'reverse_failed_payout').length;
  record('a hard failure reverses once', revCount === 1, `reverse calls=${revCount}`);
  record('the outcome reports the reversal', out[0]?.reversed === true && out[0]?.outcome === 'failed');
  record('the row is terminal failed', db.state.payouts[0].status === 'failed');
}

console.log('\n== 4. The claim cannot be starved by a null filter ==');

{
  // A row with failure_reason NULL must be claimable. If the guard were written
  // as .eq('failure_reason', null) this returns nothing and the queue never runs.
  const db = makeDb({ payouts: [row({ failure_reason: null })] });
  const claimed = await claimNextPayout(db, 'org-1');
  record('a pending row with a null failure_reason is claimable', claimed?.id === 'p1',
    String(claimed?.id));

  // ...and a parked row must not be, even though it is still in the candidate
  // set by status.
  const db2 = makeDb({ payouts: [row({ status: 'pending', failure_reason: 'unconfirmed:awaiting_reconciliation' })] });
  const claimed2 = await claimNextPayout(db2, 'org-1');
  record('a parked row with a reconciliation marker is NOT claimable', claimed2 === null,
    String(claimed2?.id));
}

console.log('\n== 4b. Escalation is recorded and the loop then TERMINATES ==');

{
  // The real failure in production is not one bad run, it is the cron running
  // every five minutes forever. Assert the second pass is a no-op, because a
  // "retry" that never changes anything is how a member stays unpaid while the
  // system reports that it is still trying.
  const db = makeDb({ payouts: [row()] });
  await dispatchPendingPayouts(
    {
      db,
      sender: async () => ({
        ok: false, ambiguous: true, status: 'unknown', payoutId: null,
        reference: null, providerPayoutId: null, amount: 5000, currency: 'UGX',
        failureReason: null, fundingStatus: null, httpStatus: 0, raw: null,
        error: 'fetch failed',
      }),
    },
    'org-1', 5
  );

  const first = await reconcileUnconfirmedPayouts({ db }, 'org-1', 5, 0);
  record('the first pass escalates it', first[0]?.outcome === 'needs_review', String(first[0]?.outcome));
  record('the row now carries an unreconcilable marker',
    String(db.state.payouts[0].failure_reason).startsWith('unreconcilable:'),
    String(db.state.payouts[0].failure_reason));
  record('escalation did NOT reverse the debit (money may have moved)',
    db.log.rpc.filter((c) => c.fn === 'reverse_failed_payout').length === 0);
  record('escalation left it out of the claimable set',
    db.state.payouts[0].status !== 'pending', `status=${db.state.payouts[0].status}`);

  // Second and third cron passes must not touch it again.
  const second = await reconcileUnconfirmedPayouts({ db }, 'org-1', 5, 0);
  const third = await reconcileUnconfirmedPayouts({ db }, 'org-1', 5, 0);
  record('the second pass no longer selects it (no infinite loop)',
    second.length === 0, `picked up ${second.length}`);
  record('the third pass no longer selects it',
    third.length === 0, `picked up ${third.length}`);
  record('the row is still in a state a human can find',
    String(db.state.payouts[0].failure_reason).startsWith('unreconcilable:'));
}

console.log('\n== 4c. A retry after ambiguity must not erase a known reference ==');

{
  // Send attempt 1 reached NaJiki but the response was ambiguous, so we hold a
  // reference. If a later ambiguous settle wrote provider_ref: null, the only
  // reconciliation key would be destroyed.
  const db = makeDb({
    payouts: [row({ provider_ref: 'NJK-KEEP' })],
  });

  const { settlePayout } = await import('../lib/payments/payout-dispatcher.ts');
  await settlePayout(db, db.state.payouts[0], {
    ok: false, ambiguous: true, status: 'unknown', payoutId: null,
    reference: null, providerPayoutId: null, amount: 5000, currency: 'UGX',
    failureReason: null, fundingStatus: null, httpStatus: 0, raw: null, error: 'fetch failed',
  });
  record('an ambiguity with no new reference KEEPS the old one',
    db.state.payouts[0].provider_ref === 'NJK-KEEP',
    String(db.state.payouts[0].provider_ref));
}

console.log('\n== 4d. Provider paid but the write failed: NEVER re-send ==');

{
  // NaJiki accepted and paid. The Supabase update then errors. The money has
  // left; only the bookkeeping failed. Reporting 'retry' here is a double-pay
  // bug, because a retry re-claims and re-sends a payout that already landed.
  const db = makeDb({
    payouts: [row({ status: 'sending' })],
    updateError: () => ({ message: 'connection reset' }),
  });

  const { settlePayout } = await import('../lib/payments/payout-dispatcher.ts');
  const out = await settlePayout(db, db.state.payouts[0], {
    ok: true, ambiguous: false, status: 'success', payoutId: 'n1',
    reference: 'NJK-PAID', providerPayoutId: 'pp-1', amount: 5000,
    currency: 'UGX', failureReason: null, fundingStatus: null, httpStatus: 200, raw: {},
  });

  record('a failed write after a real payment is NOT reported as retry',
    out.outcome !== 'retry', `outcome=${out.outcome}`);
  record('it is escalated for review', out.outcome === 'needs_review', `outcome=${out.outcome}`);
  record('it is never reported as a clean sent (the row did not record)',
    out.outcome !== 'sent');
  record('it did not reverse a payout the provider already paid', out.reversed === false);
  record('failed fallback is reported honestly', out.message.includes('Review marker also failed'));
}

console.log('\n== 4e. The escalations leave the row un-claimable ==');

{
  // Both escalations must survive the claim guard, or the next cron run sends
  // the money again.
  for (const reason of ['unreconcilable:no_provider_reference', 'unrecorded:provider_paid_write_failed']) {
    const db = makeDb({ payouts: [row({ status: 'sending', failure_reason: reason })] });
    const claimed = await claimNextPayout(db, 'org-1');
    record(`a '${reason.split(':')[0]}' row is not claimable`, claimed === null, String(claimed?.id));
  }
}

console.log('\n== 4f. Concurrent settlement and failed marker writes ==');
{
  let raced = false;
  const db = makeDb({
    payouts: [row({ status: 'sending', provider_ref: null, failure_reason: 'unconfirmed:awaiting_reconciliation' })],
    beforeUpdate: (patch, state) => {
      if (!raced && patch.failure_reason?.startsWith('unreconcilable:')) {
        raced = true;
        Object.assign(state.payouts[0], { status: 'sent', provider_ref: 'webhook-ref', failure_reason: null });
      }
    },
  });
  await reconcileUnconfirmedPayouts({ db }, 'org-1', 5, 0);
  record('review marker cannot overwrite a webhook settlement', db.state.payouts[0].status === 'sent' && db.state.payouts[0].failure_reason === null);
}
{
  const db = makeDb({
    payouts: [row({ status: 'sending', provider_ref: null, failure_reason: 'unconfirmed:awaiting_reconciliation' })],
    updateError: () => ({ message: 'database unavailable' }),
  });
  const [out] = await reconcileUnconfirmedPayouts({ db }, 'org-1', 5, 0);
  record('failed escalation reports retry, not a saved review marker', out?.outcome === 'retry' && out.message.includes('Could not save'));
  record('failed escalation remains eligible for reconciliation', db.state.payouts[0].failure_reason === 'unconfirmed:awaiting_reconciliation');
}
{
  const db = makeDb({
    payouts: [row({ status: 'sending' })],
    updateError: (patch) => patch.status === 'sent' ? { message: 'response lost' } : null,
    beforeUpdate: (patch, state) => {
      if (patch.failure_reason?.startsWith('unrecorded:')) {
        Object.assign(state.payouts[0], { status: 'sent', provider_ref: 'webhook-ref', failure_reason: null });
      }
    },
  });
  const { settlePayout } = await import('../lib/payments/payout-dispatcher.ts');
  const out = await settlePayout(db, db.state.payouts[0], {
    ok: true, ambiguous: false, status: 'success', payoutId: 'n1', reference: 'paid',
    providerPayoutId: 'pp-1', amount: 5000, currency: 'UGX', failureReason: null,
    fundingStatus: null, httpStatus: 200, raw: {},
  });
  record('paid-write fallback cannot revert a concurrent sent row', db.state.payouts[0].status === 'sent' && db.state.payouts[0].failure_reason === null);
  record('concurrent change is reported instead of claiming it was parked', out.message.includes('changed concurrently'));
}

{
  const db = makeDb({
    payouts: [row({ status: 'sending' })],
    updateError: (patch) => patch.status === 'sent' ? { message: 'response lost' } : null,
  });
  const { settlePayout } = await import('../lib/payments/payout-dispatcher.ts');
  const out = await settlePayout(db, db.state.payouts[0], {
    ok: true, ambiguous: false, status: 'success', payoutId: 'n1', reference: 'paid',
    providerPayoutId: 'pp-1', amount: 5000, currency: 'UGX', failureReason: null,
    fundingStatus: null, httpStatus: 200, raw: {},
  });
  record('successful fallback saves the paid review marker', db.state.payouts[0].failure_reason === 'unrecorded:provider_paid_write_failed' && out.message.includes('Review marker saved'));
}
{
  let raced = false;
  const db = makeDb({ payouts: [row()], beforeUpdate: (patch, state) => {
    if (!raced && patch.status === 'sending') { raced = true; state.payouts[0].attempts = 1; }
  } });
  const stale = await claimNextPayout(db, 'org-1');
  record('stale claim does not overwrite a newer attempt count', stale === null && db.state.payouts[0].attempts === 1);
  const fresh = await claimNextPayout(db, 'org-1');
  record('fresh claim increments the newer count', fresh?.attempts === 2);
}

console.log('\n== 4g. Late responses cannot overwrite a newer settlement or claim ==');
{
  const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  let raced = false;
  const db = makeDb({
    payouts: [row({
      status: 'sending', claimed_at: old, claimed_by: 'worker-old',
      provider_ref: 'NJK-OLD', failure_reason: null,
    })],
    beforeUpdate: (patch, state) => {
      if (!raced && patch.failure_reason === 'unconfirmed:awaiting_reconciliation') {
        raced = true;
        // A webhook wins while the provider request is still unwinding.
        Object.assign(state.payouts[0], {
          status: 'sent', provider_ref: 'WEBHOOK-WIN', failure_reason: null,
          claimed_at: null, claimed_by: null,
        });
      }
    },
  });
  const { settlePayout } = await import('../lib/payments/payout-dispatcher.ts');
  const lateRow = { ...db.state.payouts[0] };
  await settlePayout(db, lateRow, {
    ok: false, ambiguous: true, status: 'unknown', reference: 'NJK-OLD',
    providerPayoutId: null, failureReason: null,
  });
  record('a late ambiguous response cannot resurrect a webhook-sent row',
    db.state.payouts[0].status === 'sent' && db.state.payouts[0].provider_ref === 'WEBHOOK-WIN' && db.state.payouts[0].failure_reason === null,
    JSON.stringify(db.state.payouts[0]));
}
{
  const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  let raced = false;
  const db = makeDb({
    payouts: [row({
      status: 'sending', failure_reason: null, claimed_at: old, claimed_by: 'worker-old',
      updated_at: old, created_at: old,
    })],
    beforeUpdate: (patch, state) => {
      if (!raced && patch.failure_reason === 'unconfirmed:awaiting_reconciliation') {
        raced = true;
        // Another worker acquired a newer claim after the recovery SELECT.
        Object.assign(state.payouts[0], { claimed_at: new Date().toISOString(), claimed_by: 'worker-new' });
      }
    },
  });
  const { recoverOrphanedPayouts } = await import('../lib/payments/payout-dispatcher.ts');
  const recovered = await recoverOrphanedPayouts({ db }, 'org-1', 10, 0);
  record('orphan recovery does not clear a newer worker claim',
    recovered === 0 && db.state.payouts[0].claimed_by === 'worker-new' && db.state.payouts[0].failure_reason === null,
    `recovered=${recovered}, claim=${db.state.payouts[0].claimed_by}`);
}

console.log('\n== 5. Mapping cannot be talked into reversing an in-flight payout ==');

{
  const cases = [
    ['ambiguous flag', { ok: false, ambiguous: true, status: 'failed' }, 'pending'],
    ['no status at all', { ok: false, ambiguous: false, status: 'unknown' }, 'pending'],
    ['explicit failed', { ok: false, ambiguous: false, status: 'failed' }, 'failed'],
    ['explicit success', { ok: true, ambiguous: false, status: 'success' }, 'sent'],
  ];
  for (const [label, input, expected] of cases) {
    const m = mapPayoutStatus(input);
    record(`${label} maps to ${expected}`, m.status === expected, `got ${m.status}`);
  }
  // The dangerous one, stated alone because it is the whole double-pay guard.
  record('ambiguous WINS over status=failed (never reverse money that may have left)',
    mapPayoutStatus({ ok: false, ambiguous: true, status: 'failed' }).status === 'pending');
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
