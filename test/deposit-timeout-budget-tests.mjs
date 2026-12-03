/**
 * The reconciler must fit inside the cron route's budget.
 *
 * WHY THIS FILE EXISTS
 *
 *   /api/cron/tick declares `maxDuration = 60`. The deposit stage runs once per
 *   organisation and, for each, makes up to `batch` provider calls that each
 *   carry a timeout. The worst case is therefore:
 *
 *       organisations x batch x timeout
 *
 *   The first version used 15 s per call with a batch of 5 while the whole route
 *   had 60 s. One organisation could consume 75 s of the budget on its own, and a
 *   tick killed at the platform limit loses the stages behind it — including
 *   payouts. Nothing in the code said so, so nothing stopped it.
 *
 *   These checks are arithmetic on exported constants, deliberately: they fail at
 *   review time when someone raises a batch size or a timeout, long before a
 *   killed tick takes a payout down with it.
 */
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readFileSync } from 'node:fs';

register(new URL('./lib/ts-resolve-hooks.mjs', import.meta.url));

const { DEPOSIT_PROVIDER_TIMEOUT_MS, DEPOSIT_RECONCILE_AFTER_MS, DEPOSIT_TOUCHED_RECENTLY_MS } =
  await import('../lib/payments/deposit-reconciler.ts');

let passed = 0;
let failed = 0;
const check = (name, fn) => {
  try {
    fn();
    console.log(`  ok - ${name}`);
    passed++;
  } catch (e) {
    console.log(`  FAIL - ${name}\n      ${e.message}`);
    failed++;
  }
};

// Reads the real value rather than hardcoding it, so moving the budget moves
// this test with it instead of quietly going stale.
const routeSource = readFileSync(new URL('../app/api/cron/tick/route.ts', import.meta.url), 'utf8');
const budget = Number(/export const maxDuration = (\d+)/.exec(routeSource)?.[1]);
const batch = Number(/, 5\)\)/.test(routeSource) ? 5 : NaN);

console.log('deposit stage timeout budget');

check('the route declares a budget and the stage a batch size', () => {
  assert.ok(Number.isFinite(budget) && budget > 0, 'could not read maxDuration from the route');
  assert.ok(Number.isFinite(batch) && batch > 0, 'could not read the deposit batch size from the route');
});

check('one organisation cannot consume the whole tick budget', () => {
  const worstCaseMs = batch * DEPOSIT_PROVIDER_TIMEOUT_MS;
  const budgetMs = budget * 1000;
  assert.ok(
    worstCaseMs < budgetMs,
    `${batch} calls x ${DEPOSIT_PROVIDER_TIMEOUT_MS}ms = ${worstCaseMs}ms exceeds the ${budgetMs}ms budget`
  );
});

check('the deposit stage leaves room for payouts and health in the same tick', () => {
  // Payouts and health do their own work. Half the budget is a deliberately
  // conservative ceiling: a tick that spends everything on deposits has already
  // failed the member whose withdrawal is waiting behind it.
  const worstCaseMs = batch * DEPOSIT_PROVIDER_TIMEOUT_MS;
  assert.ok(
    worstCaseMs <= (budget * 1000) / 2,
    `deposits may take ${worstCaseMs}ms of a ${budget * 1000}ms budget, leaving too little for payouts`
  );
});

check('the per-call timeout is still long enough to be useful', () => {
  assert.ok(
    DEPOSIT_PROVIDER_TIMEOUT_MS >= 3000,
    'a sub-3s timeout would abort healthy lookups and leave deposits permanently unresolved'
  );
});

check('the reconcile delay is longer than the "another worker has it" window', () => {
  // If these were inverted, the tick would enqueue work the reconciler then
  // refuses to do, every minute, forever.
  assert.ok(
    DEPOSIT_RECONCILE_AFTER_MS > DEPOSIT_TOUCHED_RECENTLY_MS,
    'the reconcile delay must exceed the recently-touched window'
  );
});

console.log(`\n${passed} checks passed${failed ? `, ${failed} FAILED` : ''}`);
if (failed) process.exit(1);
