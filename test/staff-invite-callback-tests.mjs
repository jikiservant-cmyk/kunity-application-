// Focused regression tests for the staff invitation callback. These use no
// production Auth data and exercise the real callback parser/redemption module.
import { register } from 'node:module';
import assert from 'node:assert/strict';

register(new URL('./lib/ts-resolve-hooks.mjs', import.meta.url));
const {
  readAuthCallback,
  redeemAuthCallback,
  withoutAuthCallback,
} = await import('../lib/auth-callback.ts');

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✅ PASS  ${name}`);
  } catch (error) {
    failed++;
    console.error(`  ❌ FAIL  ${name}: ${error.message}`);
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ PASS  ${name}`);
  } catch (error) {
    failed++;
    console.error(`  ❌ FAIL  ${name}: ${error.message}`);
  }
}

const implicitHref =
  'https://kunity.example/auth/accept-invite?flow=invite#access_token=access-secret&refresh_token=refresh-secret&expires_in=3600&token_type=bearer&type=invite';
const implicit = readAuthCallback(implicitHref);

check('admin-generated invitation fragment is recognized as implicit', () => {
  assert.equal(implicit.kind, 'implicit');
  assert.equal(implicit.accessToken, 'access-secret');
  assert.equal(implicit.refreshToken, 'refresh-secret');
});

check('callback cleanup preserves the app route and removes bearer tokens', () => {
  assert.equal(withoutAuthCallback(implicitHref), '/auth/accept-invite?flow=invite');
  assert.equal(withoutAuthCallback(implicitHref).includes('secret'), false);
});

check('query callback parameters take precedence over fragment parameters', () => {
  const withQuery = readAuthCallback(
    'https://kunity.example/auth/accept-invite?access_token=new&refresh_token=new#access_token=old&refresh_token=old'
  );
  assert.equal(withQuery.accessToken, 'new');
  assert.equal(withQuery.refreshToken, 'new');
  assert.equal(
    withoutAuthCallback(
      'https://kunity.example/auth/accept-invite?access_token=new&refresh_token=new&flow=invite'
    ),
    '/auth/accept-invite?flow=invite'
  );
});

const pkce = readAuthCallback(
  'https://kunity.example/auth/accept-invite?code=one-time-code&sb_flow_id=flow-123'
);
check('PKCE callback retains its code and flow id for explicit exchange', () => {
  assert.equal(pkce.kind, 'pkce');
  assert.equal(pkce.code, 'one-time-code');
  assert.equal(pkce.flowId, 'flow-123');
  assert.equal(withoutAuthCallback(
    'https://kunity.example/auth/accept-invite?code=one-time-code&sb_flow_id=flow-123&flow=invite'
  ), '/auth/accept-invite?flow=invite');
});

check('a PKCE code is not mistaken for an implicit token when type is present', () => {
  const callback = readAuthCallback(
    'https://kunity.example/auth/accept-invite?code=one-time-code&type=magiclink'
  );
  assert.equal(callback.kind, 'pkce');
});

const appOwned = readAuthCallback(
  'https://kunity.example/auth/accept-invite#token_hash=one-time-hash&type=invite'
);
check('app-owned invitation links use token-hash verification', () => {
  assert.equal(appOwned.kind, 'token_hash');
  assert.equal(appOwned.tokenHash, 'one-time-hash');
  assert.equal(appOwned.type, 'invite');
  assert.equal(withoutAuthCallback(
    'https://kunity.example/auth/accept-invite#token_hash=one-time-hash&type=invite'
  ), '/auth/accept-invite');
});

check('ordinary invitation page visit is not treated as a callback', () => {
  assert.equal(readAuthCallback('https://kunity.example/auth/accept-invite?flow=invite').kind, 'none');
});

const session = { access_token: 'access-secret', user: { id: 'staff-id' } };
const setCalls = [];
const exchangeCalls = [];
const verifyCalls = [];
const auth = {
  async setSession(input) {
    setCalls.push(input);
    return { data: { session }, error: null };
  },
  async exchangeCodeForSession(code, options) {
    exchangeCalls.push({ code, options });
    return { data: { session }, error: null };
  },
  async verifyOtp(params) {
    verifyCalls.push(params);
    return { data: { session }, error: null };
  },
};

await checkAsync('implicit callback establishes the invited user session', async () => {
  const result = await redeemAuthCallback(auth, implicit);
  assert.equal(result, session);
  assert.deepEqual(setCalls, [{ access_token: 'access-secret', refresh_token: 'refresh-secret' }]);
  assert.equal(exchangeCalls.length, 0);
});

await checkAsync('PKCE callback exchanges exactly once with its flow id', async () => {
  const result = await redeemAuthCallback(auth, pkce);
  assert.equal(result, session);
  assert.deepEqual(exchangeCalls, [{ code: 'one-time-code', options: { flowId: 'flow-123' } }]);
  assert.equal(setCalls.length, 1);
});

await checkAsync('expired callback fails closed without using an old session', async () => {
  const before = setCalls.length + exchangeCalls.length;
  await assert.rejects(
    redeemAuthCallback(auth, readAuthCallback(
      'https://kunity.example/auth/accept-invite#error=access_denied&error_description=expired'
    )),
    /invalid or has expired/i
  );
  assert.equal(setCalls.length + exchangeCalls.length, before);
});

await checkAsync('incomplete implicit callback is rejected before Auth mutation', async () => {
  const before = setCalls.length + exchangeCalls.length;
  await assert.rejects(
    redeemAuthCallback(auth, readAuthCallback(
      'https://kunity.example/auth/accept-invite#access_token=only-access-token'
    )),
    /invalid or has expired/i
  );
  assert.equal(setCalls.length + exchangeCalls.length, before);
});

await checkAsync('Auth redemption errors are surfaced instead of a false success', async () => {
  const failingAuth = {
    async setSession() {
      return { data: { session: null }, error: new Error('Invalid JWT') };
    },
    async exchangeCodeForSession() {
      throw new Error('unexpected exchange');
    },
  };
  await assert.rejects(redeemAuthCallback(failingAuth, implicit), /Invalid JWT/);
});

await checkAsync('app-owned token hash establishes the session without a redirect', async () => {
  const result = await redeemAuthCallback(auth, appOwned);
  assert.equal(result, session);
  assert.deepEqual(verifyCalls, [{ token_hash: 'one-time-hash', type: 'invite' }]);
});

await checkAsync('token hash cannot select an unrelated Auth verification type', async () => {
  const before = verifyCalls.length;
  await assert.rejects(
    redeemAuthCallback(auth, readAuthCallback(
      'https://kunity.example/auth/accept-invite#token_hash=one-time-hash&type=recovery'
    )),
    /invalid or has expired/i
  );
  assert.equal(verifyCalls.length, before);
});

console.log(`\n${passed}/${passed + failed} staff invitation callback checks passed`);
if (failed) process.exitCode = 1;
