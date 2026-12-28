/**
 * A 4xx FROM THE PROVIDER IS A REFUSAL, NOT AN UNKNOWN.
 *
 * WHY THIS FILE EXISTS
 *
 *   Three withdrawals to 0744827730 (2,500 + 2,000 + 1,000 UGX) were debited from
 *   the member and then parked as `unreconcilable:no_provider_reference`. In every
 *   case the send had returned in well under a second — far too fast for the 35s
 *   timeout — meaning NaJiki answered immediately and refused.
 *
 *   That answer was discarded. A JSON error body has no `status` field, so
 *   `status` parsed to 'unknown', and mapPayoutStatus ended with:
 *
 *       // No usable status at all: assume the money may have moved.
 *       return { status: 'pending', needsReconciliation: true };
 *
 *   So 401/400/403/404 — all of which mean "no wallet was touched" — were
 *   recorded as "maybe the money moved". The reconciler then sought a reference
 *   that had never been issued and escalated, while the member stayed debited.
 *
 * THE DISTINCTIONS THAT MUST SURVIVE
 *
 *   401/403/400/422/404/405  definite refusal -> failed -> reversible
 *   408/429                  "try again", may still land -> ambiguous
 *   409                      the IDEMPOTENCY REPLAY -> must reach the duplicate
 *                            block; reversing it pays a member twice
 *   5xx                      can happen after the debit -> ambiguous
 */
import assert from 'node:assert/strict';
import { register } from 'node:module';

register(new URL('./lib/ts-resolve-hooks.mjs', import.meta.url));

process.env.NAJIKI_API_URL = 'https://najiki.example';
process.env.NAJIKI_API_KEY = 'test-key';

const { sendPayout, mapPayoutStatus, fetchPayoutStatus } = await import('../lib/payments/najiki-payout.ts');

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

const REQ = {
  tenantCode: 'kun-sac',
  amount: 1000,
  currency: 'UGX',
  phoneNumber: '0744827730',
  idempotencyKey: 'kunity-payout-5846b279-29d9-4fce-98b1-9f67d71269b9',
  externalEntityId: '0345696a',
  reasonCode: 'savings_withdrawal',
  description: 'SACCO withdrawal',
  metadata: {},
};

const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => JSON.stringify(body),
});

const withProviderAnswer = async (status, body) => {
  globalThis.fetch = async () => jsonResponse(status, body);
  return sendPayout(REQ);
};

console.log('payout: provider HTTP refusals vs genuine ambiguity');

// ---------------------------------------------------------------- refusals --
await check('401 (bad API key) is a FAILURE that can be reversed at once', async () => {
  const r = await withProviderAnswer(401, { error: 'Invalid API key' });
  assert.equal(r.attempted, true, 'we did reach NaJiki');
  assert.equal(r.ambiguous, false, 'a 401 never touched a wallet');
  assert.equal(r.status, 'failed');
  assert.deepEqual(mapPayoutStatus(r), { status: 'failed', needsReconciliation: false });
  assert.match(String(r.failureReason), /Invalid API key/, 'the reason must survive for the log');
});

await check('400 (bad payload) is a FAILURE', async () => {
  const r = await withProviderAnswer(400, { error: 'tenantCode is required' });
  assert.deepEqual(mapPayoutStatus(r), { status: 'failed', needsReconciliation: false });
});

await check('403 (forbidden tenant) is a FAILURE', async () => {
  const r = await withProviderAnswer(403, { message: 'not allowed' });
  assert.deepEqual(mapPayoutStatus(r), { status: 'failed', needsReconciliation: false });
  assert.match(String(r.failureReason), /not allowed/, 'a `message` body is as valid as an `error` body');
});

await check('404 (wrong path, e.g. an /api suffix) is a FAILURE', async () => {
  const r = await withProviderAnswer(404, { error: 'Not found' });
  assert.deepEqual(mapPayoutStatus(r), { status: 'failed', needsReconciliation: false });
});

await check('422 (validation) is a FAILURE', async () => {
  const r = await withProviderAnswer(422, { error: 'amount must be positive' });
  assert.deepEqual(mapPayoutStatus(r), { status: 'failed', needsReconciliation: false });
});

// ------------------------------------------- the double-payment guardrail --
await check('MONEY: 409 PAYOUT_IDEMPOTENCY_AMBIGUOUS is NOT a failure (may have paid)', async () => {
  const r = await withProviderAnswer(409, { code: 'PAYOUT_IDEMPOTENCY_AMBIGUOUS' });
  assert.equal(r.duplicate, true, 'the duplicate block must still see this');
  assert.deepEqual(
    mapPayoutStatus(r),
    { status: 'pending', needsReconciliation: true },
    'reversing an ambiguous idempotency replay would hand back money that already left'
  );
});

await check('MONEY: 409 PAYOUT_IDEMPOTENCY_SPENT is a definite failure (earlier attempt failed)', async () => {
  const r = await withProviderAnswer(409, { code: 'PAYOUT_IDEMPOTENCY_SPENT', failureReason: 'no funds' });
  assert.deepEqual(mapPayoutStatus(r), { status: 'failed', needsReconciliation: false });
});

