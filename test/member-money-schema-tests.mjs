// Integration test: real Next route and Supabase client against a local stub.
// The stub never executes SQL or moves money; it rejects every RPC deliberately.
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { openSync, closeSync, readFileSync } from 'node:fs';

const member = '11111111-1111-4111-8111-111111111111';
const org = '22222222-2222-4222-8222-222222222222';
const account = '33333333-3333-4333-8333-333333333333';
const product = '44444444-4444-4444-8444-444444444444';
const loan = '55555555-5555-4555-8555-555555555555';
const calls = [];
const mock = http.createServer(async (req, res) => {
  let raw = ''; for await (const part of req) raw += part;
  const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  const url = new URL(req.url, 'http://local.test');
  if (url.pathname === '/auth/v1/user') return send(200, { id: member, aud: 'authenticated' });
  if (url.pathname === '/rest/v1/members') return send(200, { id: member, organization_id: org });
  if (url.pathname.startsWith('/rest/v1/rpc/')) {
    calls.push({ name: url.pathname.split('/').pop(), schema: req.headers['content-profile'], body: JSON.parse(raw) });
    return send(400, { code: '22023', message: 'Insufficient funds' });
  }
  return send(404, { message: 'unexpected request' });
});
await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
const log = '/tmp/kunity-member-schema-test.log';
const fd = openSync(log, 'w');
const app = spawn('npx', ['next', 'dev', '--webpack', '-p', '3433', '-H', '127.0.0.1'], {
  cwd: process.cwd(), detached: true, stdio: ['ignore', fd, fd],
  env: { ...process.env, NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${mock.address().port}`, NEXT_PUBLIC_SUPABASE_ANON_KEY: 'stub-anon', SUPABASE_SERVICE_ROLE_KEY: 'stub-service', NODE_ENV: 'development', NEXT_TELEMETRY_DISABLED: '1', ENFORCE_REDIS_RATELIMIT: 'false' },
});
try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    if (app.exitCode != null) throw new Error(`Next exited: ${readFileSync(log, 'utf8')}`);
    try { await fetch('http://127.0.0.1:3433/api/health', { signal: AbortSignal.timeout(3000) }); ready = true; break; } catch { await new Promise(r => setTimeout(r, 500)); }
  }
  assert.ok(ready, 'Next server did not start');
  const session = { access_token: 'valid-test-token', refresh_token: 'r', token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: member } };
  const cookie = `sb-127-auth-token=base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`;
  const tokenRes = await fetch('http://127.0.0.1:3433/api/security/csrf', {
    headers: { cookie, 'Sec-Fetch-Site': 'same-origin' },
  });
  const tokenBody = await tokenRes.json();
  assert.equal(tokenRes.status, 200, JSON.stringify(tokenBody));
  const csrfToken = tokenBody.csrfToken;
  const cases = [
    [{ action: 'withdraw', amount: 100, accountId: account, payoutPhone: '0772123456' }, 'member_withdraw_atomic'],
    [{ action: 'loan', amount: 100, productId: product }, 'member_apply_loan_for_product'],
    [{ action: 'repay', amount: 100, accountId: account, loanId: loan }, 'member_repay_loan_atomic'],
  ];
  for (const [body, expected] of cases) {
    const res = await fetch('http://127.0.0.1:3433/api/member/transactions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie,
        Origin: 'http://127.0.0.1:3433',
        'Sec-Fetch-Site': 'same-origin',
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify(body),
      redirect: 'manual',
    });
    assert.equal(res.status, 400, `unexpected status for ${body.action}: ${await res.text()}`);
    const call = calls.at(-1);
    assert.equal(call?.name, expected);
    assert.equal(call.schema, 'kunity', `${expected} must use kunity schema`);
    assert.equal(call.body.p_member_id, member);
    assert.equal(call.body.p_organization_id, org);
    assert.equal(call.body.p_amount, 100);
    if (body.action === 'withdraw') assert.equal(call.body.p_destination_phone, body.payoutPhone);
  }
  const moneyCalls = calls.filter((call) =>
    ['member_withdraw_atomic', 'member_apply_loan_for_product', 'member_repay_loan_atomic'].includes(call.name)
  );
  assert.equal(moneyCalls.length, 3);
  console.log('PASS: withdraw, loan and repayment call kunity RPCs with authenticated member and expected arguments');
} finally {
  try { process.kill(-app.pid, 'SIGKILL'); } catch {}
  closeSync(fd);
  mock.closeAllConnections();
  await new Promise(resolve => mock.close(resolve));
}
