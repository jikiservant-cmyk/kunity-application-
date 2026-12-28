/**
 * The dedicated reminder route must use the same fail-closed scheduler auth as
 * payouts and the combined tick. Supabase is stubbed; the route, URL verifier,
 * and QStash Receiver are real.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { register } from 'node:module';

const SECRET = 'reminder-bearer-secret';
const KEY = 'reminder-signing-key';
const BASE = 'https://app.example.com';
process.env.CRON_SECRET = SECRET;
process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'stub-service-role-key';
process.env.APP_BASE_URL = BASE;
process.env.QSTASH_CURRENT_SIGNING_KEY = KEY;
delete process.env.QSTASH_NEXT_SIGNING_KEY;
delete process.env.QSTASH_VERIFY;

const state = { rpcCalls: [] };
const fake = {
  schema() { return fake; },
  rpc(name, args) {
    state.rpcCalls.push({ name, args });
    return Promise.resolve({ data: [], error: null });
  },
};
globalThis.__FAKE_SUPABASE_CLIENT__ = fake;

const ROOT_DIR = new URL('../', import.meta.url);
const REPO_ROOT = fileURLToPath(ROOT_DIR);
const stubUrl = new URL('test/lib/__stub-supabase.mjs', ROOT_DIR).href;
const nextServerUrl = new URL('node_modules/next/server.js', ROOT_DIR).href;
register(
  'data:text/javascript,' +
    encodeURIComponent(`
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL as pfu } from 'node:url';
const ROOT = ${JSON.stringify(REPO_ROOT)};
export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@supabase/supabase-js') return { url: ${JSON.stringify(stubUrl)}, shortCircuit: true };
  if (specifier === 'next/server') return { url: ${JSON.stringify(nextServerUrl)}, shortCircuit: true };
  const base = specifier.startsWith('@/')
    ? ROOT + specifier.slice(2)
    : (context.parentURL && context.parentURL.startsWith('file:') &&
       (specifier.startsWith('./') || specifier.startsWith('../')))
      ? fileURLToPath(new URL(specifier, context.parentURL)) : null;
  if (base && !/\\.[cm]?[jt]sx?$/.test(base)) {
    for (const ext of ['.ts', '.tsx', '/index.ts']) {
      if (existsSync(base + ext)) return { url: pfu(base + ext).href, shortCircuit: true };
    }
  }
  if (base && existsSync(base)) return { url: pfu(base).href, shortCircuit: true };
  return nextResolve(specifier, context);
}
export async function load(url, context, nextLoad) {
  if (url.endsWith('/node_modules/next/server.js')) {
    const r = await nextLoad(url, context);
    return { ...r, format: 'commonjs' };
  }
  return nextLoad(url, context);
}`),
  import.meta.url
);

const { GET, POST } = await import('../app/api/cron/loan-reminders/route.ts');

function request({ bearer, signature, body = '', query = '' } = {}) {
  const url = new URL(`/api/cron/loan-reminders${query}`, BASE);
  return {
    headers: {
      get(key) {
        const k = String(key).toLowerCase();
        if (k === 'authorization') return bearer ? `Bearer ${bearer}` : null;
        if (k === 'upstash-signature') return signature ?? null;
        return null;
      },
    },
    nextUrl: {
      pathname: url.pathname,
      search: url.search,
      searchParams: url.searchParams,
    },
    text: async () => body,
  };
}

function signature({ url, body = '', key = KEY }) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg: 'HS256', typ: 'JWT' });
  const now = Math.floor(Date.now() / 1000);
  const payload = encode({
    iss: 'Upstash', sub: url, exp: now + 300, nbf: now - 5,
    body: crypto.createHash('sha256').update(body).digest('base64url'),
  });
  const sig = crypto.createHmac('sha256', key).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

let passed = 0;
const check = async (name, fn) => {
  try {
    await fn();
    passed++;
    console.log(`  ok - ${name}`);
  } catch (error) {
    console.error(`  FAIL - ${name}: ${error.message}`);
    throw error;
  }
};
const reset = () => { state.rpcCalls = []; };

console.log('cron loan-reminders authentication');

await check('an unauthenticated request cannot start the sweep', async () => {
  reset();
  const response = await GET(request());
  assert.equal(response.status, 401);
  assert.equal(state.rpcCalls.length, 0);
});

await check('transition mode accepts the legacy bearer and reports it', async () => {
  reset();
  const response = await GET(request({ bearer: SECRET }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).authenticated_via, 'bearer');
  assert.equal(state.rpcCalls.length, 1);
});

await check('strict mode rejects a bearer-only request', async () => {
  reset();
  process.env.QSTASH_VERIFY = 'require';
  try {
    const response = await GET(request({ bearer: SECRET }));
    assert.equal(response.status, 401);
    assert.equal(state.rpcCalls.length, 0);
  } finally {
    delete process.env.QSTASH_VERIFY;
  }
});

await check('a genuine QStash signature verifies the raw body and query string', async () => {
  reset();
  const body = '{"scheduler":true}';
  const query = '?organizationId=org-1';
  const url = `${BASE}/api/cron/loan-reminders${query}`;
  const response = await POST(request({ signature: signature({ url, body }), body, query }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).authenticated_via, 'qstash');
  assert.equal(state.rpcCalls[0].args.p_organization_id, 'org-1');
});

await check('a forged signature without a bearer is refused', async () => {
  reset();
  const response = await GET(request({ signature: signature({ url: `${BASE}/api/cron/loan-reminders`, key: 'attacker' }) }));
  assert.equal(response.status, 401);
  assert.equal(state.rpcCalls.length, 0);
});

console.log(`\n${passed} checks passed`);
