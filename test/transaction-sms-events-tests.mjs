/**
 * Transaction SMS event matrix against the real notification/send code.
 *
 * A local Supabase/NaJiki stand-in captures each provider request, wallet debit
 * and dispatch-log row. No real SMS, database write, or network call is made.
 *
 * Run: node test/transaction-sms-events-tests.mjs
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { register } from 'node:module';
import { createClient } from '@supabase/supabase-js';

register(new URL('./lib/ts-resolve-hooks.mjs', import.meta.url));

const sent = [];
const debits = [];
const logs = [];
const orgId = '11111111-1111-4111-8111-111111111111';
const memberId = '22222222-2222-4222-8222-222222222222';
let paymentType = 'deposit';

const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : null;
  const url = new URL(req.url || '/', 'http://local');
  const json = (status, value) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(value));
  };

  if (req.method === 'POST' && url.pathname === '/api/messaging/send') {
    sent.push(body);
    return json(200, { success: true, messageId: `provider-${sent.length}`, smsId: `sms-${sent.length}` });
  }
  if (url.pathname === '/rest/v1/org_settings' || url.pathname === '/rest/v1/organizations') {
    return json(200, null);
  }
  if (url.pathname === '/rest/v1/tenants') {
    const select = url.searchParams.get('select') || '';
    if (select.includes('application_id')) return json(200, { application_id: 'app-1', code: 'sacco-a', is_active: true });
    return json(200, { id: orgId, code: 'sacco-a', is_active: true });
  }
  if (url.pathname === '/rest/v1/members') {
    return json(200, { phone: '0772123456', first_name: 'Amina' });
  }
  if (url.pathname === '/rest/v1/payment_requests') {
    return json(200, {
      amount: 5000,
      payment_type: paymentType,
      internal_reference: 'DEP-1',
      organization_id: orgId,
      member_id: memberId,
      members: { first_name: 'Amina', phone: '0772123456' },
    });
  }
  if (url.pathname === '/rest/v1/sms_templates') return json(200, null);
  if (url.pathname === '/rest/v1/wallets') {
    return json(200, { id: 'wallet-1', tenant_id: orgId, balance: 100000, sms_rate: 50 });
  }
  if (url.pathname === '/rest/v1/rpc/debit_sms_wallet') {
    debits.push(body);
    return json(200, { balance: 100000 - Number(body.p_amount || 0) });
  }
  if (url.pathname === '/rest/v1/wallet_transactions') return json(204, {});
  if (url.pathname === '/rest/v1/sms_dispatch_log') {
    if (body) logs.push(body);
    return json(201, {});
  }
  return json(404, { error: `unexpected ${req.method} ${url.pathname}` });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${port}`;
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-key';
process.env.NAJIKI_API_URL = `http://127.0.0.1:${port}`;
process.env.NAJIKI_API_KEY = 'najiki-key';
process.env.NAJIKI_APPLICATION_CODE = 'sacco';

const notifications = await import('../lib/money-notifications.ts');
const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

let passed = 0;
const check = (name, fn) => {
  fn();
  passed++;
  console.log(`  ok - ${name}`);
};
const expectEvent = (name, event) => {
  const row = sent.at(-1);
  check(name, () => assert.equal(row?.eventType, event));
};

console.log('transaction SMS event checks');

await notifications.notifyMoneyMovement({
  action: 'withdraw', organizationId: orgId, memberId, source: 'transaction-sms-test',
  result: { success: true, amount: 5000, new_balance: 4500, journal_entry_id: 'journal-1' },
});
expectEvent('withdrawal request -> WITHDRAWAL_REQUESTED', 'WITHDRAWAL_REQUESTED');
check('withdrawal says payout is pending', () => assert.match(sent.at(-1).message, /pending/));

let mark = sent.length;
await notifications.notifyMoneyMovement({
  action: 'withdraw', organizationId: orgId, memberId, source: 'transaction-sms-test',
  result: { success: true, replayed: true, amount: 5000, new_balance: 4500, journal_entry_id: 'journal-1' },
});
check('replayed withdrawal sends nothing', () => assert.equal(sent.length, mark));

mark = sent.length;
await notifications.notifyMoneyMovement({
  action: 'withdraw', organizationId: orgId, memberId, source: 'transaction-sms-test',
  result: { success: false, amount: 5000 },
});
check('failed money movement sends nothing', () => assert.equal(sent.length, mark));

await notifications.notifyMoneyMovement({
  action: 'loan', organizationId: orgId, memberId, source: 'transaction-sms-test',
  result: { success: true, principal: 20000, loan_id: 'loan-1' },
});
expectEvent('loan application -> LOAN_APPLICATION', 'LOAN_APPLICATION');

await notifications.notifyMoneyMovement({
  action: 'repay', organizationId: orgId, memberId, source: 'transaction-sms-test',
  result: {
    success: true, amount: 1000, principal_paid: 800, interest_paid: 200,
    new_balance: 5000, journal_entry_id: 'journal-2',
  },
});
expectEvent('wallet loan repayment -> REPAYMENT_RECEIPT', 'REPAYMENT_RECEIPT');

await notifications.notifyMoneyMovement({
  action: 'repay', organizationId: orgId, memberId, source: 'transaction-sms-test',
  result: {
    success: true, amount: 1000, principal_paid: 800, interest_paid: 200,
    new_balance: 0, loan_completed: true, journal_entry_id: 'journal-3',
  },
});
expectEvent('final repayment -> LOAN_COMPLETED', 'LOAN_COMPLETED');

for (const decision of ['approved', 'disbursed', 'rejected']) {
  await notifications.notifyLoanDecision({
    decision,
    organizationId: orgId,
    memberId,
    loanId: `loan-${decision}`,
    principal: 20000,
    reason: 'policy',
  });
  const expected = decision === 'approved' ? 'LOAN_APPROVED' : decision === 'disbursed' ? 'LOAN_DISBURSED' : 'LOAN_REJECTED';
  expectEvent(`loan ${decision} -> ${expected}`, expected);
}

await notifications.notifySettledPayment(db, {
  message: 'Success recorded. Journal entries created.',
  payment_request_id: 'pay-1',
  net_amount: 4900,
}, 'DEP-1');
expectEvent('savings deposit -> DEPOSIT_ALERT', 'DEPOSIT_ALERT');
check('deposit uses net credited amount', () => assert.match(sent.at(-1).message, /4,900/));

paymentType = 'account_activation';
await notifications.notifySettledPayment(db, {
  message: 'Account activation successful',
  payment_request_id: 'pay-2',
  net_amount: 10000,
}, 'ACT-1');
expectEvent('account activation -> ACTIVATION_RECEIPT', 'ACTIVATION_RECEIPT');
paymentType = 'deposit';

await notifications.notifyOverdueInstallments(db, [{
  installment_id: 'inst-1', loan_id: 'loan-1', organization_id: orgId, member_id: memberId,
  due_date: '2026-12-01', total_due: 5000, paid_total: 1000, days_overdue: 4,
  this_status: 'overdue', reminder_kind: 'overdue',
}, {
  installment_id: 'inst-2', loan_id: 'loan-1', organization_id: orgId, member_id: memberId,
  due_date: '2026-12-10', total_due: 5000, paid_total: 0, days_overdue: 0,
  this_status: 'pending', reminder_kind: 'due_soon',
}]);
check('overdue and due-soon reminders both dispatch', () => {
  const events = sent.slice(-2).map((row) => row.eventType);
  assert.ok(events.includes('LOAN_OVERDUE'));
  assert.ok(events.includes('LOAN_DUE_SOON'));
});

check('each provider message was billed and logged once', () => {
  assert.equal(debits.length, sent.length);
  assert.equal(logs.length, sent.length);
});

server.close();
console.log(`\n${passed} checks passed; ${sent.length} provider messages captured`);