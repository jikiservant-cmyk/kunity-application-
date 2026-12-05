/**
 * End-to-end check of lib/sms.ts sendSms(): every dispatch outcome must leave a row in
 * kunity.sms_dispatch_log. A local stand-in serves the Supabase REST/RPC endpoints and the
 * NaJiki gateway, so the real sendSms code runs and every write it makes is captured.
 *
 * Run: node_modules/.bin/tsx test/sms-recording-e2e-tests.mjs
 */
import assert from 'node:assert/strict';
import http from 'node:http';

const state = {
  balance: 5000,
  najikiMode: 'ok',      // ok | client_error | server_error
  inserts: [],           // sms_messages rows written
  debits: [],            // debit_sms_wallet calls
  refunds: [],           // refund_sms_wallet calls
  najikiRequests: [],    // what NaJiki received
  template: null,
  paymentType: 'deposit',
  tenantCode: 'sacco-a', // '' simulates a SACCO with no NaJiki tenant mapping
};

const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const c of req) raw += c;
  const body = raw ? JSON.parse(raw) : null;
  const url = new URL(req.url, 'http://x');
  const wantsObject = String(req.headers.accept || '').includes('pgrst.object');
  const json = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };

  // NaJiki gateway
  if (req.method === 'POST' && url.pathname === '/api/messaging/send') {
    assert.equal(req.headers.authorization, 'Bearer najiki-key');
    state.najikiRequests.push({ headers: req.headers, body });
    if (state.najikiMode === 'client_error') return json(400, { error: 'bad number' });
    if (state.najikiMode === 'conflict') return json(409, { error: 'idempotency conflict' });
    if (state.najikiMode === 'rate_limit') return json(429, { error: 'rate limited' });
    if (state.najikiMode === 'server_error') return json(502, { error: 'gateway down' });
    if (state.najikiMode === 'ok_no_id') return json(200, { success: true });
    if (state.najikiMode === 'ok_sms_id') return json(200, { success: true, smsId: 'sms-provider-123' });
    return json(200, { success: true, messageId: 'NJ-TEST-1' });
  }

  // Supabase REST
  // NaJiki tenant-code resolution (lib/payments/tenant-code.ts) reads only
  // public.tenants. The org_settings/organizations handlers remain for other
  // code under test; they must never be used as tenant-code fallbacks.
  if (url.pathname === '/rest/v1/org_settings') {
    return json(200, wantsObject ? null : []);
  }
  if (url.pathname === '/rest/v1/organizations') {
    return json(200, wantsObject ? null : []);
  }
  if (url.pathname === '/rest/v1/tenants') {
    const sel = url.searchParams.get('select');
    if (sel === 'application_id') return json(200, wantsObject ? { application_id: 'app-1' } : [{ application_id: 'app-1' }]);
    if (sel === 'code') return json(200, wantsObject ? { code: 'sacco-a' } : [{ code: 'sacco-a' }]);
    if (sel === 'code,is_active') {
      if (!state.tenantCode) return json(200, wantsObject ? null : []);
      return json(200, wantsObject ? { code: state.tenantCode, is_active: true } : [{ code: state.tenantCode, is_active: true }]);
    }
    if (sel === 'id,application_id') return json(200, [{ id: 't-1' }]);
  }
  if (req.method === 'GET' && url.pathname === '/rest/v1/payment_requests') {
    return json(200, { amount: 2000, payment_type: state.paymentType, internal_reference: 'TEST', organization_id: 't-1', member_id: 'm-1', members: { first_name: 'Amina', phone: '0772123456' } });
  }
  if (req.method === 'GET' && url.pathname === '/rest/v1/sms_templates') {
    assert.match(url.searchParams.get('event_code'), /^eq\./);
    assert.equal(url.searchParams.get('is_active'), 'eq.true');
    assert.equal(url.searchParams.has('or'), false);
    return json(200, wantsObject ? state.template : (state.template ? [state.template] : []));
  }
  if (req.method === 'GET' && url.pathname === '/rest/v1/wallets') {
    const row = { id: 'wallet-1', tenant_id: 't-1', balance: state.balance, sms_rate: 50 };
    return json(200, wantsObject ? row : [row]);
  }
  if (req.method === 'POST' && url.pathname === '/rest/v1/rpc/debit_sms_wallet') {
    state.debits.push(body);
    state.balance -= body.p_amount;
    return json(200, { balance: state.balance });
  }
  if (req.method === 'POST' && url.pathname === '/rest/v1/rpc/refund_sms_wallet') {
    state.refunds.push(body);
    state.balance += body.p_amount;
    return json(200, { balance: state.balance });
  }
  if (req.method === 'POST' && url.pathname === '/rest/v1/sms_dispatch_log') {
    assert.equal(req.headers['content-profile'], 'kunity');
    state.inserts.push(body);
    return json(201, {});
  }
  if (req.method === 'PATCH' && url.pathname === '/rest/v1/wallet_transactions') {
    state.smsLinks = state.smsLinks || [];
    state.smsLinks.push(body);
    return json(204, {});
  }
  return json(404, { error: `unexpected ${req.method} ${url.pathname}` });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;
