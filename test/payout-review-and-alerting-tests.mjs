/**
 * Tests for the operator surface on unreconcilable payouts.
 *
 * Two things are worth proving here:
 *
 *   1. The alert for an unreconcilable payout repeats on a human cadence and
 *      not on a machine one. checkMoneyHealth runs every few minutes; alerting
 *      every run is how a real, standing problem gets tuned out. But it must
 *      still fire the FIRST time, and it must keep firing while the row is
 *      still there.
 *
 *   2. The review route is read-only and tenant-scoped, and it reports the row
 *      with enough context to act on.
 */
import assert from 'node:assert/strict';
import { checkMoneyHealth, resetAlertThrottle } from '../lib/ops-alerts.ts';

let passed = 0;
let failed = 0;
const failures = [];

function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ✅ PASS  ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ❌ FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/** A fake db whose payout_queue_health() returns the given summary. */
function fakeDb(health) {
  const calls = [];
  return {
    calls,
    schema() {
      return {
        rpc: async (fn) => {
          calls.push(fn);
          return { data: health, error: null };
        },
      };
    },
  };
}

const unreconcilableHealth = (ageSeconds) => ({
  sending: 1,
  needs_review: 1,
  unreconcilable: 1,
  unrecorded: 0,
  stale_claimed: 0,
  oldest_unreconcilable_age_seconds: ageSeconds,
});

async function main() {
  console.log('== 1. The unreconcilable alert fires, then throttles ==');

  // Capture raiseAlert output through the console sink (critical -> console.error).
  const logged = [];
  const originalError = console.error;
  const originalWarn = console.warn;
  console.error = (...args) => logged.push(args.join(' '));
  console.warn = (...args) => logged.push(args.join(' '));

  try {
    resetAlertThrottle();

    // First run: must alert.
    await checkMoneyHealth(fakeDb(unreconcilableHealth(66760)));
    const first = logged.filter((l) => l.includes('payouts_unreconcilable'));
    check('the first run alerts on an unreconcilable payout', first.length === 1, `${first.length} alerts`);
    check(
      '  ...and says how old it is',
      first.length === 1 && /18\.6h|18h|oldest/i.test(first[0]),
      first[0] ?? ''
    );

    // Second and third runs, minutes later: must NOT re-alert.
    logged.length = 0;
    await checkMoneyHealth(fakeDb(unreconcilableHealth(66760)));
    await checkMoneyHealth(fakeDb(unreconcilableHealth(66760)));
    check(
      'a second and third run do not re-alert (so the alarm is not ignored)',
      logged.filter((l) => l.includes('payouts_unreconcilable')).length === 0
    );

    // A different code is not suppressed by another code's throttle.
    logged.length = 0;
    await checkMoneyHealth(fakeDb({ ...unreconcilableHealth(60), stale_claimed: 1 }));
    check(
      'a different alert code still fires while the first is throttled',
      logged.some((l) => l.includes('payouts_stale_claimed'))
    );

    // Overdue flag appears once the money has been missing a day.
    resetAlertThrottle();
    logged.length = 0;
    const result = await checkMoneyHealth(fakeDb(unreconcilableHealth(25 * 3600)));
    check('an overdue payout reports its age in hours', result.oldestUnreconcilableAgeSeconds === 25 * 3600);
    check('  ...and raises the alert again after a reset', result.raised.includes('payouts_unreconcilable'));

    // Healthy queue: nothing raised.
    resetAlertThrottle();
    logged.length = 0;
    const quiet = await checkMoneyHealth(fakeDb({ sending: 0, needs_review: 0, unreconcilable: 0, unrecorded: 0, stale_claimed: 0 }));
    check('a healthy queue raises nothing', quiet.raised.length === 0, JSON.stringify(quiet.raised));
    check('  ...and logs nothing alarming', logged.filter((l) => l.includes('[ALERT]')).length === 0);
  } finally {
    console.error = originalError;
    console.warn = originalWarn;
  }

  console.log('== 2. The review route is read-only ==');

  {
    // A route that can move money must not be reachable by GET on a review
    // surface. Assert on the source so a future edit cannot quietly add one.
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../app/api/admin/payout-review/route.ts', import.meta.url), 'utf8');

    check('the route exports GET', /export async function GET/.test(src));
    check('the route exports no POST', !/export async function POST/.test(src));
    check('the route exports no PUT/PATCH/DELETE', !/export async function (PUT|PATCH|DELETE)/.test(src));
    // Match CALLS, not prose: the route's comments name these RPCs precisely to
    // explain why it does not use them.
    const callsReverse = /\.rpc\(\s*['"]reverse_failed_payout['"]/.test(src);
    const callsSettle = /\.rpc\(\s*['"]settle_payout_from_notification['"]/.test(src);
    const updatesPayouts = /from\(\s*['"]withdrawal_payouts['"]\s*\)\s*\.\s*update\(/.test(src);

    check('the route never CALLS reverse_failed_payout', !callsReverse);
    check('the route never CALLS settle_payout_from_notification', !callsSettle);
    check('the route never updates withdrawal_payouts', !updatesPayouts);
    check(
      'the only RPC the route calls is the read-only health function',
      (src.match(/\.rpc\(\s*['"]([a-z_]+)['"]/g) ?? []).every((m) => m.includes('payout_queue_health'))
    );
  }

  console.log('== 3. The review route is tenant-scoped ==');

  {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../app/api/admin/payout-review/route.ts', import.meta.url), 'utf8');

    check('the route requires authentication', /verifyAdminAndTenant/.test(src));
    check(
      'a SACCO admin is pinned to their own tenant',
      /isGlobalAdmin/.test(src) && /adminAuth\.tenantId/.test(src)
    );
    check('reads are filtered by organization_id', /\.eq\('organization_id', targetOrgId\)/.test(src));
    check('the route is rate limited', /apiLimiter\.check/.test(src));
    check('the route reads the review view, not the raw table', /v_payouts_needing_review/.test(src));
  }

  console.log(`\n${passed}/${passed + failed} checks passed`);
  if (failed.length) {
    console.error(`FAILED: ${failures.join(', ')}`);
    process.exit(1);
  }
  console.log('PASS: payout review surface');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
