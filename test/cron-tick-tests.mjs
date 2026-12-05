/**
 * /api/cron/tick — the one URL a scheduler must call.
 *
 * This imports the REAL route handler and stubs only the Supabase client, in the
 * same way test/najiki-webhook-e2e-tests.mjs does. What is under test is the
 * route's decision-making: auth, stage isolation, and that one failing stage
 * cannot stop the others (a NaJiki outage must not also stop loan reminders).
 *
 * Run: node --import ./test/lib/ts-resolve.mjs test/cron-tick-tests.mjs
 */
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { register } from 'node:module';

const SECRET = 'cron_test_secret_0123456789';
process.env.CRON_SECRET = SECRET;
// The route refuses to construct a client without these; the client itself is
// stubbed, so the values only have to be present.
process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'stub-service-role-key';

let passed = 0;
const check = async (name, fn) => {
  try {
    await fn();
    passed++;
    console.log(`  ok - ${name}`);
  } catch (e) {
    console.log(`  FAIL - ${name}: ${e.message}`);
    throw e;
  }
};

// ------------------------------------------------------------- stub client --
const state = {
  rpcCalls: [],
  rpcHandlers: {},
  payoutsQueue: [],
  pendingDeposits: [],
  updates: [],
};

const fake = {
  schema() {
    return fake;
  },
  from(table) {
    const q = { table, filters: {}, payload: null };
    const b = {
      select() {
        return b;
      },
      update(p) {
        q.payload = p;
        return b;
      },
      eq(k, v) {
        q.filters[k] = v;
        return b;
      },
      in(k, v) {
        q.filters[k] = v;
        return b;
      },
      is(k, v) {
        q.filters[k] = v;
        return b;
      },
      order() {
        return b;
      },
      limit() {
        return b;
      },
      maybeSingle() {
        return Promise.resolve({ data: null, error: null });
      },
      single() {
        return Promise.resolve({ data: null, error: null });
      },
      then(res) {
        if (q.payload) {
          state.updates.push({ table, payload: q.payload, filters: q.filters });
          return Promise.resolve({ data: null, error: null }).then(res);
        }
        if (table === 'withdrawal_payouts') {
          return Promise.resolve({ data: state.payoutsQueue, error: null }).then(res);
        }
        // The deposit stage reads payment_requests. Without this the fake always
        // returned an empty table, so every deposit assertion was vacuous.
        if (table === 'payment_requests') {
          return Promise.resolve({ data: state.pendingDeposits, error: null }).then(res);
        }
        return Promise.resolve({ data: [], error: null }).then(res);
      },
    };
    return b;
  },
  rpc(name, args) {
    state.rpcCalls.push({ name, args });
    const h = state.rpcHandlers[name];
    if (!h) return Promise.resolve({ data: null, error: null });
    if (h instanceof Error) throw h;
    return Promise.resolve(h(args));
  },
};

globalThis.__FAKE_SUPABASE_CLIENT__ = fake;

