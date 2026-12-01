/**
 * HTTP-LEVEL connectivity test: does a REAL running Kunity server accept real
 * NaJiki traffic?
 *
 * WHY THIS EXISTS, AND WHY IT IS OPT-IN
 *
 *   Every other suite stubs the database in-process and imports the route as a
 *   module. That proves the handler's logic, but not that Next resolves the
 *   route, applies its bundling, or that the compiled server answers at all.
 *   Round 18 got this exactly wrong: a bug was "proven" by running a snippet in
 *   plain Node that was never how the app executes.
 *
 *   So this test starts the built production server (`next start`) and drives it
 *   over a real socket, with a mock Supabase behind it, signing requests with
 *   NaJiki's own signer.
 *
 *   It needs a production build, so it is opt-in:
 *
 *     NEXT_FONT_GOOGLE_MOCKED_RESPONSES=/tmp/font-mock.cjs \
 *       NODE_ENV=production npx next build --webpack
 *     node test/najiki-http-connectivity-test.mjs
 *
 *   It skips (exit 0) when .next/BUILD_ID is missing, so it never breaks CI that
 *   has not built.
 */
import { createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockSupabase } from './lib/mock-supabase-server.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'whsec_http_test';
const API_PORT = 3100;
const MOCK_PORT = 4599;

if (!existsSync(join(ROOT, '.next', 'BUILD_ID'))) {
  console.log('SKIP: no production build found (.next/BUILD_ID missing).');
  console.log('      Build first, then re-run. See the header of this file.');
  process.exit(0);
}

const results = [];
const record = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  console.log(`  ${pass ? '✅ PASS' : '❌ FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const { server: mock, requests } = await startMockSupabase(MOCK_PORT);

const app = spawn('npx', ['next', 'start', '-p', String(API_PORT), '-H', '0.0.0.0'], {
  cwd: ROOT,
  env: {
    ...process.env,
    NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-key',
    NAJIKI_WEBHOOK_SECRET: SECRET,
    NAJIKI_API_URL: 'https://najiki.test',
    NAJIKI_API_KEY: 'test-api-key',
    CRON_SECRET: 'cron-test-secret',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let appLog = '';
app.stdout.on('data', (d) => (appLog += d));
app.stderr.on('data', (d) => (appLog += d));

const shutdown = () => {
  try { app.kill('SIGTERM'); } catch {}
  try { mock.close(); } catch {}
};
process.on('exit', shutdown);

// Wait for the server to answer.
let up = false;
for (let i = 0; i < 60; i += 1) {
  try {
    const r = await fetch(`http://127.0.0.1:${API_PORT}/api/health`).catch(() => null);
    if (r) { up = true; break; }
  } catch {}
  await new Promise((r) => setTimeout(r, 500));
}
if (!up) {
  console.log('❌ the built server did not start. Log tail:\n' + appLog.slice(-1500));
  process.exit(1);
}
console.log('\nBuilt server is up on :' + API_PORT + '\n');

const WEBHOOK = `http://127.0.0.1:${API_PORT}/api/webhooks/najiki`;

function sign(body, { secret = SECRET, now = Date.now() } = {}) {
  return {
    'content-type': 'application/json',
    'x-najiki-timestamp': String(now),
    'x-najiki-signature': `t=${now},v=${createHmac('sha256', secret).update(`${now}.${body}`).digest('hex')}`,
    'x-najiki-notification': 'true',
  };
}

/** Exactly the payload NaJiki's deliverPartnerWebhook builds. */
const deposit = (o = {}) => ({
  paymentIntentId: '11111111-1111-1111-1111-111111111111',
  reference: 'SACCO-DEP-HTTP1',
  status: 'success',
  amount: 1500,
  currency: 'UGX',
  providerPaymentId: 'MM-9001',
  failureReason: null,
  externalEntityId: 'member-1',
  tenantId: 'tenant-1',
  tenantCode: 'kun-sac',
  paymentType: 'deposit',
  paymentTypeCode: 'deposit',
  metadata: {},
  ...o,
});

async function post(payload, opts) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const res = await fetch(WEBHOOK, { method: 'POST', headers: sign(body, opts), body });
  return { status: res.status, text: await res.text() };
}