await check('MONEY: a bare 409 with no code is still treated as ambiguous', async () => {
  const r = await withProviderAnswer(409, {});
  assert.deepEqual(mapPayoutStatus(r), { status: 'pending', needsReconciliation: true });
});

// ------------------------------------------------ genuine ambiguity stays --
await check('429 (rate limited) stays ambiguous, not failed', async () => {
  const r = await withProviderAnswer(429, { error: 'slow down' });
  assert.deepEqual(mapPayoutStatus(r), { status: 'pending', needsReconciliation: true });
});

await check('408 (timeout) stays ambiguous, not failed', async () => {
  const r = await withProviderAnswer(408, { error: 'timeout' });
  assert.deepEqual(mapPayoutStatus(r), { status: 'pending', needsReconciliation: true });
});

await check('500 (server error) stays ambiguous — it can happen after the debit', async () => {
  const r = await withProviderAnswer(500, { error: 'internal' });
  assert.deepEqual(mapPayoutStatus(r), { status: 'pending', needsReconciliation: true });
});

await check('503 (unavailable) stays ambiguous', async () => {
  const r = await withProviderAnswer(503, { error: 'down' });
  assert.deepEqual(mapPayoutStatus(r), { status: 'pending', needsReconciliation: true });
});

// --------------------------------------------------- transport behaviour --
await check('a transport failure that never got a response stays ambiguous', async () => {
  globalThis.fetch = async () => {
    throw new Error('fetch failed');
  };
  const r = await sendPayout(REQ);
  assert.equal(r.attempted, true);
  assert.equal(r.ambiguous, true);
  assert.deepEqual(mapPayoutStatus(r), { status: 'pending', needsReconciliation: true });
});

await check('a local refusal (no config) is definitely unpaid', async () => {
  const saved = process.env.NAJIKI_API_URL;
  delete process.env.NAJIKI_API_URL;
  try {
    const r = await sendPayout(REQ);
    assert.equal(r.attempted, false);
    assert.deepEqual(mapPayoutStatus(r), { status: 'failed', needsReconciliation: false });
  } finally {
    process.env.NAJIKI_API_URL = saved;
  }
});

await check('a real success is still sent', async () => {
  const r = await withProviderAnswer(200, { status: 'success', reference: 'NJK-1', amount: 1000 });
  assert.deepEqual(mapPayoutStatus(r), { status: 'sent', needsReconciliation: false });
});

await check('a 500 body cannot turn an error into a reversible failure', async () => {
  const r = await withProviderAnswer(500, { status: 'failed', failureReason: 'proxy error body' });
  assert.equal(r.status, 'unknown');
  assert.equal(r.ambiguous, true);
  assert.deepEqual(mapPayoutStatus(r), { status: 'pending', needsReconciliation: true });
});

await check('a bare ambiguous 409 cannot authorize reversal from its body', async () => {
  const r = await withProviderAnswer(409, { duplicate: true, status: 'failed', failureReason: 'maybe paid' });
  assert.equal(r.ambiguous, true);
  assert.deepEqual(mapPayoutStatus(r), { status: 'pending', needsReconciliation: true });
});

await check('an explicit ambiguity flag overrides SPENT', async () => {
  const r = await withProviderAnswer(409, {
    code: 'PAYOUT_IDEMPOTENCY_SPENT', status: 'failed', ambiguous: true,
  });
  assert.equal(r.ambiguous, true);
  assert.deepEqual(mapPayoutStatus(r), { status: 'pending', needsReconciliation: true });
});

await check('contradictory provider flags never choose a money-moving branch', async () => {
  assert.deepEqual(mapPayoutStatus({
    attempted: true, ambiguous: false, ok: true, status: 'failed', httpStatus: 200,
  }), { status: 'pending', needsReconciliation: true });
  assert.deepEqual(mapPayoutStatus({
    attempted: true, ambiguous: false, ok: true, status: 'success', httpStatus: 500,
  }), { status: 'pending', needsReconciliation: true });
});

await check('a status-read error body is not a payout verdict', async () => {
  globalThis.fetch = async () => jsonResponse(500, { status: 'failed', failureReason: 'error body' });
  const r = await fetchPayoutStatus('NJK-ERROR');
  assert.equal(r.status, 'unknown');
  assert.equal(r.ambiguous, true);
  assert.deepEqual(mapPayoutStatus(r), { status: 'pending', needsReconciliation: true });
});

await check('an ambiguous status read cannot become a failed verdict', async () => {
  globalThis.fetch = async () => jsonResponse(200, { status: 'failed', ambiguous: true });
  const r = await fetchPayoutStatus('NJK-AMBIGUOUS');
  assert.equal(r.status, 'failed');
  assert.equal(r.ambiguous, true);
  assert.deepEqual(mapPayoutStatus(r), { status: 'pending', needsReconciliation: true });
});

console.log(`\n${passed} checks passed${failed ? `, ${failed} FAILED` : ''}`);
if (failed) process.exit(1);
