/**
 * END-TO-END verification of the NaJiki -> Kunity webhook boundary.
 *
 * This is the layer the other suites do not cover. `live-pack-verify.mjs`
 * proves the SQL is correct, and `najiki-payload-contract-tests.mjs` proves the
 * bodies we *send* match NaJiki's schemas. Neither exercises the actual HTTP
 * route with the actual signature NaJiki produces — so an integration mistake
 * there (wrong header name, wrong signed string, wrong field name picked off
 * the payload) would pass every existing test and still drop real money.
 *
 * What this test does:
 *   1. Imports the REAL route handler (app/api/webhooks/najiki/route.ts).
 *   2. Builds the request with NaJiki's REAL signer
 *      (/tmp/najiki/src/lib/notification-signature.ts) -- not a
 *      re-implementation, because a verifier cross-checked against its own
 *      authors tests nothing.
 *   3. Stubs the database boundary and asserts on what the route asks it to do.
 *
 * The database boundary is stubbed because the route talks to Supabase over
 * HTTP. The SQL it calls is verified separately against a real Postgres by
 * live-pack-verify.mjs; what is under test here is the route's decision-making
 * and the exact arguments it passes down.
 *
 * Run: node --import ./test/lib/ts-resolve.mjs test/najiki-webhook-e2e-tests.mjs
 */
import { createHmac, randomBytes } from 'crypto';
import { pathToFileURL } from 'url';
import { existsSync } from 'fs';

const NAJIKI_SRC = process.env.NAJIKI_SRC || '/tmp/najiki/src/lib';
const SECRET = 'whsec_e2e_test_secret_value';
process.env.NAJIKI_WEBHOOK_SECRET = SECRET;

