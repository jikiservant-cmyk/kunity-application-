// Actual admin route with a local Auth/PostgREST stand-in; no external calls.
import assert from 'node:assert/strict';
import http from 'node:http';
import { NextRequest } from 'next/server';
const org = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const id = '33333333-3333-4333-8333-333333333333';
const calls = [];
const server = http.createServer(async (req, res) => {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : null;
  const url = new URL(req.url, 'http://local.test');
  const send = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
  if (url.pathname === '/auth/v1/user') return send(200, { id: 'admin-id', email: 'admin@example.test' });
  if (url.pathname === '/rest/v1/admin_profiles') return send(200, { id: 'admin-id', role: 'sacco_admin', tenant_id: org });
  if (url.pathname === '/rest/v1/savings_products' && req.method === 'POST') {
    calls.push({ method: req.method, params: Object.fromEntries(url.searchParams), body });
    return send(201, { id, ...body });
  }
  if (url.pathname === '/rest/v1/loan_products') {
    calls.push({ method: req.method, params: Object.fromEntries(url.searchParams), body });
    if (req.method === 'POST') return send(201, { id, ...body, is_active: true });
    if (req.method === 'PATCH') return send(200, { id, ...body });
  }
  if (url.pathname === '/rest/v1/profiles') return send(200, null);
  if (url.pathname === '/rest/v1/audit_events') return send(201, {});
  return send(404, { message: 'not found' });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${server.address().port}`;
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
try {
  const mod = await import('../app/api/admin/products/route.ts');
  const POST = mod.POST || mod.default?.POST;
  const call = async (body) => {
    const req = new NextRequest('http://localhost/api/admin/products', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'test-token', ...body }) });
    const res = await POST(req); return { status: res.status, body: await res.json() };
  };
  const base = { action: 'create_loan', organizationId: other, name: 'Community loan', interestRate: 10, minAmount: 100, maxAmount: 1000 };
  let result = await call(base);
  assert.equal(result.status, 400); assert.match(result.body.error, /term/i); assert.equal(calls.length, 0);
  result = await call({ ...base, termMonths: 6 });
  assert.equal(result.status, 200); assert.equal(calls[0].body.term_months, 6);
  assert.equal(calls[0].body.organization_id, org, 'SACCO admin cannot select another organization');
  result = await call({ action: 'set_loan_term', organizationId: other, productId: id, termMonths: 0 });
  assert.equal(result.status, 400); assert.equal(calls.length, 1);
  result = await call({ action: 'set_loan_term', organizationId: other, productId: id, termMonths: 12 });
  assert.equal(result.status, 200); assert.deepEqual(calls[1].body, { term_months: 12 });
  assert.equal(calls[1].params.organization_id, `eq.${org}`);
  const savings = { action: 'create_savings', organizationId: other, name: 'Monthly savings', interestRate: 5, depositFrequency: 'monthly' };
  result = await call(savings);
  assert.equal(result.status, 400); assert.match(result.body.error, /contribution/i); assert.equal(calls.length, 2);
  result = await call({ ...savings, contributionAmount: 2000 });
  assert.equal(result.status, 200); assert.equal(calls[2].body.deposit_frequency, 'monthly');
  assert.equal(calls[2].body.contribution_amount, 2000);
  assert.equal(calls[2].body.organization_id, org, 'savings plan remains tenant-scoped');
  console.log('PASS: admin route validates loan and savings terms and scopes writes to the admin SACCO');
} finally { await new Promise(resolve => server.close(resolve)); }
