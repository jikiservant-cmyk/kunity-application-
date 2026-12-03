/**
 * Transition mode must fall through to the bearer check when a QStash signature
 * fails to verify.
 *
 * WHY THIS FILE EXISTS
 *
 *   Production logs showed /api/cron/tick answering 200 once and 401 five times
 *   over 30 seconds. The operator's CRON_SECRET was correct and identical on
 *   both sides. It was never compared.
 *
 *   The old control flow returned a hard 401 the instant a `upstash-signature`
 *   header was present but did not verify:
 *
 *       if (valid) return { ok: true, via: 'qstash' };
 *       return { ok: false, reason: 'qstash_signature_invalid' };   // dead end
 *
 *   ...so the bearer check below it was unreachable for ANY signed request.
 *   Transition mode behaved exactly like strict mode, and the whole point of
 *   transition mode — "a broken or rotated signing key must not stop payouts" —
 *   was defeated.
 *
 *   The first suite (qstash-auth-tests.mjs) only ever paired a forged signature
 *   with NO bearer, so it asserted "rejected" and passed while the bug was live.
 *   This file covers the combination that actually happened: forged signature
 *   PLUS a valid bearer secret.
 *
 * THE SECURITY PROPERTY THAT MUST SURVIVE
 *
 *   A request that proves nothing is still refused. A forged signature with no
 *   credential, a wrong bearer, and strict mode all stay closed.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const CURRENT = 'sig_current_0123456789abcdef';
const DEST = 'https://app.example.com/api/cron/tick';

const { verifyCronRequest, cronAuthMode } = await import('../lib/cron-auth.ts');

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

const setEnv = ({ verify, current = CURRENT, bearer = 'bearer_secret_0123456789' }) => {
  delete process.env.QSTASH_VERIFY;
  if (verify) process.env.QSTASH_VERIFY = verify;
  process.env.QSTASH_CURRENT_SIGNING_KEY = current;
  delete process.env.QSTASH_NEXT_SIGNING_KEY;
  process.env.CRON_SECRET = bearer;
  process.env.APP_BASE_URL = 'https://app.example.com';
};

const fakeReq = ({ bearer, signature } = {}) => ({
  headers: {
    get: (k) => {
      const key = String(k).toLowerCase();
      if (key === 'authorization') return bearer ? `Bearer ${bearer}` : null;
      if (key === 'upstash-signature') return signature ?? null;
      return null;
    },
  },
  nextUrl: { pathname: '/api/cron/tick' },
});

const b64url = (s) => Buffer.from(s, 'utf8').toString('base64url');

/**
 * Sign a request the way QStash does, including the `body` claim.
 *
 * QStash puts the sha256 of the RAW body in that claim, base64url with padding
 * stripped. Omitting it makes @upstash/qstash reject an otherwise perfect token
 * with "invalid body claim: expected string" — which is a test-harness mistake,
 * not an application bug.
 */
function signQStash({ signingKey, url, body }) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(
    JSON.stringify({
      iss: 'Upstash',
      sub: url,
      exp: now + 300,
      nbf: now - 300,
      body: crypto.createHash('sha256').update(body).digest('base64url'),
    })
  );
  const sig = crypto.createHmac('sha256', signingKey).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

console.log('qstash transition-mode fallthrough');

// ---------------------------------------------------------------- the bug --
await check('TRANSITION accepts a valid bearer even when a signature fails to verify', async () => {
  setEnv({});
  assert.equal(cronAuthMode(), 'transition');
  const signature = signQStash({ signingKey: 'attacker_key', url: DEST, body: '' });
  const r = await verifyCronRequest(fakeReq({ bearer: 'bearer_secret_0123456789', signature }), '');
  assert.equal(r.ok, true, `a working secret must not be overridden by a broken signature: ${r.reason}`);
  assert.equal(r.via, 'bearer', 'proven by the secret, so it must report the bearer path');
});

