/**
 * Unit tests for lib/activation-sync-rules.ts.
 *
 * Round 5 found two live defects in /api/member/activation-sync:
 *   1. it unlocked accounts for a suspended member (bypassing the A13 fix);
 *   2. it promoted EVERY plan blindly, hitting
 *      member_savings_one_active_per_product and 500-ing.
 *
 * Run: node_modules/.bin/tsx test/activation-sync-tests.mjs
 */
import assert from 'node:assert/strict';
import { syncBlockReason, plansToActivate, accountsToUnlock } from '../lib/activation-sync-rules.ts';

const results = [];
const record = (label, fn) => {
  try { fn(); results.push(true); console.log(`  ✅ PASS  ${label}`); }
  catch (e) { results.push(false); console.log(`  ❌ FAIL  ${label} — ${e.message}`); }
};

const plan = (id, product, status, createdAt = '2026-01-01T00:00:00Z') =>
  ({ id, savings_product_id: product, status, created_at: createdAt });

console.log('\n== 1. A suspended / closed / declined membership must never be activated ==');
record('suspended member is blocked', () => assert.match(syncBlockReason('suspended') ?? '', /suspended/));
record('closed member is blocked', () => assert.match(syncBlockReason('closed') ?? '', /closed/));
record('declined (rejected) member is blocked', () => assert.match(syncBlockReason('rejected') ?? '', /rejected/));
record('status casing does not evade the block', () => assert.match(syncBlockReason('SUSPENDED') ?? '', /suspended/));
record('pending member is allowed through this rule', () => assert.equal(syncBlockReason('pending'), null));
record('active member is allowed through this rule', () => assert.equal(syncBlockReason('active'), null));
record('null status is not treated as blocked', () => assert.equal(syncBlockReason(null), null));

console.log('\n== 2. Plan activation must never violate member_savings_one_active_per_product ==');
record('already-active plan is never re-activated', () => {
  assert.deepEqual(plansToActivate([plan('a', 'P1', 'active')]), []);
});
record('active + frozen duplicate for the SAME product -> touch nothing',
  () => assert.deepEqual(plansToActivate([plan('a', 'P1', 'active'), plan('b', 'P1', 'frozen')]), []));
record('frozen only for a product -> activate it',
  () => assert.deepEqual(plansToActivate([plan('a', 'P1', 'frozen')]), ['a']));
record('two frozen for the same product -> activate exactly ONE (the oldest)',
  () => assert.deepEqual(
    plansToActivate([plan('new', 'P1', 'frozen', '2026-02-01T00:00:00Z'),
                     plan('old', 'P1', 'frozen', '2026-01-01T00:00:00Z')]),
    ['old']));
record('three products, one frozen each -> activate one per product', () => {
  const got = plansToActivate([plan('a', 'P1', 'frozen'), plan('b', 'P2', 'frozen'), plan('c', 'P3', 'frozen')]);
  assert.equal(got.length, 3);
  assert.deepEqual(got.sort(), ['a', 'b', 'c']);
});
record('mixed products, one already active -> only the others are touched', () => {
  const got = plansToActivate([
    plan('a', 'P1', 'active'), plan('b', 'P1', 'frozen'),
    plan('c', 'P2', 'frozen'), plan('d', 'P2', 'frozen', '2025-12-01T00:00:00Z'),
  ]);
  // P1 already has an active row -> untouched. P2 has two frozen -> the oldest (d).
  assert.deepEqual(got, ['d']);
});
record('a NULL product id does not crash and is grouped on its own',
  () => assert.deepEqual(plansToActivate([plan('a', null, 'frozen')]), ['a']));
record('no plans -> nothing to do', () => assert.deepEqual(plansToActivate([]), []));
record('every plan already active -> nothing to do', () => assert.deepEqual(
  plansToActivate([plan('a', 'P1', 'active'), plan('b', 'P2', 'active')]), []));

console.log('\n== 3. The output can actually be applied without a unique violation ==');
record('simulating the DB constraint against the chosen set never collides', () => {
  const product = 'P1';
  const rows = [plan('a', product, 'active'), plan('b', product, 'frozen'), plan('c', product, 'frozen')];
  const chosen = new Set(plansToActivate(rows));
  const after = rows.map((r) => ({ ...r, status: chosen.has(r.id) ? 'active' : r.status }));
  const activeForProduct = after.filter((r) => r.savings_product_id === product && r.status === 'active');
  assert.equal(activeForProduct.length, 1, `would have ${activeForProduct.length} active rows for one product`);
});

console.log('\n== 4. Accounts unlocked must match the money engine exactly ==');
const ap = (id, product, status, accountId) =>
  ({ id, savings_product_id: product, status, created_at: '2026-01-01T00:00:00Z', account_id: accountId });

record('an account with no plan is NOT unlocked', () =>
  assert.deepEqual(accountsToUnlock([], []), []));
record('the account behind a newly activated plan IS unlocked', () =>
  assert.deepEqual(accountsToUnlock([ap('p1', 'P1', 'frozen', 'acc1')], ['p1']), ['acc1']));
record('the account behind an already-active plan stays unlocked', () =>
  assert.deepEqual(accountsToUnlock([ap('p1', 'P1', 'active', 'acc1')], []), ['acc1']));
record('a plan that was NOT activated does not unlock its account', () =>
  assert.deepEqual(accountsToUnlock([ap('p1', 'P1', 'active', 'acc1'), ap('p2', 'P1', 'frozen', 'acc2')], []), ['acc1']));
record('duplicate account ids are de-duplicated', () =>
  assert.deepEqual(accountsToUnlock([ap('p1', 'P1', 'active', 'acc1'), ap('p2', 'P2', 'active', 'acc1')], []), ['acc1']));
record('a plan with no account_id is skipped', () =>
  assert.deepEqual(accountsToUnlock([ap('p1', 'P1', 'active', null)], []), []));

const passed = results.filter(Boolean).length;
console.log(`\nRESULTS: ${passed}/${results.length} passed`);
if (passed === results.length) console.log('ALL ACTIVATION-SYNC CHECKS PASSED');
else process.exit(1);
