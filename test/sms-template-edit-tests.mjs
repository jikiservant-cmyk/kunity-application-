// Exercises template API with a local Auth/PostgREST stand-in, no real SMS or database.
import assert from 'node:assert/strict';
import http from 'node:http';
const org = '11111111-1111-4111-8111-111111111111';
let existing = { id: 'template-id', event_code: 'SAVINGS_REMINDER', body: 'old', is_active: false };
const writes = [];
const server = http.createServer(async (req, res) => {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const url = new URL(req.url, 'http://local.test');
  const send = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
  if (url.pathname === '/auth/v1/user') return send(200, { id: 'admin-id' });
  if (url.pathname === '/rest/v1/admin_profiles') return send(200, { tenant_id: org, role: 'sacco_admin' });
  if (url.pathname === '/rest/v1/sms_templates') {
    if (req.method === 'GET') return send(200, existing ? { id: existing.id } : null);
    const body = JSON.parse(raw); writes.push({ method: req.method, body, query: Object.fromEntries(url.searchParams) });
    existing = { ...(existing || { id: 'new-id' }), ...body };
    return send(200, existing);
  }
  if (url.pathname === '/rest/v1/audit_events') return send(201, {});
  if (url.pathname === '/rest/v1/profiles') return send(200, null);
  return send(404, { message: 'not found' });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${server.address().port}`;
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
try {
  const mod = await import('../app/api/admin/sms/templates/route.ts');
  const POST = mod.POST || mod.default?.POST;
  const save = async body => POST(new Request('http://localhost/api/admin/sms/templates', {
    method: 'POST', headers: { authorization: 'Bearer token', 'content-type': 'application/json' }, body: JSON.stringify(body),
  }));
  let res = await save({ event_type: 'SAVINGS_REMINDER', template_text: 'Hello {{first_name}}' });
  assert.equal(res.status, 200); assert.equal(writes[0].method, 'PATCH'); assert.equal(existing.is_active, false);
  assert.equal(writes[0].query.tenant_id, `eq.${org}`); assert.ok(!Object.hasOwn(writes[0].body, 'is_active'));
  existing = null;
  res = await save({ event_type: 'SAVINGS_REMINDER', template_text: 'Hello {{first_name}}' });
  assert.equal(res.status, 200); assert.equal(existing.is_active, false);
  res = await save({ event_type: 'LOAN_APPROVED', template_text: 'Due {{due_date}}' });
  assert.equal(res.status, 400); assert.equal(writes.length, 2);
  console.log('PASS: editing disabled template preserves state; new savings reminder defaults off; invalid placeholder rejected');
} finally { await new Promise(resolve => server.close(resolve)); }
