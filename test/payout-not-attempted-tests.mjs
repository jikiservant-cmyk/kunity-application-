/**
 * A payout that was never attempted must be a FAILURE, not "maybe in flight".
 *
 * WHY THIS FILE EXISTS
 *
 *   Two real withdrawals to 0744827730 (UGX 2,500 and UGX 2,000) were debited
 *   from the member, then parked as `unreconcilable:no_provider_reference` for
 *   hours. Nobody had been paid and nothing was logged.
 *
 *   The chain was:
 *
 *     sendPayout() refused locally (config / validation)
 *        -> { ok: false, ambiguous: false, status: 'unknown' }
 *     mapPayoutStatus() fell through to its last line:
 *        "No usable status at all: assume the money may have moved."
 *        -> { status: 'pending', needsReconciliation: true }
 *     reconcileUnconfirmedPayouts() polled NaJiki for a reference that never
 *     existed, found none, and escalated the row to unreconcilable.
 *
 *   So a payout that provably never left the process was treated as possibly
 *   paid. These checks pin the distinction down: `attempted: false` means
 *   definitely unpaid and must map to `failed`, which the caller may reverse.
 *
 *   They also pin the shared-config rule: deposits resolve the NaJiki origin
 *   through resolveNajikiBaseUrl() and throw on a malformed value, while
 *   payouts used to build the URL inline. That asymmetry let one endpoint work
 *   while the other silently failed against `.../api/api/payouts`.
 */
import assert from 'node:assert/strict';
import { register } from 'node:module';

// The app source uses extensionless TS imports; register the same hook the
// other dispatcher suites use before importing any of it.
register(new URL('./lib/ts-resolve-hooks.mjs', import.meta.url));

const { sendPayout, mapPayoutStatus } = await import('../lib/payments/najiki-payout.ts');

let passed = 0;
let failed = 0;
const check = async (name, fn) => {
  try {
    await fn();
    console.log(`  \u2705 PASS  ${name}`);
    passed++;
  } catch (e) {
    console.log(`  \u274c FAIL  ${name}\n      ${e.message}`);
    failed++;
  }
};

const REQ = {
  tenantCode: 'kun-sac',
  amount: 2500,
  currency: 'UGX',
  phoneNumber: '0744827730',
  idempotencyKey: 'kunity-payout-2bef99dd-7863-4dcc-b338-e4200a3c8c7c',
  externalEntityId: 'member-1',
  reasonCode: 'savings_withdrawal',
  description: 'SACCO withdrawal 2bef99dd',
  metadata: {},
};

const setEnv = (env) => {
  for (const k of ['NAJIKI_API_URL', 'NAJIKI_API_KEY']) delete process.env[k];
  Object.assign(process.env, env);
};

const GOOD = { NAJIKI_API_URL: 'https://najiki.example', NAJIKI_API_KEY: 'test-key' };

console.log('payout: never-attempted vs possibly-sent');

await check('a missing NAJIKI_API_URL is NOT reported as possibly paid', async () => {
  setEnv({ NAJIKI_API_KEY: 'test-key' });
  const r = await sendPayout(REQ);
  assert.equal(r.ok, false);
  assert.equal(r.attempted, false, 'nothing left the process, so attempted must be false');
  const m = mapPayoutStatus(r);
  assert.deepEqual(
    m, { status: 'failed', needsReconciliation: false },
    'an un-attempted payout is definitely unpaid; parking it as needsReconciliation is what stranded real money'
  );
});

await check('a missing NAJIKI_API_KEY is NOT reported as possibly paid', async () => {
  setEnv({ NAJIKI_API_URL: 'https://najiki.example' });
  const r = await sendPayout(REQ);
  assert.equal(r.attempted, false);
  assert.deepEqual(mapPayoutStatus(r), { status: 'failed', needsReconciliation: false });
});

await check('a URL ending in /api is rejected, exactly as the deposit path rejects it', async () => {
  // The deposit path throws NajikiConfigError here; the payout path used to
  // concatenate and produce ".../api/api/payouts". Both must now refuse.
  setEnv({ NAJIKI_API_URL: 'https://najiki.example/api', NAJIKI_API_KEY: 'test-key' });
  const r = await sendPayout(REQ);
  assert.equal(r.attempted, false, 'a malformed URL means nothing was sent');
  assert.match(String(r.error), /without the \/api suffix/i);
  assert.deepEqual(mapPayoutStatus(r), { status: 'failed', needsReconciliation: false });
});

await check('local validation failure is NOT reported as possibly paid', async () => {
  setEnv(GOOD);
  const r = await sendPayout({ ...REQ, phoneNumber: 'not-a-phone' });
  assert.equal(r.attempted, false);
  assert.deepEqual(mapPayoutStatus(r), { status: 'failed', needsReconciliation: false });
  assert.ok(r.error, 'the reason must be carried on the result so it can be logged');
});

await check('a payment that DID resolve to success is sent, never reconciled', async () => {
  // Sanity: the new early-return must not swallow genuine outcomes.
  const m = mapPayoutStatus({
    ok: true, ambiguous: false, status: 'success', attempted: true,
    payoutId: null, reference: 'NJK-1', providerPayoutId: null,
    amount: 2500, currency: 'UGX', failureReason: null, fundingStatus: null,
    httpStatus: 200, raw: {},
  });
  assert.deepEqual(m, { status: 'sent', needsReconciliation: false });
});

await check('an explicitly ambiguous send is still reconciled, not failed', async () => {
  // The money may genuinely have moved; this must stay conservative.
  const m = mapPayoutStatus({
    ok: false, ambiguous: true, status: 'unknown', attempted: true,
    payoutId: null, reference: null, providerPayoutId: null,
    amount: 2500, currency: 'UGX', failureReason: null, fundingStatus: null,
    httpStatus: 0, raw: {},
  });
  assert.deepEqual(m, { status: 'pending', needsReconciliation: true });
});

await check('a result with no attempted flag keeps the conservative default', async () => {
  // Callers that predate the flag must not start reversing real in-flight money.
  const m = mapPayoutStatus({
    ok: false, ambiguous: false, status: 'unknown',
    payoutId: null, reference: null, providerPayoutId: null,
    amount: 2500, currency: 'UGX', failureReason: null, fundingStatus: null,
    httpStatus: 0, raw: {},
  });
  assert.deepEqual(m, { status: 'pending', needsReconciliation: true });
});

console.log(`\nRESULTS: ${passed}/${passed + failed} passed`);
if (failed) {
  console.log('SOME CHECKS FAILED');
  process.exit(1);
}
console.log('ALL CHECKS PASSED');
