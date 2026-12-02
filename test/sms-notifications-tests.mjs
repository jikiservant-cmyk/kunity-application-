/**
 * Regression checks for member SMS (welcome on join, receipts on payment).
 * Run: node test/sms-notifications-tests.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { LOW_SMS_BALANCE_CREDITS } from '../lib/sms-alerts.ts';
import { validateTemplatePlaceholders, SMS_EVENTS } from '../lib/sms-templates.ts';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`  ok - ${name}`); };

console.log('member SMS regression checks');

check('welcome SMS is sent only by the request that created the member row', () => {
  const s = read('app/api/auth/profile/route.ts');
  assert.match(s, /const createdHere = !insertErr;/);
  assert.match(s, /if \(phone && createdHere\) \{/);
});

check('welcome SMS carries a deduplication id', () => {
  const s = read('app/api/auth/profile/route.ts');
  // The key must be `welcome-<id>`. Assert the PROPERTY, not a local variable
  // name: the id has to come from the verified session, because a client-supplied
  // id would let two callers be deduplicated as one (or one as many).
  assert.match(s, /idempotencyKey: `welcome-\$\{[A-Za-z0-9_.]+\}`/, 'welcome SMS key must be welcome-<id>');
  assert.match(s, /const authenticatedUserId = authUser\.id;/, 'the id must be the verified session user');
  // ...and the welcome function must receive exactly that value.
  assert.match(s, /memberId: authenticatedUserId,/, 'welcome SMS must be keyed by the authenticated user id');
});

check('webhook and polling recovery share the newly-settled payment receipt', () => {
  for (const f of ['app/api/webhooks/najiki/route.ts', 'app/api/payments/[intentId]/route.ts']) {
    assert.match(read(f), /notifySettledPayment/);
  }
  const s = read('lib/money-notifications.ts');
  assert.match(s, /idempotencyKey: `deposit-sms-\$\{reference\}`/);
  assert.match(s, /Success recorded\. Journal entries created\./);
  assert.match(s, /account_activation/);
  assert.match(s, /membership activation fee of UGX/);
  assert.match(s, /ACTIVATION_RECEIPT/);
});

check('withdrawal receipt describes a pending payout rather than completed mobile-money payment', () => {
  const s = read('lib/money-notifications.ts');
  assert.match(s, /WITHDRAWAL_REQUESTED/);
  assert.match(s, /Mobile money payout is pending/);
});

check('ACTIVATION_RECEIPT is a known event with its own placeholders', () => {
  assert.ok(SMS_EVENTS.ACTIVATION_RECEIPT);
  const ok = 'Dear {{first_name}}, fee of UGX {{amount}}. TxRef: {{tx_ref}}.';
  assert.deepEqual(validateTemplatePlaceholders('ACTIVATION_RECEIPT', ok), []);
  assert.deepEqual(validateTemplatePlaceholders('ACTIVATION_RECEIPT', '{{payment_type}}'), ['{{payment_type}}']);
});

check('failed-send ledger rows store the normalised phone, not the raw input', () => {
  const s = read('lib/sms.ts');
  assert.doesNotMatch(s, /phone_number: recipientPhone,/);
  assert.match(s, /phone_number: cleanPhone,/);
});

check('welcome SMS no longer claims "pending verification"', () => {
  const s = read('app/api/auth/profile/route.ts');
  assert.doesNotMatch(s, /pending verification/);
  assert.match(s, /membership application has been received/);
});

check('accepted SMS requests are logged as queued in the Kunity dispatch log', () => {
  const s = read('lib/sms.ts');
  assert.match(s, /status: 'queued'/);
  assert.match(s, /sms_dispatch_log/);
  assert.match(s, /Queued-message log insert failed/);
});

check('LivePay webhook is disabled (410) and its provider file is removed', () => {
  const s = read('app/api/webhooks/livepay/route.ts');
  assert.match(s, /status: 410/);
  assert.doesNotMatch(s, /inngest|sms\/dispatch|process_livepay/);
  assert.equal(existsSync(new URL('../lib/payments/live-pay-provider.ts', import.meta.url)), false);
});

check('admin dashboard reports low SMS balance and shows a warning', () => {
  assert.match(read('app/api/admin/data/route.ts'), /smsLowBalance: walletBalance < smsRate \* LOW_SMS_BALANCE_CREDITS/);
  assert.equal(LOW_SMS_BALANCE_CREDITS, 50);
  // The console reads the flag from the API and forwards it to the overview panel,
  // which renders the announced (role="alert") low-balance notice.
  assert.match(read('app/admin/AdminConsole.tsx'), /setSmsLowBalance\(!!data\.smsLowBalance\)/);
  assert.match(read('app/admin/AdminConsole.tsx'), /smsLowBalance=\{smsLowBalance\}/);
  const overview = read('app/admin/AdminOverview.tsx');
  assert.match(overview, /smsLowBalance &&/);
  assert.match(overview, /role="alert"[\s\S]{0,200}(SMS|sms)[\s\S]{0,80}(running low|balance)/);
});

console.log(`\n${passed} checks passed`);