await check('the fallback records WHY QStash failed, so the misconfiguration stays visible', async () => {
  setEnv({});
  const signature = signQStash({ signingKey: 'attacker_key', url: DEST, body: '' });
  const r = await verifyCronRequest(fakeReq({ bearer: 'bearer_secret_0123456789', signature }), '');
  assert.equal(r.ok, true);
  assert.match(
    String(r.reason), /^qstash_unverified:qstash_signature_invalid/,
    'a silent fallback would mask a broken signing key forever'
  );
});

await check('TRANSITION falls through when the signing key is not configured at all', async () => {
  // A half-wired deploy: QStash is sending, but the key was never added.
  setEnv({});
  delete process.env.QSTASH_CURRENT_SIGNING_KEY;
  const signature = signQStash({ signingKey: CURRENT, url: DEST, body: '' });
  const r = await verifyCronRequest(fakeReq({ bearer: 'bearer_secret_0123456789', signature }), '');
  assert.equal(r.ok, true, 'a missing key must not stop a correctly-authenticated scheduler');
  assert.match(String(r.reason), /qstash_signing_key_not_configured/);
});

await check('TRANSITION falls through on a tampered body', async () => {
  setEnv({});
  const signature = signQStash({ signingKey: CURRENT, url: DEST, body: 'original' });
  const r = await verifyCronRequest(fakeReq({ bearer: 'bearer_secret_0123456789', signature }), 'tampered');
  assert.equal(r.ok, true);
  assert.equal(r.via, 'bearer');
});

// -------------------------------------------- properties that must NOT loosen --
await check('MONEY: forged signature + NO bearer is still refused', async () => {
  setEnv({});
  const signature = signQStash({ signingKey: 'attacker_key', url: DEST, body: '' });
  const r = await verifyCronRequest(fakeReq({ signature }), '');
  assert.equal(r.ok, false, 'a request that proves nothing must never run');
});

await check('MONEY: forged signature + WRONG bearer is still refused', async () => {
  setEnv({});
  const signature = signQStash({ signingKey: 'attacker_key', url: DEST, body: '' });
  const r = await verifyCronRequest(fakeReq({ bearer: 'not_the_secret', signature }), '');
  assert.equal(r.ok, false);
  assert.match(String(r.reason), /bearer_invalid/);
});

await check('STRICT mode still refuses a forged signature even with a valid bearer', async () => {
  setEnv({ verify: 'require' });
  assert.equal(cronAuthMode(), 'qstash');
  const signature = signQStash({ signingKey: 'attacker_key', url: DEST, body: '' });
  const r = await verifyCronRequest(fakeReq({ bearer: 'bearer_secret_0123456789', signature }), '');
  assert.equal(r.ok, false, 'strict mode is QStash-only by definition');
  assert.match(String(r.reason), /signature_invalid/);
});

await check('STRICT mode still accepts a genuine signature', async () => {
  setEnv({ verify: 'require' });
  const signature = signQStash({ signingKey: CURRENT, url: DEST, body: '' });
  const r = await verifyCronRequest(fakeReq({ signature }), '');
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.via, 'qstash');
});

await check('BEARER mode ignores QStash entirely and uses the secret', async () => {
  setEnv({ verify: 'off' });
  assert.equal(cronAuthMode(), 'bearer');
  const signature = signQStash({ signingKey: 'attacker_key', url: DEST, body: '' });
  const r = await verifyCronRequest(fakeReq({ bearer: 'bearer_secret_0123456789', signature }), '');
  assert.equal(r.ok, true);
  assert.equal(r.via, 'bearer');
});

await check('no credential at all is refused in every mode', async () => {
  for (const verify of [undefined, 'require', 'off']) {
    setEnv({ verify });
    const r = await verifyCronRequest(fakeReq({}), '');
    assert.equal(r.ok, false, `mode ${verify ?? 'transition'} accepted a bare request`);
  }
});

console.log(`\n${passed} checks passed${failed ? `, ${failed} FAILED` : ''}`);
if (failed) process.exit(1);