// Resolved from THIS file, never from a hardcoded checkout path (see
// najiki-webhook-e2e-tests.mjs: an absolute path passes locally and fails on CI).
const ROOT_DIR = new URL('../', import.meta.url); // repository root
const REPO_ROOT = fileURLToPath(ROOT_DIR); // plain path; the loader concatenates it
const stubUrl = new URL('test/lib/__stub-supabase.mjs', ROOT_DIR).href;
const nextServerUrl = new URL('node_modules/next/server.js', ROOT_DIR).href;
register(
  'data:text/javascript,' +
    encodeURIComponent(`
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL as pfu } from 'node:url';
// The loader body runs as its own module, so it cannot read import.meta.url
// of this file; the value is substituted in at build time.
const ROOT = ${JSON.stringify(REPO_ROOT)};

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@supabase/supabase-js') {
    return { url: ${JSON.stringify(stubUrl)}, shortCircuit: true };
  }
  if (specifier === 'next/server') {
    return { url: ${JSON.stringify(nextServerUrl)}, shortCircuit: true };
  }

  // The app uses the tsconfig path alias '@/...'. Node knows nothing about it.
  const base = specifier.startsWith('@/')
    ? ROOT + specifier.slice(2)
    : (context.parentURL && context.parentURL.startsWith('file:') &&
       (specifier.startsWith('./') || specifier.startsWith('../')))
      ? fileURLToPath(new URL(specifier, context.parentURL))
      : null;

  if (base && !/\\.[cm]?[jt]sx?$/.test(base)) {
    for (const ext of ['.ts', '.tsx', '/index.ts']) {
      if (existsSync(base + ext)) {
        return { url: pfu(base + ext).href, shortCircuit: true };
      }
    }
  }
  if (base && existsSync(base)) {
    return { url: pfu(base).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

// Next ships server.js as CommonJS. Resolving straight to the file discards CJS
// named-export detection, so NextResponse would be undefined in the routes.
export async function load(url, context, nextLoad) {
  // Compare on the resolved tail, not the literal URL: Node canonicalises
  // symlinks, so with a linked node_modules the loaded URL is the real path and
  // a strict equality test silently never fires.
  if (url.endsWith('/node_modules/next/server.js')) {
    const r = await nextLoad(url, context);
    return { ...r, format: 'commonjs' };
  }
  return nextLoad(url, context);
}`),
  import.meta.url
);

const { GET, POST } = await import('../app/api/cron/tick/route.ts');

const req = (auth = `Bearer ${SECRET}`) => ({
  headers: {
    get: (k) => (k.toLowerCase() === 'authorization' ? auth : null),
  },
  nextUrl: { pathname: '/api/cron/tick', searchParams: new URLSearchParams() },
  // QStash verification hashes the raw body, so the route reads it first.
  text: async () => '',
});

const reset = () => {
  state.rpcCalls = [];
  state.rpcHandlers = {};
  state.payoutsQueue = [];
  state.pendingDeposits = [];
  state.updates = [];
};

const silence = () => {
  const o = { e: console.error, w: console.warn };
  console.error = () => {};
  console.warn = () => {};
  return () => {
    console.error = o.e;
    console.warn = o.w;
  };
};

console.log('cron tick');

// --------------------------------------------------------------------- auth --
await check('no Authorization header is rejected with 401', async () => {
  reset();
  const res = await GET(req(null));
  assert.equal(res.status, 401);
  assert.equal(state.rpcCalls.length, 0, 'nothing may run unauthenticated');
});

await check('a wrong secret is rejected with 401 and runs nothing', async () => {
  reset();
  const res = await GET(req('Bearer wrong-secret-value'));
  assert.equal(res.status, 401);
  assert.equal(state.rpcCalls.length, 0);
});

await check('POST is accepted with the same secret as GET', async () => {
  reset();
  state.rpcHandlers.run_loan_overdue_sweep = () => ({ data: null, error: null });
  const res = await POST(req());
  assert.ok([200, 207].includes(res.status), `got ${res.status}`);
});

// ------------------------------------------------------------------- stages --
await check('the tick reports skipped deposits instead of looking healthy', async () => {
  reset();
  // A pending deposit with no resolvable tenant code: the reconciler must report
  // it, and the tick must surface the count. Before this, 19 unchecked deposits
  // produced a response identical to a quiet run.
  state.payoutsQueue = [];
  state.rpcHandlers.payout_queue_health = () => ({ data: { needs_review: 0 }, error: null });
  state.rpcHandlers.run_loan_overdue_sweep = () => ({ data: null, error: null });
  state.pendingDeposits = [
    {
      id: 'dep-1',
      organization_id: 'org-1',
      amount: '5000',
      currency: 'UGX',
      fee: '0',
      internal_reference: 'SACCO-DEP-1',
      payment_type: 'deposit',
      loan_id: null,
      status: 'pending',
      direction: 'inbound',
      created_at: '2026-07-03T13:25:02Z',
      updated_at: '2026-07-03T13:25:02Z',
    },
  ];
  const res = await GET(req());
  const body = await res.json();
  const deposits = body.stages.deposits;
  assert.ok(deposits, 'the deposits stage must be in the response');
  assert.ok(
    deposits.skipped + deposits.stale > 0 || deposits.stale > 0,
    `an unreconcilable deposit must be visible in the stage counts: ${JSON.stringify(deposits)}`
  );
});

