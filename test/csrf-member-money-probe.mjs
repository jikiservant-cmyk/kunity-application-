// Non-destructive CSRF regression test for the cookie-authenticated member
// money route. It boots the real Next route against a local stub Supabase.
// No real money moves. A cross-site browser-form request must be rejected
// before auth/RPC, while the same request with same-origin proof must work.
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { openSync, closeSync, readFileSync } from 'node:fs';

const member = '11111111-1111-4111-8111-111111111111';
const org = '22222222-2222-4222-8222-222222222222';
const account = '33333333-3333-4333-8333-333333333333';
const signInAt = '2026-12-03T10:00:00.000Z';
const calls = [];

const mock = http.createServer(async (req, res) => {
  let raw = '';
  for await (const part of req) raw += part;
  const send = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const url = new URL(req.url, 'http://local.test');
  if (url.pathname === '/auth/v1/user') {
    return send(200, { id: member, aud: 'authenticated', last_sign_in_at: signInAt });
  }
  if (url.pathname === '/rest/v1/members') return send(200, { id: member, organization_id: org });
  if (url.pathname.startsWith('/rest/v1/rpc/')) {
    calls.push({
      name: url.pathname.split('/').pop(),
      schema: req.headers['content-profile'],
      body: JSON.parse(raw || '{}'),
      contentType: req.headers['content-type'],
    });
    return send(200, {
      success: true,
      action: 'withdraw',
      payout_id: null,
      payout_status: 'pending',
      amount: 250000,
      destination_phone: '0772123456',
    });
  }
  if (url.pathname === '/rest/v1/withdrawal_payouts') return send(200, []);
  return send(404, { message: `unexpected ${req.method} ${url.pathname}` });
});
await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));