process.env.NEXT_PUBLIC_SUPABASE_URL = base;
process.env.SUPABASE_SERVICE_ROLE_KEY = 'svc-test';
process.env.NAJIKI_API_URL = `${base}/`;
process.env.NAJIKI_API_KEY = 'najiki-key';

const { sendSms } = await import('../lib/sms.ts');

const send = (message = 'Hello test') => sendSms({
  tenantId: 't-1',
  recipientPhone: '0772123456',
  message,
  eventType: 'WELCOME',
});
const last = () => state.inserts[state.inserts.length - 1];

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok - ${name}`); };

console.log('sms recording end-to-end checks');

await check('successful send: debit, dispatch, and a "queued" row with the provider id', async () => {
  state.inserts = []; state.debits = []; state.balance = 5000; state.najikiMode = 'ok';
  const r = await send();
  assert.equal(r.success, true, r.error);
  assert.equal(state.debits.length, 1);
  assert.equal(state.debits[0].p_amount, 50);
  assert.equal(state.inserts.length, 1, 'exactly one row recorded');
  const row = last();
  assert.equal(row.tenant_id, 't-1');
  assert.equal(row.application_id, 'app-1');
  assert.equal(row.phone_number, '+256772123456');
  assert.equal(row.compiled_message, 'Hello test');
  assert.equal(row.cost, 50);
  assert.equal(row.status, 'queued');
  assert.equal(row.event_code, 'WELCOME');
  assert.equal(row.transaction_type, 'debit');
  assert.equal(row.provider_message_id, 'NJ-TEST-1');
});

await check('successful send without a provider id still records a unique "queued" row', async () => {
  state.inserts = []; state.balance = 5000;
  state.najikiMode = 'ok_no_id';
  const r = await send();
  state.najikiMode = 'ok';
  assert.equal(r.success, true, r.error);
  assert.equal(last().status, 'queued');
  assert.match(last().provider_message_id, /^sent_[0-9a-f-]{36}$/);
});

await check('NaJiki smsId is retained on the dispatch row and debit link', async () => {
  state.inserts = []; state.smsLinks = []; state.balance = 5000;
  state.najikiMode = 'ok_sms_id';
  const r = await send();
  state.najikiMode = 'ok';
  assert.equal(r.success, true, r.error);
  assert.equal(last().provider_message_id, 'sms-provider-123');
  assert.equal(state.smsLinks.at(-1).description, 'najiki_sms:sms-provider-123');
});

await check('NaJiki 4xx: debit refunded and a "failed_refunded" row recorded', async () => {
  state.inserts = []; state.debits = []; state.refunds = []; state.balance = 5000; state.najikiMode = 'client_error';
  const r = await send();
  assert.equal(r.success, false);
  assert.equal(state.refunds.length, 1);
  assert.match(state.refunds[0].p_debit_reference, /^debit_[0-9a-f-]{36}$/);
  assert.equal(state.balance, 5000, 'balance restored');
  assert.equal(last().status, 'failed_refunded');
  assert.equal(last().phone_number, '+256772123456');
});

await check('NaJiki 5xx: no refund (provider may still deliver), "failed_no_refund" row recorded', async () => {
  state.inserts = []; state.refunds = []; state.balance = 5000; state.najikiMode = 'server_error';
  const r = await send();
  assert.equal(r.success, false);
  assert.equal(state.refunds.length, 0);
  assert.equal(last().status, 'failed_no_refund');
});

await check('409 and 429 remain ambiguous and are not automatically refunded', async () => {
  for (const mode of ['conflict', 'rate_limit']) {
    state.balance = 5000; state.refunds = []; state.najikiMode = mode;
    const result = await send();
    assert.equal(result.success, false);
    assert.equal(state.refunds.length, 0, `${mode} must not refund automatically`);
  }
});

await check('empty wallet: nothing is dispatched and a "failed" row is recorded', async () => {
  state.inserts = []; state.debits = []; state.balance = 0; state.najikiMode = 'ok';
  const r = await send();
  assert.equal(r.success, false);
  assert.match(r.error, /Insufficient funds/);
  assert.equal(state.debits.length, 0);
  assert.equal(last().status, 'failed');
});

await check('NaJiki contract: idempotency key in header and body, no sender override', async () => {
  state.najikiRequests = []; state.balance = 5000; state.najikiMode = 'ok';
  const r = await sendSms({
    tenantId: 't-1', recipientPhone: '0772123456', message: 'Contract check',
    eventType: 'WELCOME', idempotencyKey: 'welcome-contract-key-1',
  });
  assert.equal(r.success, true, r.error);
  const req = state.najikiRequests.at(-1);
  assert.equal(req.headers['idempotency-key'], 'welcome-contract-key-1');
  assert.equal(req.body.idempotencyKey, 'welcome-contract-key-1');
  assert.equal('from' in req.body, false, 'sender must not be overridden with the application code');
  assert.equal(req.body.to, '+256772123456');
});

await check('active tenant event template is used with substituted values', async () => {
  state.najikiMode = 'ok'; state.balance = 5000; state.najikiRequests = [];
  state.template = { body: 'Welcome {{first_name}}', is_active: true };
  const result = await sendSms({ tenantId: 't-1', recipientPhone: '0772123456', message: 'fallback', eventType: 'WELCOME', templateData: { first_name: 'Amina' }, idempotencyKey: 'welcome-template-test' });
  state.template = null;
  assert.equal(result.success, true);
  assert.equal(state.najikiRequests.at(-1).body.message, 'Welcome Amina');
});

await check('unresolvable NaJiki tenant: refused BEFORE any debit (no silent charge)', async () => {
  state.inserts = []; state.debits = []; state.refunds = []; state.najikiRequests = []; state.balance = 5000; state.najikiMode = 'ok';
  state.tenantCode = '';   // the SACCO has no NaJiki tenant mapping
  const r = await send();
  state.tenantCode = 'sacco-a';
  assert.equal(r.success, false);
  assert.match(r.error, /Gateway configuration missing/);
  // The whole point: the wallet must not be touched when nothing can be sent.
  assert.equal(state.debits.length, 0, 'no debit may occur when dispatch is impossible');
  assert.equal(state.balance, 5000, 'balance untouched');
  assert.equal(state.najikiRequests.length, 0, 'nothing dispatched');
});

await check('settlement receipt uses net savings credit and sends activation receipt', async () => {
  const { createClient } = await import('@supabase/supabase-js');
  const { notifySettledPayment } = await import('../lib/money-notifications.ts');
  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  state.najikiMode = 'ok'; state.balance = 5000; state.najikiRequests = []; state.template = null;
  state.paymentType = 'deposit';
  await notifySettledPayment(db, { message: 'Success recorded. Journal entries created.', payment_request_id: 'p1', net_amount: 1900 }, 'TEST-DEPOSIT');
  assert.match(state.najikiRequests.at(-1).body.message, /1,900/);
  assert.doesNotMatch(state.najikiRequests.at(-1).body.message, /2,000/);
  const before = state.najikiRequests.length;
  await notifySettledPayment(db, { message: 'Success recorded. Journal entries created.', payment_request_id: 'p2' }, 'NO-NET');
  assert.equal(state.najikiRequests.length, before, 'missing net cannot claim credited amount');
  state.paymentType = 'loan_repayment';
  await notifySettledPayment(db, { message: 'Success recorded. Journal entries created.', payment_request_id: 'p3', net_amount: 1900, loan_id: null }, 'HELD');
  assert.equal(state.najikiRequests.length, before, 'unallocated repayment cannot claim loan was paid');
  state.paymentType = 'account_activation';
  await notifySettledPayment(db, { message: 'Account activation successful', payment_request_id: 'p4', net_amount: 1900 }, 'ACT');
  assert.equal(state.najikiRequests.at(-1).body.eventType, 'ACTIVATION_RECEIPT');
  assert.equal(state.najikiRequests.length, before + 1);
});

server.close();
console.log(`\n${passed} checks passed`);