const results = [];
const record = (name, pass, detail = '') => {
  results.push({ name, pass });
  console.log(`  ${pass ? '✅ PASS' : '❌ FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

// ---------------------------------------------------------------------------
// NaJiki's own signer, if the source tree is available. Falling back to a local
// implementation is honest but weaker, so it is reported loudly.
// ---------------------------------------------------------------------------
let buildNotificationHeaders = null;
let signerSource = 'unavailable';
if (existsSync(`${NAJIKI_SRC}/notification-signature.ts`)) {
  const mod = await import(pathToFileURL(`${NAJIKI_SRC}/notification-signature.ts`).href);
  buildNotificationHeaders = mod.buildNotificationHeaders;
  signerSource = 'najiki source';
} else {
  const ts = String(Date.now());
  buildNotificationHeaders = (secret, payloadString, now = Date.now()) => ({
    'Content-Type': 'application/json',
    'X-Najiki-Notification': 'true',
    'X-Najiki-Timestamp': String(now),
    'X-Najiki-Signature': `t=${now},v=${createHmac('sha256', secret).update(`${now}.${payloadString}`).digest('hex')}`,
  });
}
console.log(`\nSigner: ${signerSource}\n`);

// ---------------------------------------------------------------------------
// Database boundary stub
// ---------------------------------------------------------------------------
const db = { rpcCalls: [], selects: [], rpcHandlers: {} };

function makeQuery(table) {
  const q = {
    table,
    filters: {},
    select(cols) { q._select = cols; return q; },
    eq(k, v) { q.filters[k] = v; return q; },
    maybeSingle() {
      db.selects.push({ table, filters: { ...q.filters }, cols: q._select });
      const h = db.rpcHandlers[`select:${table}`];
      return Promise.resolve(h ? h(q.filters) : { data: null, error: null });
    },
  };
  return q;
}

const fakeClient = {
  schema() { return fakeClient; },
  from(table) { return makeQuery(table); },
  rpc(name, args) {
    db.rpcCalls.push({ name, args });
    const h = db.rpcHandlers[name];
    if (!h) return Promise.resolve({ data: null, error: null });
    return Promise.resolve(h(args));
  },
};

// ---------------------------------------------------------------------------
// Module loading. @supabase/supabase-js is replaced so the route uses the fake
// client; everything else is the real application source.
// ---------------------------------------------------------------------------
// Everything below resolves from THIS file, never from a hardcoded checkout
// path: an absolute path passes on one machine and fails on CI with
// ENOENT .../node_modules/next/server.js.
const ROOT = new URL('../', import.meta.url); // repository root
const stubUrl = new URL('test/lib/__stub-supabase.mjs', ROOT).href;
const nextServerUrl = new URL('node_modules/next/server.js', ROOT).href;
const { register } = await import('node:module');
register(
  'data:text/javascript,' +
    encodeURIComponent(`
import { existsSync as fileExists } from 'node:fs';
import { fileURLToPath } from 'node:url';

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@supabase/supabase-js') {
    return { url: ${JSON.stringify(stubUrl)}, shortCircuit: true };
  }
  // The route imports the tenant-aware verifier through the tsconfig alias
  // '@/lib/...', which is how every other app route imports lib code. Node has
  // no idea what '@/' means, so map it to the repository root and resolve the
  // extensionless .ts file the way TypeScript would.
  if (specifier.startsWith('@/')) {
    const base = new URL(specifier.slice(2), ${JSON.stringify(ROOT)}).href;
    for (const candidate of [base, base + '.ts', base + '.tsx', base + '/index.ts']) {
      try {
        if (fileExists(fileURLToPath(candidate))) {
          return { url: candidate, shortCircuit: true };
        }
      } catch {
        // fall through to the next candidate
      }
    }
  }
  // Next's package has no "exports" map that Node's ESM resolver accepts for
  // the extensionless specifier used in app source; point at the real file.
  // The load hook below restores the CommonJS format: resolving straight to a
  // .js file otherwise discards named-export detection, so importing
  // NextResponse by name silently yields undefined.
  if (specifier === 'next/server') {
    return { url: ${JSON.stringify(nextServerUrl)}, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

// See the note in resolve(): without this the routes' named imports are undefined.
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

globalThis.__FAKE_SUPABASE_CLIENT__ = fakeClient;

const { POST } = await import('../app/api/webhooks/najiki/route.ts');
const { encryptSecret } = await import('../lib/payments/tenant-credentials.ts');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function signedRequest(payload, opts = {}) {
  const payloadString = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const headers = buildNotificationHeaders(opts.secret ?? SECRET, payloadString, opts.now);
  const res = new Request('https://kunity.test/api/webhooks/najiki', {
    method: 'POST',
    headers,
    body: payloadString,
  });
  return { req: res, payloadString };
}

/** A notification exactly as NaJiki's deliverPartnerWebhook builds it. */
function najikiNotification(over = {}) {
  return {
    paymentIntentId: '11111111-1111-1111-1111-111111111111',
    reference: 'SACCO-DEP-AB12CD34-0011223344',
    status: 'success',
    amount: 5000,
    currency: 'UGX',
    providerPaymentId: 'MM1234567890',
    failureReason: null,
    externalEntityId: 'member-1',
    tenantId: 'tenant-uuid',
    tenantCode: 'kun-sac',
    paymentType: 'deposit',
    paymentTypeCode: 'deposit',
    metadata: {},
    ...over,
  };
}

function reset() {
  db.rpcCalls = [];
  db.selects = [];
  db.rpcHandlers = {
    // Ordinary collection callbacks must be checked against the same owner
    // identities used by najikiNotification below. Keeping these defaults in
    // the fixture makes the new ownership guard exercise its happy path too.
    'select:payment_requests': () => ({
      data: {
        amount: '5000.00',
        payment_type: 'deposit',
        internal_reference: 'PAY-DEP-1',
        organization_id: 'tenant-uuid',
        member_id: 'member-1',
        members: { first_name: 'Aminah', phone: '256772000111' },
      },
      error: null,
    }),
    'select:tenants': () => ({
      data: { id: 'tenant-uuid', code: 'kun-sac', is_active: true, webhook_secret_encrypted: null },
      error: null,
    }),
  };
}

// ===========================================================================
// 1. Signature verification (the gate on every path)
// ===========================================================================
console.log('--- 1. Signature verification ---');
{
  reset();
  db.rpcHandlers['process_najiki_webhook'] = () => ({
    data: { success: true, message: 'Success recorded. Journal entries created.', payment_request_id: 'pr-1' },
    error: null,
  });
  db.rpcHandlers['select:payment_requests'] = () => ({
    data: { amount: '5000.00', payment_type: 'deposit', internal_reference: 'PAY-DEP-1', organization_id: 'tenant-uuid', member_id: 'member-1', members: { first_name: 'Aminah', phone: '256772000111' } },
    error: null,
  });
  const { req } = signedRequest(najikiNotification());
  const res = await POST(req);
  record('a correctly signed notification is accepted', res.status === 200, `status ${res.status}`);
}

{
  reset();
  const { req } = signedRequest(najikiNotification(), { secret: 'the_wrong_secret' });
  const res = await POST(req);
  record('a signature made with the wrong secret is rejected with 401', res.status === 401, `status ${res.status}`);
}

{
  reset();
  const { req } = signedRequest(najikiNotification());
  const tampered = new Request(req.url, {
    method: 'POST',
    headers: req.headers,
    body: req.headers.get('x-najiki-signature') ? JSON.stringify(najikiNotification({ amount: 999999 })) : '{}',
  });
  const res = await POST(tampered);
  record('a body altered after signing is rejected with 401', res.status === 401, `status ${res.status}`);
}

{
  reset();
  const { req } = signedRequest(najikiNotification(), { now: Date.now() - 6 * 60 * 1000 });
  const res = await POST(req);
  record('a signature older than 5 minutes is rejected with 401 (replay)', res.status === 401, `status ${res.status}`);
}

{
  reset();
  const body = JSON.stringify(najikiNotification());
  const headers = buildNotificationHeaders(SECRET, body, Date.now());
  delete headers['X-Najiki-Signature'];
  const res = await POST(new Request('https://kunity.test/api/webhooks/najiki', { method: 'POST', headers, body }));
  record('a request with no signature header is rejected with 401', res.status === 401, `status ${res.status}`);
}

// ===========================================================================
// 2. Field pickup: what the route reads off NaJiki's payload
// ===========================================================================
console.log('\n--- 2. Payload field pickup ---');
{
  reset();
  let seen = null;
  db.rpcHandlers['process_najiki_webhook'] = (args) => {
    seen = args;
    return { data: { success: true, message: 'Already processed' }, error: null };
  };
  const { req } = signedRequest(najikiNotification());
  await POST(req);
  record('`reference` reaches process_najiki_webhook', seen?.p_reference === 'SACCO-DEP-AB12CD34-0011223344', `got ${seen?.p_reference}`);
  record('`amount` reaches process_najiki_webhook', seen?.p_amount === 5000, `got ${seen?.p_amount}`);
  record('`paymentType` is picked up (not undefined)', seen?.p_payment_type === 'deposit', `got ${seen?.p_payment_type}`);
  record('status is lower-cased before the RPC', seen?.p_status === 'success', `got ${seen?.p_status}`);
}

{
  // NaJiki sends BOTH paymentType and paymentTypeCode. A payload carrying only
  // paymentTypeCode must still resolve, because the legacy type omits paymentType.
  reset();
  let seen = null;
  db.rpcHandlers['process_najiki_webhook'] = (args) => {
    seen = args;
    return { data: { success: true, message: 'Already processed' }, error: null };
  };
  const n = najikiNotification({ paymentType: undefined, paymentTypeCode: 'loan_repayment' });
  const { req } = signedRequest(n);
  await POST(req);
  record('paymentTypeCode is used when paymentType is absent', seen?.p_payment_type === 'loan_repayment', `got ${seen?.p_payment_type}`);
}

{
  // metadata.paymentTypeCode is the third fallback.
  reset();
  let seen = null;
  db.rpcHandlers['process_najiki_webhook'] = (args) => {
    seen = args;
    return { data: { success: true, message: 'Already processed' }, error: null };
  };
  const n = najikiNotification({ paymentType: undefined, paymentTypeCode: undefined, metadata: { paymentTypeCode: 'loan_repayment' } });
  const { req } = signedRequest(n);
  await POST(req);
  record('metadata.paymentTypeCode is used as the last fallback', seen?.p_payment_type === 'loan_repayment', `got ${seen?.p_payment_type}`);
}

// ===========================================================================
// 3. Status handling
// ===========================================================================
console.log('\n--- 3. Status handling ---');
{
  reset();
  let seen = null;
  db.rpcHandlers['process_najiki_webhook'] = (args) => {
    seen = args;
    return { data: { success: true, message: 'Already processed' }, error: null };
  };
  const { req } = signedRequest(najikiNotification({ status: 'SUCCESS' }));
  await POST(req);
  record('an upper-cased status is normalised', seen?.p_status === 'success', `got ${seen?.p_status}`);
}

// ===========================================================================
// 4. Error mapping — the retry contract with NaJiki
// ===========================================================================
console.log('\n--- 4. Error mapping (retry contract) ---');
{
  reset();
  db.rpcHandlers['process_najiki_webhook'] = () => ({
    data: { success: false, error: 'Unknown payment reference' },
    error: null,
  });
  const { req } = signedRequest(najikiNotification());
  const res = await POST(req);
  // NaJiki treats 4xx as permanent. A create-response race must be retryable.
  record('"Unknown payment reference" returns 503 so NaJiki retries', res.status === 503, `status ${res.status}`);
}
{
  reset();
  db.rpcHandlers['process_najiki_webhook'] = () => ({
    data: { success: false, error: 'Amount mismatch: expected 100, got 999' },
    error: null,
  });
  const { req } = signedRequest(najikiNotification());
  const res = await POST(req);
  record('a business rejection returns 409 (permanent, not retried)', res.status === 409, `status ${res.status}`);
}

// ===========================================================================
// 5. SMS delivery updates share the endpoint
// ===========================================================================
console.log('\n--- 5. SMS delivery updates ---');
{
  reset();
  db.rpcHandlers['select:wallet_transactions'] = () => ({ data: null, error: null });
  const { req } = signedRequest({ eventType: 'SMS_DELIVERY_UPDATE', reference: 'SMS-1', smsId: 'sms-1', status: 'delivered' });
  const res = await POST(req);
  const body = await res.json();
  record('an SMS delivery update is acknowledged, not treated as a payment', res.status === 200 && body.eventType === 'SMS_DELIVERY_UPDATE', `status ${res.status}`);
  record('an SMS delivery update does not reach the payment RPC', db.rpcCalls.length === 0, `${db.rpcCalls.length} rpc calls`);
}

// ===========================================================================
// 6. LOAN REPAYMENT — the path that used to drop money
// ===========================================================================
console.log('\n--- 6. Loan repayment end to end ---');
{
  reset();
  let seen = null;
  db.rpcHandlers['process_najiki_webhook'] = (args) => {
    seen = args;
    return {
      data: { success: true, message: 'Success recorded. Journal entries created.', payment_request_id: 'pr-loan-1' },
      error: null,
    };
  };
  db.rpcHandlers['select:payment_requests'] = () => ({
    data: { amount: '400.00', payment_type: 'loan_repayment', internal_reference: 'PAY-LR-1', organization_id: 'tenant-uuid', member_id: 'member-1', members: { first_name: 'Aminah', phone: '256772000111' } },
    error: null,
  });
  const { req } = signedRequest(najikiNotification({ paymentType: 'loan_repayment', paymentTypeCode: 'loan_repayment', amount: 400 }));
  const res = await POST(req);
  record('a loan repayment is accepted (200), not held for review', res.status === 200, `status ${res.status}`);
  record('it reaches the ledger RPC with type loan_repayment', seen?.p_payment_type === 'loan_repayment', `got ${seen?.p_payment_type}`);
}

// ===========================================================================
// 7. No reference and no entity id
// ===========================================================================
console.log('\n--- 7. Unaddressable notification ---');
{
  reset();
  const { req } = signedRequest(najikiNotification({ reference: undefined, externalEntityId: undefined }));
  const res = await POST(req);
  record('a notification with neither reference nor externalEntityId is 400', res.status === 400, `status ${res.status}`);
}

// ===========================================================================
// 7b. COLLECTION OWNERSHIP — a valid signature is not a settlement grant
// ===========================================================================
console.log('\n--- 7b. Collection ownership ---');
{
  reset();
  let rpcCalled = false;
  db.rpcHandlers['process_najiki_webhook'] = () => {
    rpcCalled = true;
    return { data: { success: true }, error: null };
  };
  const { req } = signedRequest(najikiNotification({
    tenantId: 'another-tenant',
    tenantCode: 'another-tenant',
    metadata: { organizationId: 'another-tenant', memberId: 'member-1' },
  }));
  const res = await POST(req);
  record('a callback naming another tenant is refused with 403', res.status === 403, `status ${res.status}`);
  record('a cross-tenant collection never reaches the settlement RPC', !rpcCalled);
}
{
  // Stronger than a shared-secret test: the other SACCO's own tenant secret
  // verifies successfully, but the referenced payment belongs to kun-sac.
  reset();
  const otherSecret = 'another-sacco-webhook-secret';
  const secretsKey = randomBytes(32).toString('base64url');
  const previousSecretsKey = process.env.KUNITY_SECRETS_KEY;
  process.env.KUNITY_SECRETS_KEY = secretsKey;
  const otherSecretEncrypted = encryptSecret(otherSecret, secretsKey);
  db.rpcHandlers['select:tenants'] = (filters) => {
    if (filters.code === 'other-sac' || filters.id === 'other-org') {
      return {
        data: { id: 'other-org', code: 'other-sac', is_active: true, webhook_secret_encrypted: otherSecretEncrypted },
        error: null,
      };
    }
    return {
      data: { id: 'tenant-uuid', code: 'kun-sac', is_active: true, webhook_secret_encrypted: null },
      error: null,
    };
  };
  let rpcCalled = false;
  db.rpcHandlers['process_najiki_webhook'] = () => {
    rpcCalled = true;
    return { data: { success: true }, error: null };
  };
  try {
    const { req } = signedRequest(najikiNotification({
      tenantId: 'other-org',
      tenantCode: 'other-sac',
      metadata: { organizationId: 'tenant-uuid', memberId: 'member-1' },
    }), { secret: otherSecret });
    const res = await POST(req);
    record('another SACCO\'s own tenant secret cannot settle this payment', res.status === 403, `status ${res.status}`);
    record('a tenant-signed cross-tenant collection never reaches the RPC', !rpcCalled);
  } finally {
    if (previousSecretsKey === undefined) delete process.env.KUNITY_SECRETS_KEY;
    else process.env.KUNITY_SECRETS_KEY = previousSecretsKey;
  }
}
{
  reset();
  let rpcCalled = false;
  db.rpcHandlers['process_najiki_webhook'] = () => {
    rpcCalled = true;
    return { data: { success: true }, error: null };
  };
  const { req } = signedRequest(najikiNotification({
    externalEntityId: 'another-member',
    metadata: { organizationId: 'tenant-uuid', memberId: 'another-member' },
  }));
  const res = await POST(req);
  record('a callback naming another member is refused with 403', res.status === 403, `status ${res.status}`);
  record('a cross-member collection never reaches the settlement RPC', !rpcCalled);
}
{
  reset();
  let rpcCalled = false;
  db.rpcHandlers['process_najiki_webhook'] = () => {
    rpcCalled = true;
    return { data: { success: true }, error: null };
  };
  const { req } = signedRequest(najikiNotification({
    externalEntityId: 'member-1',
    metadata: { organizationId: 'tenant-uuid', memberId: 'another-member' },
  }));
  const res = await POST(req);
  record('conflicting member metadata is not ignored', res.status === 403, `status ${res.status}`);
  record('conflicting metadata never reaches the settlement RPC', !rpcCalled);
}
{
  reset();
  const { req } = signedRequest(najikiNotification({
    tenantId: null,
    tenantCode: null,
    metadata: { organizationId: 'tenant-uuid', memberId: 'member-1' },
  }));
  const res = await POST(req);
  record('a collection without a tenant identity fails closed', res.status === 403, `status ${res.status}`);
}

// ===========================================================================
// 8. PAYOUT NOTIFICATIONS (direction: 'payout')
//
// NaJiki sends these from enqueuePayoutNotificationUnsafe for withdrawals, to
// the same URL as collections. This is the exact shape it builds:
//   { direction:'payout', payoutIntentId, reference, status, amount, currency,
//     providerPayoutId, failureReason, externalEntityId, tenantId, tenantCode,
//     fundingStatus, metadata }
// ===========================================================================
console.log("\n--- 8. Payout notifications ---");
function payoutNotification(over = {}) {
  return {
    direction: 'payout',
    payoutIntentId: 'pi-1',
    reference: 'NJK-PAYOUT-1',
    status: 'success',
    amount: 900,
    currency: 'UGX',
    providerPayoutId: 'MM-1',
    failureReason: null,
    externalEntityId: 'member-1',
    tenantId: 'tenant-1',
    tenantCode: 'kun-sac',
    fundingStatus: 'backed',
    metadata: { kunityPayoutId: 'payout-uuid-1' },
    ...over,
  };
}

{
  reset();
  let seen = null;
  db.rpcHandlers['settle_payout_from_notification'] = (args) => {
    seen = args;
    return { data: { success: true, status: 'sent' }, error: null };
  };
  const { req } = signedRequest(payoutNotification());
  const res = await POST(req);
  record('a payout notification is accepted', res.status === 200, `status ${res.status}`);
  record('it settles through settle_payout_from_notification, not the collections RPC',
    seen !== null && !db.rpcCalls.some((c) => c.name === 'process_najiki_webhook'),
    db.rpcCalls.map((c) => c.name).join(',') || 'none');
  record('it resolves the payout by the Kunity id NaJiki echoes back',
    seen?.p_kunity_payout_id === 'payout-uuid-1', String(seen?.p_kunity_payout_id));
  record('success is passed as p_succeeded = true', seen?.p_succeeded === true);
  record('the provider reference is passed through',
    seen?.p_provider_ref === 'MM-1', String(seen?.p_provider_ref));
}

{
  reset();
  let seen = null;
  db.rpcHandlers['settle_payout_from_notification'] = (args) => {
    seen = args;
    return { data: { success: true, status: 'failed' }, error: null };
  };
  const { req } = signedRequest(payoutNotification({
    status: 'failed', failureReason: 'insufficient funds', providerPayoutId: null,
  }));
  await POST(req);
  record('a failed payout notification passes p_succeeded = false', seen?.p_succeeded === false);
  record('the failure reason is passed through, not swallowed',
    seen?.p_failure_reason === 'insufficient funds', String(seen?.p_failure_reason));
}

{
  // A payout with no Kunity id must still be resolvable by NaJiki's reference.
  reset();
  let seen = null;
  db.rpcHandlers['settle_payout_from_notification'] = (args) => {
    seen = args;
    return { data: { success: true }, error: null };
  };
  const { req } = signedRequest(payoutNotification({ metadata: {} }));
  await POST(req);
  record('without a Kunity id it falls back to the NaJiki reference',
    seen?.p_najiki_reference === 'NJK-PAYOUT-1' && seen?.p_kunity_payout_id === null,
    `${seen?.p_kunity_payout_id} / ${seen?.p_najiki_reference}`);
}

{
  // Non-terminal payout states must not settle the queue.
  reset();
  const { req } = signedRequest(payoutNotification({ status: 'processing' }));
  const res = await POST(req);
  record('a processing payout notification is acknowledged without settling',
    res.status === 200 && db.rpcCalls.length === 0,
    `status ${res.status}, ${db.rpcCalls.length} rpc calls`);
}

{
  // The money HAS moved if a notification arrives, so a settle failure must be
  // retried by NaJiki rather than swallowed.
  reset();
  db.rpcHandlers['settle_payout_from_notification'] = () => ({
    data: null, error: { message: 'deadlock detected' },
  });
  const { req } = signedRequest(payoutNotification());
  const res = await POST(req);
  record('a settle failure returns 500 so NaJiki retries', res.status === 500, `status ${res.status}`);
}

{
  // A payout notification must never be treated as a collection deposit.
  reset();
  db.rpcHandlers['settle_payout_from_notification'] = () => ({ data: { success: true }, error: null });
  db.rpcHandlers['process_najiki_webhook'] = () => {
    throw new Error('payout notification must not reach the collections RPC');
  };
  const { req } = signedRequest(payoutNotification());
  const res = await POST(req);
  record('a payout notification cannot reach the collections RPC', res.status === 200, `status ${res.status}`);
}

// ---------------------------------------------------------------------------
const passed = results.filter((r) => r.pass).length;
const total = results.length;
console.log(`\n${passed}/${total} passed`);
if (signerSource !== 'najiki source') {
  console.log('⚠️  NaJiki source was unavailable; signature cases used a local signer.');
}
process.exit(passed === total ? 0 : 1);
