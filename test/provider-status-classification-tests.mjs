/**
 * A provider that fails to answer is NOT an internal server error.
 *
 * WHY THIS FILE EXISTS
 *
 *   GET /api/payments/[intentId] asks NaJiki what happened to a payment. It caught
 *   everything in one try/catch and answered `500 Internal server error`.
 *
 *   Then an 8s timeout was added to that provider call — which meant a slow
 *   provider now produced that same 500. The member, watching a screen while their
 *   money was in flight, would read "Internal server error" and reasonably
 *   conclude the app had lost their payment.
 *
 *   A timeout means "we do not know yet". The screen already polls every three
 *   seconds. The honest answer is `processing` with a 200.
 *
 *   The classification lives in lib/payments/provider-status.ts precisely because
 *   it could not be tested inside the route: the route needs auth and a database,
 *   so this distinction had no test at all.
 */
import assert from 'node:assert/strict';
import { register } from 'node:module';

register(new URL('./lib/ts-resolve-hooks.mjs', import.meta.url));

const { isProviderTransportFailure, PROVIDER_SLOW_NOTE } =
  await import('../lib/payments/provider-status.ts');

let passed = 0;
let failed = 0;
const check = (name, fn) => {
  try {
    fn();
    console.log(`  ok - ${name}`);
    passed++;
  } catch (e) {
    console.log(`  FAIL - ${name}\n      ${e.message}`);
    failed++;
  }
};

console.log('provider status classification');

// ------------------------------------------------------- must be "unknown" --
check('AbortSignal.timeout() is a transport failure (the actual new timeout)', () => {
  const e = new Error('The operation was aborted due to timeout');
  e.name = 'TimeoutError';
  assert.equal(isProviderTransportFailure(e), true);
});

check('an aborted request is a transport failure', () => {
  const e = new Error('This operation was aborted');
  e.name = 'AbortError';
  assert.equal(isProviderTransportFailure(e), true);
});

check('a Node fetch "fetch failed" with cause is a transport failure', () => {
  const e = new TypeError('fetch failed');
  e.cause = { code: 'UND_ERR_CONNECT_TIMEOUT', message: 'Connect Timeout Error' };
  assert.equal(isProviderTransportFailure(e), true);
});

check('a DNS failure is a transport failure', () => {
  const e = new TypeError('fetch failed');
  e.cause = { code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND najiki.example' };
  assert.equal(isProviderTransportFailure(e), true);
});

check('a reset socket is a transport failure', () => {
  assert.equal(isProviderTransportFailure(new Error('socket hang up')), true);
});

check('a bare timeout message is a transport failure', () => {
  assert.equal(isProviderTransportFailure(new Error('The request timed out after 8000ms')), true);
});

// --------------------------------------------------- must stay a real 500 --
check('MONEY: a programming error is NOT excused as a provider blip', () => {
  // If this ever returns true, a genuine bug is disguised as "try again later"
  // and nobody ever fixes it.
  assert.equal(isProviderTransportFailure(new TypeError("Cannot read properties of null (reading 'id')")), false);
});

check('a ledger/RPC error is not a provider transport failure', () => {
  assert.equal(isProviderTransportFailure(new Error('violates foreign key constraint')), false);
});

check('a malformed URL parse error is not excused', () => {
  assert.equal(isProviderTransportFailure(new Error('Invalid URL')), false);
});

check('null and undefined are handled without throwing', () => {
  assert.equal(isProviderTransportFailure(null), false);
  assert.equal(isProviderTransportFailure(undefined), false);
});

check('the note is honest: it says confirmed, not failed', () => {
  assert.match(PROVIDER_SLOW_NOTE, /still being confirmed/i);
  assert.ok(!/failed|declined|error/i.test(PROVIDER_SLOW_NOTE), 'the member must not read this as a failure');
});

console.log(`\n${passed} checks passed${failed ? `, ${failed} FAILED` : ''}`);
if (failed) process.exit(1);