await check('the response says where the time went', async () => {
  // The endpoint was seen at 21s and reporting NOTHING about which stage was
  // slow. Every stage must now carry a number, and the four must not exceed the
  // total, so "it is slow" is no longer an unfalsifiable statement.
  reset();
  const res = await GET(req());
  const body = await res.json();

  for (const stage of ['payouts', 'deposits', 'health', 'loan_reminders']) {
    assert.equal(typeof body.timings_ms?.[stage], 'number', `${stage} must be timed`);
    assert.ok(body.timings_ms[stage] >= 0);
  }
  assert.equal(typeof body.duration_ms, 'number');
  const sum = Object.values(body.timings_ms).reduce((a, b) => a + b, 0);
  assert.ok(
    sum <= body.duration_ms,
    `stage timings (${sum}ms) must not exceed the total (${body.duration_ms}ms)`
  );
});

await check('a stage that THROWS still reports its stage as failed', async () => {
  // NOTE ON WHAT THIS PROVES: timing survives an ordinary stage throw even
  // without `finally`, because the assignment sits after the catch. Two sabotage
  // attempts confirmed that, so this test is NOT evidence for `finally`.
  //
  // `finally` earns its place for a narrower case: an exception raised INSIDE
  // the catch block. Asserting that here would mean making the catch block itself
  // throw, which is not a reachable production state. So the guard is `finally`
  // in the route plus this honest note — not a test claiming coverage it lacks.
  reset();
  state.rpcHandlers.run_loan_overdue_sweep = new Error('boom');
  const res = await GET(req());
  const body = await res.json();
  assert.equal(body.stages.loan_reminders.ok, false, 'the failing stage must be reported as failed');
  assert.equal(typeof body.timings_ms.loan_reminders, 'number');
});

await check('an empty queue is a clean 200 and does no work', async () => {
  reset();
  state.rpcHandlers.payout_queue_health = () => ({
    data: { needs_review: 0, oldest_pending_age_seconds: null, pending: 0 },
    error: null,
  });
  state.rpcHandlers.run_loan_overdue_sweep = () => ({ data: null, error: null });
  const res = await GET(req());
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.success, true);
  assert.equal(body.stages.payouts.processed, 0);
  assert.equal(body.stages.health.ok, true);
  // The deposit stage must be present and healthy even with nothing to do.
  assert.equal(body.stages.deposits.ok, true, 'a quiet deposit sweep must not fail the tick');
  assert.equal(body.stages.deposits.organizations, 0);
});

await check('all three stages run, in order payouts -> health -> reminders', async () => {
  reset();
  state.rpcHandlers.payout_queue_health = () => ({
    data: { needs_review: 0, oldest_pending_age_seconds: null },
    error: null,
  });
  state.rpcHandlers.run_loan_overdue_sweep = () => ({ data: { swept: 1 }, error: null });
  const res = await GET(req());
  const body = await res.json();
  assert.ok('payouts' in body.stages && 'health' in body.stages && 'loan_reminders' in body.stages);
  // Deposits were added as their own stage between payouts and health. A lost
  // reconciliation stage is money that silently stays invisible.
  assert.ok('deposits' in body.stages, 'the deposit reconciler must run on every tick');
  assert.equal(body.stages.loan_reminders.ok, true);
});