// ---------------------------------------------------------------------------
console.log('== 1. The compiled route accepts real NaJiki traffic ==');
{
  requests.length = 0;
  const r = await post(deposit());
  record('a correctly signed deposit is accepted', r.status === 200, `HTTP ${r.status}`);

  const rpc = requests.find((q) => q.url.includes('/rpc/process_najiki_webhook'));
  record('the compiled route reaches the ledger RPC', !!rpc, rpc ? 'found' : 'no RPC call');
  const args = rpc ? JSON.parse(rpc.body) : {};
  record('reference survives bundling', args.p_reference === 'SACCO-DEP-HTTP1', String(args.p_reference));
  record('amount survives bundling', args.p_amount === 1500, String(args.p_amount));
  record('paymentType survives bundling', args.p_payment_type === 'deposit', String(args.p_payment_type));
}

console.log('\n== 2. Signatures are enforced by the running server ==');
{
  const wrong = await post(deposit(), { secret: 'not-the-secret' });
  record('wrong secret -> 401', wrong.status === 401, `HTTP ${wrong.status}`);

  const stale = await post(deposit(), { now: Date.now() - 6 * 60 * 1000 });
  record('replayed (6 min old) -> 401', stale.status === 401, `HTTP ${stale.status}`);

  const b1 = JSON.stringify(deposit());
  const b2 = JSON.stringify(deposit({ amount: 999999 }));
  const res = await fetch(WEBHOOK, { method: 'POST', headers: sign(b1), body: b2 });
  record('body altered after signing -> 401', res.status === 401, `HTTP ${res.status}`);
}

console.log('\n== 3. Payout notifications are routed away from collections ==');
{
  requests.length = 0;
  const r = await post({
    direction: 'payout',
    payoutIntentId: 'pi-1',
    reference: 'NJK-PAY-HTTP1',
    status: 'success',
    amount: 900,
    currency: 'UGX',
    providerPayoutId: 'MM-1',
    failureReason: null,
    externalEntityId: 'member-1',
    tenantId: 'tenant-1',
    tenantCode: 'kun-sac',
    fundingStatus: 'backed',
    metadata: { kunityPayoutId: 'c72aa4a9-5dfc-4407-90f9-d54969582a79' },
  });
  record('a payout notification is accepted', r.status === 200, `HTTP ${r.status}`);

  const settle = requests.find((q) => q.url.includes('/rpc/settle_payout_from_notification'));
  const collections = requests.find((q) => q.url.includes('/rpc/process_najiki_webhook'));
  record('it settles through settle_payout_from_notification', !!settle);
  record('it does NOT reach the collections RPC', !collections);
  const args = settle ? JSON.parse(settle.body) : {};
  record('the Kunity payout id is passed through',
    args.p_kunity_payout_id === 'c72aa4a9-5dfc-4407-90f9-d54969582a79',
    String(args.p_kunity_payout_id));
}

console.log('\n== 4. SMS delivery updates are acknowledged, not settled ==');
{
  requests.length = 0;
  const r = await post({ eventType: 'SMS_DELIVERY_UPDATE', reference: 'S1', smsId: 's1', status: 'delivered' });
  record('an SMS delivery update is 200', r.status === 200, `HTTP ${r.status}`);
  record('no ledger RPC is called for it',
    !requests.some((q) => q.url.includes('/rpc/process_najiki_webhook')));
}

console.log('\n== 5. Cron authorization works in the compiled server ==');
{
  const noAuth = await fetch(`http://127.0.0.1:${API_PORT}/api/cron/payouts`);
  record('no Authorization -> 401', noAuth.status === 401, `HTTP ${noAuth.status}`);

  const wrong = await fetch(`http://127.0.0.1:${API_PORT}/api/cron/payouts`, {
    headers: { authorization: 'Bearer wrong' },
  });
  record('wrong secret -> 401', wrong.status === 401, `HTTP ${wrong.status}`);

  // REGRESSION GUARD for the round-18 false positive: the correct secret MUST
  // authenticate. If this ever returns 401 the withdrawal queue is unreachable.
  const ok = await fetch(`http://127.0.0.1:${API_PORT}/api/cron/payouts`, {
    headers: { authorization: 'Bearer cron-test-secret' },
  });
  record('correct secret -> 200 (round-18 claimed this was broken; it is not)',
    ok.status === 200, `HTTP ${ok.status}`);
}

// ---------------------------------------------------------------------------
const passed = results.filter((r) => r.pass).length;
console.log(`\n${passed}/${results.length} passed`);
shutdown();
process.exit(passed === results.length ? 0 : 1);