const port = 3434;
const origin = `http://127.0.0.1:${port}`;
const log = '/tmp/kunity-csrf-probe.log';
const fd = openSync(log, 'w');
const app = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'dev', '--webpack', '-p', String(port), '-H', '127.0.0.1'], {
  cwd: process.cwd(),
  detached: true,
  stdio: ['ignore', fd, fd],
  env: {
    ...process.env,
    NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${mock.address().port}`,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'stub-anon',
    SUPABASE_SERVICE_ROLE_KEY: 'stub-service',
    CSRF_SECRET: 'test-only-csrf-secret-0123456789abcdef0123456789abcdef',
    NODE_ENV: 'development',
    NEXT_TELEMETRY_DISABLED: '1',
    ENFORCE_REDIS_RATELIMIT: 'false',
  },
});

const session = {
  access_token: 'valid-test-token',
  refresh_token: 'r',
  token_type: 'bearer',
  expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: { id: member, last_sign_in_at: signInAt },
};
const cookie = `sb-127-auth-token=base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`;

async function postTransaction({ body, contentType, originHeader, fetchSite, csrfToken }) {
  return fetch(`${origin}/api/member/transactions`, {
    method: 'POST',
    headers: {
      'Content-Type': contentType,
      ...(originHeader ? { Origin: originHeader } : {}),
      ...(fetchSite ? { 'Sec-Fetch-Site': fetchSite } : {}),
      ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
      Cookie: cookie,
    },
    body,
    redirect: 'manual',
  });
}

try {
  let ready = false;
  for (let i = 0; i < 120; i++) {
    if (app.exitCode != null) throw new Error(`Next exited: ${readFileSync(log, 'utf8')}`);
    try {
      await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(2000) });
      ready = true;
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  assert.ok(ready, 'Next server did not start');

  // The exact browser-compatible attack shape from the assessment: a
  // text/plain form body that happens to be valid JSON. It must not reach the
  // money RPC, and must not even reach Supabase auth.
  const fieldName = `{"action":"withdraw","amount":250000,"accountId":"${account}","payoutPhone":"0772123456","padding":"`;
  const fieldValue = '"}';
  const formBody = `${fieldName}=${fieldValue}\r\n`;
  assert.equal(JSON.parse(formBody).action, 'withdraw');

  const attack = await postTransaction({
    body: formBody,
    contentType: 'text/plain',
    originHeader: 'https://attacker.example',
    fetchSite: 'cross-site',
  });
  const attackBody = await attack.json();
  assert.equal(attack.status, 403, `cross-site form was not refused: ${attack.status} ${JSON.stringify(attackBody)}`);
  assert.equal(attackBody.code, 'CSRF_CROSS_SITE');
  assert.equal(calls.length, 0, 'cross-site form reached the money RPC');

  // Token issuance is also same-origin only.
  const crossSiteToken = await fetch(`${origin}/api/security/csrf`, {
    headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(crossSiteToken.status, 403);

  const tokenRes = await fetch(`${origin}/api/security/csrf`, {
    headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' },
  });
  const tokenBody = await tokenRes.json();
  assert.equal(tokenRes.status, 200, JSON.stringify(tokenBody));
  assert.equal(typeof tokenBody.csrfToken, 'string');
  const csrfToken = tokenBody.csrfToken;

  // A stolen/absent token is not enough when the request is cross-site, and a
  // same-origin JSON POST without the token is still refused.
  const crossSiteJson = await postTransaction({
    body: JSON.stringify({ action: 'withdraw', amount: 250000, accountId: account }),
    contentType: 'application/json',
    originHeader: 'https://attacker.example',
    fetchSite: 'cross-site',
    csrfToken,
  });
  assert.equal(crossSiteJson.status, 403);
  assert.equal((await crossSiteJson.json()).code, 'CSRF_CROSS_SITE');

  const missingToken = await postTransaction({
    body: JSON.stringify({ action: 'withdraw', amount: 250000, accountId: account }),
    contentType: 'application/json',
    originHeader: origin,
    fetchSite: 'same-origin',
  });
  assert.equal(missingToken.status, 403);
  assert.equal((await missingToken.json()).code, 'CSRF_TOKEN_INVALID');

  const wrongContentType = await postTransaction({
    body: JSON.stringify({ action: 'withdraw', amount: 250000, accountId: account }),
    contentType: 'text/plain',
    originHeader: origin,
    fetchSite: 'same-origin',
    csrfToken,
  });
  assert.equal(wrongContentType.status, 403);
  assert.equal((await wrongContentType.json()).code, 'CSRF_CONTENT_TYPE');
  assert.equal(calls.length, 0, 'a rejected request reached the money RPC');

  // Positive control: a genuine same-origin JSON request with the token still
  // reaches the money path with the cookie-derived member and organization.
  const allowed = await postTransaction({
    body: JSON.stringify({
      action: 'withdraw',
      amount: 250000,
      accountId: account,
      payoutPhone: '0772123456',
    }),
    contentType: 'application/json',
    originHeader: origin,
    fetchSite: 'same-origin',
    csrfToken,
  });
  const allowedText = await allowed.text();
  assert.equal(allowed.status, 200, `same-origin request failed: ${allowed.status} ${allowedText}`);
  const moneyCalls = calls.filter((call) => call.name === 'member_withdraw_atomic');
  assert.equal(moneyCalls.length, 1, 'same-origin request did not reach the money RPC exactly once');
  assert.equal(moneyCalls[0].body.p_amount, 250000);
  assert.equal(moneyCalls[0].body.p_destination_phone, '0772123456');
  assert.equal(moneyCalls[0].body.p_member_id, member);
  assert.equal(moneyCalls[0].body.p_organization_id, org);
  assert.equal(moneyCalls[0].schema, 'kunity');

  console.log('PASS: cross-site form, cross-site JSON, missing-token and wrong-content-type requests were refused before the money RPC');
  console.log('PASS: same-origin JSON + server-issued CSRF token reached member_withdraw_atomic once');
  console.log(JSON.stringify({
    rejected: {
      form: attackBody.code,
      crossSiteJson: 'CSRF_CROSS_SITE',
      missingToken: 'CSRF_TOKEN_INVALID',
      wrongContentType: 'CSRF_CONTENT_TYPE',
      rpcCallsAfterRejectedRequests: 0,
    },
    allowed: {
      rpc: moneyCalls[0].name,
      amount: moneyCalls[0].body.p_amount,
      destination: moneyCalls[0].body.p_destination_phone,
    },
  }, null, 2));
} finally {
  try { process.kill(-app.pid, 'SIGKILL'); } catch {}
  closeSync(fd);
  mock.closeAllConnections();
  await new Promise((resolve) => mock.close(resolve));
}