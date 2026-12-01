/**
 * QStash request verification for the scheduled payout route.
 *
 * The ONLY thing that matters here: an unverified request must never run the
 * dispatcher. /api/cron/tick pays members. If a forged POST gets through, an
 * anonymous stranger has a button that moves money.
 *
 * These tests sign real JWTs with the same algorithm QStash uses (HS256 over
 * "<header>.<payload>", body hash in the `body` claim) and feed them to the
 * project's actual Receiver from @upstash/qstash — not to a reimplementation,
 * because a verifier tested against a copy of itself proves nothing.
 *
 * Run: npx tsx@4 test/qstash-auth-tests.mjs
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.CRON_SECRET = 'bearer_secret_0123456789';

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

const b64url = (buf) =>
  Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Mint a JWT shaped exactly like QStash's. */
function signQStash({ signingKey, url, body, iss = 'Upstash', expOffset = 300, nbfOffset = -300 }) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(
    JSON.stringify({
      iss,
      sub: url,
      exp: now + expOffset,
      nbf: now + nbfOffset,
      // QStash puts the sha256 of the raw body here, base64url, padding stripped.
      body: crypto.createHash('sha256').update(body).digest('base64url'),
    })
  );
  const sig = crypto.createHmac('sha256', signingKey).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

const CURRENT = 'sig_current_key_aaaaaaaaaaaaaaaaaaaa';
const NEXT = 'sig_next_key_bbbbbbbbbbbbbbbbbbbbbbbb';
const DEST = 'https://app.example.com/api/cron/tick';

// The module reads env at call time, so each test sets its own world.
const setEnv = ({ verify, current = CURRENT, next = NEXT } = {}) => {
  for (const k of ['QSTASH_VERIFY', 'QSTASH_CURRENT_SIGNING_KEY', 'QSTASH_NEXT_SIGNING_KEY', 'APP_BASE_URL']) {
    delete process.env[k];
  }
  if (verify) process.env.QSTASH_VERIFY = verify;
  if (current) process.env.QSTASH_CURRENT_SIGNING_KEY = current;
  if (next) process.env.QSTASH_NEXT_SIGNING_KEY = next;
  process.env.APP_BASE_URL = 'https://app.example.com';
};

const fakeReq = ({ signature, bearer, path = '/api/cron/tick' } = {}) => ({
  headers: {
    get(k) {
      const key = k.toLowerCase();
      if (key === 'upstash-signature') return signature ?? null;
      if (key === 'authorization') return bearer ? `Bearer ${bearer}` : null;
      return null;
    },
  },
  nextUrl: { pathname: path, searchParams: new URLSearchParams() },
});

const { verifyCronRequest, cronAuthMode } = await import('../lib/cron-auth.ts');

console.log('qstash auth');

// ------------------------------------------------------------------- mode --
await check('default mode is transition, not strict (a deploy must not stop payouts)', () => {
  setEnv({});
  assert.equal(cronAuthMode(), 'transition');
});

await check('QSTASH_VERIFY=require selects strict qstash-only mode', () => {
  setEnv({ verify: 'require' });
  assert.equal(cronAuthMode(), 'qstash');
});

// -------------------------------------------------------------- signatures --
await check('a genuine QStash signature is accepted', async () => {
  setEnv({ verify: 'require' });
  const body = '';
  const signature = signQStash({ signingKey: CURRENT, url: DEST, body });
  const r = await verifyCronRequest(fakeReq({ signature }), body);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.via, 'qstash');
});

await check('the NEXT signing key is accepted during rotation', async () => {
  setEnv({ verify: 'require' });
  const body = '{}';
  const signature = signQStash({ signingKey: NEXT, url: DEST, body });
  const r = await verifyCronRequest(fakeReq({ signature }), body);
  assert.equal(r.ok, true, r.reason);
});

await check('a signature made with the WRONG key is rejected', async () => {
  setEnv({ verify: 'require' });
  const body = '';
  const signature = signQStash({ signingKey: 'attacker_key_cccccccccccccccc', url: DEST, body });
  const r = await verifyCronRequest(fakeReq({ signature }), body);
  assert.equal(r.ok, false);
  assert.match(r.reason, /signature_invalid/);
});

await check('a TAMPERED body is rejected (body hash mismatch)', async () => {
  setEnv({ verify: 'require' });
  const signature = signQStash({ signingKey: CURRENT, url: DEST, body: '{"a":1}' });
  // Same signature, different body — this is the whole point of the hash claim.
  const r = await verifyCronRequest(fakeReq({ signature }), '{"a":2}');
  assert.equal(r.ok, false);
  assert.match(r.reason, /signature_invalid/);
});

