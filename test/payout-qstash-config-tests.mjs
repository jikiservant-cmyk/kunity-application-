import assert from 'node:assert/strict';
import {
  PAYOUT_QSTASH_CRON,
  PAYOUT_QSTASH_QUEUE,
  PAYOUT_QSTASH_SCHEDULE,
  configurePayoutQstash,
  payoutQstashSchedule,
} from '../scripts/configure-payout-qstash.mjs';
import { publicUrlFor } from '../lib/cron-auth.ts';

const env = { APP_BASE_URL: 'https://app.example.com/' };
const schedule = payoutQstashSchedule(env);

assert.equal(schedule.destination, 'https://app.example.com/api/cron/payouts');
assert.equal(schedule.cron, PAYOUT_QSTASH_CRON);
assert.equal(schedule.scheduleId, PAYOUT_QSTASH_SCHEDULE);
assert.equal(schedule.queueName, PAYOUT_QSTASH_QUEUE);
assert.equal(schedule.retries, 0, 'payout deliveries must not be blindly retried');
assert.equal(schedule.method, 'POST');
assert.equal(schedule.timeout, '50s');

const dryRun = await configurePayoutQstash({ dryRun: true, env });
assert.equal(dryRun.dryRun, true);
assert.deepEqual(dryRun.queue, { queueName: PAYOUT_QSTASH_QUEUE, parallelism: 1 });
assert.equal(dryRun.schedule.retries, 0);

const payoutsOnly = payoutQstashSchedule({ ...env, PAYOUT_QSTASH_PATH: '/api/cron/payouts' });
assert.equal(payoutsOnly.destination, 'https://app.example.com/api/cron/payouts');
assert.equal(payoutsOnly.queueName, 'kunity-payouts');
assert.equal(payoutsOnly.scheduleId, 'kunity-payouts-every-5m');
assert.equal(payoutsOnly.retries, 0);

const combinedTick = payoutQstashSchedule({ ...env, PAYOUT_QSTASH_PATH: '/api/cron/tick' });
assert.equal(combinedTick.destination, 'https://app.example.com/api/cron/tick');
assert.equal(combinedTick.queueName, 'kunity-cron');
assert.equal(combinedTick.scheduleId, 'kunity-cron-every-5m');
assert.equal(combinedTick.retries, 0);

assert.throws(() => payoutQstashSchedule({ APP_BASE_URL: 'http://app.example.com' }), /https/);
assert.throws(() => payoutQstashSchedule({}), /APP_BASE_URL/);

const previousBaseUrl = process.env.APP_BASE_URL;
process.env.APP_BASE_URL = 'https://app.example.com';
try {
  const req = {
    nextUrl: {
      pathname: '/api/cron/payouts',
      search: '?organizationId=org-1&payoutId=payout-1',
    },
    headers: { get: () => null },
  };
  assert.equal(
    publicUrlFor(req),
    'https://app.example.com/api/cron/payouts?organizationId=org-1&payoutId=payout-1',
    'QStash signs the query string too; verification must use the same URL',
  );
} finally {
  if (previousBaseUrl === undefined) delete process.env.APP_BASE_URL;
  else process.env.APP_BASE_URL = previousBaseUrl;
}

console.log('payout QStash configuration checks passed');