await check('the tick consumes the installments claimed by the loan sweep', async () => {
  reset();
  state.rpcHandlers.payout_queue_health = () => ({
    data: { needs_review: 0, oldest_pending_age_seconds: null },
    error: null,
  });
  state.rpcHandlers.run_loan_overdue_sweep = () => ({
    data: [{
      installment_id: 'inst-1',
      loan_id: 'loan-1',
      organization_id: 'org-1',
      member_id: 'member-1',
      due_date: '2026-12-01',
      total_due: 5000,
      paid_total: 0,
      days_overdue: 4,
      this_status: 'overdue',
      reminder_kind: 'overdue',
    }],
    error: null,
  });
  const res = await GET(req());
  const body = await res.json();
  // The test Supabase has no tenant/member rows, so processing the claimed row
  // ends as a visible skip rather than a send. What matters is that the tick
  // did not discard the row after claiming it.
  assert.equal(body.stages.loan_reminders.swept, 1);
  assert.equal(body.stages.loan_reminders.skipped, 1);
  assert.deepEqual(state.rpcCalls.find((c) => c.name === 'run_loan_overdue_sweep').args, {
    p_organization_id: null,
    p_reminder_cutoff: null,
    p_default_grace_days: 30,
    p_limit: 25,
  });
});

await check('a failing reminder stage does NOT stop payouts (stage isolation)', async () => {
  reset();
  state.rpcHandlers.payout_queue_health = () => ({
    data: { needs_review: 0, oldest_pending_age_seconds: null },
    error: null,
  });
  state.rpcHandlers.run_loan_overdue_sweep = () => ({ data: null, error: { message: 'sweep exploded' } });
  const res = await GET(req());
  const body = await res.json();
  assert.equal(res.status, 207, 'partial failure must be visible as 207');
  assert.equal(body.success, false);
  assert.equal(body.stages.payouts.ok, true, 'payouts still ran');
  assert.equal(body.stages.health.ok, true, 'health still ran');
  assert.equal(body.stages.loan_reminders.ok, false);
  assert.match(body.stages.loan_reminders.error, /sweep exploded/);
});

await check('a failing health stage does NOT stop reminders', async () => {
  reset();
  state.rpcHandlers.payout_queue_health = () => ({ data: null, error: { message: 'health down' } });
  state.rpcHandlers.run_loan_overdue_sweep = () => ({ data: { swept: 1 }, error: null });
  const res = await GET(req());
  const body = await res.json();
  assert.equal(body.stages.loan_reminders.ok, true, 'reminders still ran');
});

await check('an RPC that THROWS is caught, not propagated as a 500', async () => {
  reset();
  state.rpcHandlers.run_loan_overdue_sweep = new Error('kaboom');
  state.rpcHandlers.payout_queue_health = () => ({ data: { needs_review: 0, oldest_pending_age_seconds: null }, error: null });
  const res = await GET(req());
  assert.equal(res.status, 207);
  const body = await res.json();
  assert.equal(body.stages.loan_reminders.ok, false);
  assert.match(body.stages.loan_reminders.error, /kaboom/);
});

await check('a needs_review payout is surfaced, not swallowed', async () => {
  reset();
  const restore = silence();
  try {
    state.rpcHandlers.payout_queue_health = () => ({
      data: { needs_review: 2, oldest_pending_age_seconds: 5 },
      error: null,
    });
    state.rpcHandlers.run_loan_overdue_sweep = () => ({ data: null, error: null });
    const res = await GET(req());
    const body = await res.json();
    assert.equal(body.stages.health.needs_review, 2);
    assert.ok(body.stages.health.alerts.includes('payouts_need_review'));
  } finally {
    restore();
  }
});

await check('an old pending payout is reported', async () => {
  reset();
  const restore = silence();
  try {
    state.rpcHandlers.payout_queue_health = () => ({
      data: { needs_review: 0, oldest_pending_age_seconds: 3600 },
      error: null,
    });
    state.rpcHandlers.run_loan_overdue_sweep = () => ({ data: null, error: null });
    const res = await GET(req());
    const body = await res.json();
    assert.equal(body.stages.health.oldest_pending_age_seconds, 3600);
    assert.ok(body.stages.health.alerts.includes('payouts_pending_too_long'));
  } finally {
    restore();
  }
});

console.log(`\n${passed} checks passed`);