await check('a signature for a DIFFERENT url is rejected (no replay across routes)', async () => {
  setEnv({ verify: 'require' });
  const body = '';
  const signature = signQStash({ signingKey: CURRENT, url: 'https://app.example.com/api/other', body });
  const r = await verifyCronRequest(fakeReq({ signature }), body);
  assert.equal(r.ok, false);
});

await check('an EXPIRED token is rejected', async () => {
  setEnv({ verify: 'require' });
  const body = '';
  const signature = signQStash({ signingKey: CURRENT, url: DEST, body, expOffset: -60 });
  const r = await verifyCronRequest(fakeReq({ signature }), body);
  assert.equal(r.ok, false);
});

await check('a token from the wrong ISSUER is rejected', async () => {
  setEnv({ verify: 'require' });
  const body = '';
  const signature = signQStash({ signingKey: CURRENT, url: DEST, body, iss: 'NotUpstash' });
  const r = await verifyCronRequest(fakeReq({ signature }), body);
  assert.equal(r.ok, false);
});

await check('a garbage signature header is rejected, not thrown', async () => {
  setEnv({ verify: 'require' });
  const r = await verifyCronRequest(fakeReq({ signature: 'not-a-jwt' }), '');
  assert.equal(r.ok, false);
});

// ------------------------------------------------------------ strict mode --
await check('STRICT mode rejects a valid bearer secret (QStash only)', async () => {
  setEnv({ verify: 'require' });
  const r = await verifyCronRequest(fakeReq({ bearer: 'bearer_secret_0123456789' }), '');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'qstash_signature_missing');
});

await check('STRICT mode with no signature at all is rejected', async () => {
  setEnv({ verify: 'require' });
  const r = await verifyCronRequest(fakeReq({}), '');
  assert.equal(r.ok, false);
});

// -------------------------------------------------------- transition mode --
await check('TRANSITION accepts a valid bearer (old scheduler keeps working)', async () => {
  setEnv({});
  const r = await verifyCronRequest(fakeReq({ bearer: 'bearer_secret_0123456789' }), '');
  assert.equal(r.ok, true);
  assert.equal(r.via, 'bearer');
});

await check('TRANSITION accepts a valid QStash signature', async () => {
  setEnv({});
  const body = '';
  const signature = signQStash({ signingKey: CURRENT, url: DEST, body });
  const r = await verifyCronRequest(fakeReq({ signature }), body);
  assert.equal(r.ok, true);
  assert.equal(r.via, 'qstash');
});

await check('TRANSITION rejects a wrong bearer', async () => {
  setEnv({});
  const r = await verifyCronRequest(fakeReq({ bearer: 'wrong' }), '');
  assert.equal(r.ok, false);
});

await check('TRANSITION rejects a FORGED QStash signature and does NOT fall back to nothing', async () => {
  setEnv({});
  const signature = signQStash({ signingKey: 'attacker', url: DEST, body: '' });
  const r = await verifyCronRequest(fakeReq({ signature }), '');
  assert.equal(r.ok, false, 'a bad signature must not be rescued by the bearer path');
});

// ------------------------------------------------------ misconfiguration --
await check('a missing signing key fails CLOSED with a distinct reason', async () => {
  setEnv({ verify: 'require', current: '' });
  const body = '';
  const signature = signQStash({ signingKey: CURRENT, url: DEST, body });
  const r = await verifyCronRequest(fakeReq({ signature }), body);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'qstash_signing_key_not_configured');
});

await check('an unset APP_BASE_URL falls back to the proxy headers', async () => {
  setEnv({ verify: 'require' });
  delete process.env.APP_BASE_URL;
  const req = fakeReq({});
  req.headers.get = (k) => {
    const key = k.toLowerCase();
    if (key === 'x-forwarded-host') return 'app.example.com';
    if (key === 'x-forwarded-proto') return 'https';
    return null;
  };
  const body = '';
  const signature = signQStash({ signingKey: CURRENT, url: DEST, body });
  req.headers.get = ((orig) => (k) =>
    k.toLowerCase() === 'upstash-signature' ? signature : orig(k))(req.headers.get);
  const r = await verifyCronRequest(req, body);
  assert.equal(r.ok, true, r.reason);
});

// --------------------------------------------- the money-critical property --
await check('MONEY: no path accepts a request that proves nothing', async () => {
  for (const verify of ['require', '', 'off']) {
    setEnv({ verify: verify || undefined });
    for (const req of [fakeReq({}), fakeReq({ bearer: 'nope' }), fakeReq({ signature: 'bad.jwt.here' })]) {
      const r = await verifyCronRequest(req, '');
      assert.equal(r.ok, false, `mode=${verify || 'default'} accepted an unproven request`);
    }
  }
});

console.log(`\n${passed} checks passed`);
