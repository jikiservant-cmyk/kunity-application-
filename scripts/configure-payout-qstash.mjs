#!/usr/bin/env node
/**
 * Create (or update) one QStash schedule for withdrawal payouts. The default is
 * payouts-only; PAYOUT_QSTASH_PATH=/api/cron/tick selects the combined worker.
 *
 * This script is deliberately separate from request handling. QSTASH_TOKEN is
 * needed only by an operator running this script; the deployed app needs the
 * two signing keys, not the token.
 *
 *   APP_BASE_URL=https://app.example.com node scripts/configure-payout-qstash.mjs --dry-run
 *   APP_BASE_URL=https://app.example.com QSTASH_TOKEN=... node scripts/configure-payout-qstash.mjs
 *
 * QSTASH_URL can select the regional API endpoint. The schedule uses a stable
 * ID so rerunning the command updates it instead of creating another schedule.
 */
import { pathToFileURL } from 'node:url';

export const PAYOUT_QSTASH_PATH = '/api/cron/payouts';
export const PAYOUT_QSTASH_QUEUE = 'kunity-payouts';
export const PAYOUT_QSTASH_SCHEDULE = 'kunity-payouts-every-5m';
export const PAYOUT_QSTASH_TICK_PATH = '/api/cron/tick';
export const PAYOUT_QSTASH_TICK_QUEUE = 'kunity-cron';
export const PAYOUT_QSTASH_TICK_SCHEDULE = 'kunity-cron-every-5m';
export const PAYOUT_QSTASH_CRON = '*/5 * * * *';

/**
 * Build the exact schedule request without contacting QStash.
 *
 * retries: 0 is intentional. A payout request can have moved money before the
 * HTTP response is lost; an automatic retry is not a safe way to recover it.
 * The queue provides serialization instead, and the next scheduled run can
 * reconcile an ambiguous row without sending it again.
 */
export function payoutQstashSchedule(env = process.env) {
  const appBaseUrl = String(env.APP_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!appBaseUrl) {
    throw new Error('APP_BASE_URL is required (public app origin, no trailing slash)');
  }

  // Payouts-only is the default: it does not change the cadence of deposits,
  // health checks, or loan reminders in the combined tick. If tick is already
  // scheduled for those stages, use the explicit combined mode instead and do
  // not run both payout-capable schedules at once.
  const path = String(env.PAYOUT_QSTASH_PATH || PAYOUT_QSTASH_PATH);
  if (path !== PAYOUT_QSTASH_PATH && path !== PAYOUT_QSTASH_TICK_PATH) {
    throw new Error('PAYOUT_QSTASH_PATH must be /api/cron/payouts or /api/cron/tick');
  }
  const destination = `${appBaseUrl}${path}`;
  const parsed = new URL(destination);
  if (parsed.protocol !== 'https:') {
    throw new Error('APP_BASE_URL must use https so QStash can call the payout worker securely');
  }
  const combinedTick = path === PAYOUT_QSTASH_TICK_PATH;
  const queueName = combinedTick ? PAYOUT_QSTASH_TICK_QUEUE : PAYOUT_QSTASH_QUEUE;
  const scheduleId = combinedTick ? PAYOUT_QSTASH_TICK_SCHEDULE : PAYOUT_QSTASH_SCHEDULE;

  return {
    destination,
    cron: PAYOUT_QSTASH_CRON,
    scheduleId,
    queueName,
    retries: 0,
    method: 'POST',
    timeout: '50s',
    body: '',
  };
}

export async function configurePayoutQstash({ dryRun = false, env = process.env } = {}) {
  const schedule = payoutQstashSchedule(env);
  const queue = { queueName: schedule.queueName, parallelism: 1 };

  if (dryRun) return { dryRun: true, queue, schedule };
  if (!String(env.QSTASH_TOKEN || '').trim()) {
    throw new Error('QSTASH_TOKEN is required unless --dry-run is used');
  }

  const { Client } = await import('@upstash/qstash');
  const client = new Client({
    token: env.QSTASH_TOKEN,
    ...(env.QSTASH_URL ? { baseUrl: env.QSTASH_URL } : {}),
    // Do not hide a failed management call behind SDK retries. The operator
    // can rerun the idempotent command deliberately after fixing the error.
    retry: { retries: 0, backoff: () => 0 },
    enableTelemetry: false,
  });

  await client.queue({ queueName: schedule.queueName }).upsert({ parallelism: 1 });
  const created = await client.schedules.create(schedule);
  return { dryRun: false, queue, schedule: created };
}

const invokedDirectly = process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  try {
    const result = await configurePayoutQstash({ dryRun: process.argv.includes('--dry-run') });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(`[configure-payout-qstash] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
