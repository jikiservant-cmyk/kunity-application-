/**
 * Migration 50 regression: shared fixed-window counters used by
 * lib/rate-limit.ts when Upstash is not configured.
 *
 * Run: node test/distributed-rate-limit-tests.mjs
 */
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const db = new PGlite();
await db.exec(`
  CREATE ROLE anon NOLOGIN;
  CREATE ROLE authenticated NOLOGIN;
  CREATE ROLE service_role NOLOGIN BYPASSRLS;
  CREATE SCHEMA kunity;
`);
await db.exec(readFileSync(
  new URL('../supabase/migrations/50_distributed_rate_limit.sql', import.meta.url),
  'utf8',
));

let passed = 0;
const check = async (name, fn) => {
  try {
    await fn();
    passed++;
    console.log(`  ok - ${name}`);
  } catch (e) {
    console.error(`  FAIL - ${name}: ${e.message}`);
    throw e;
  }
};

const consume = async (key, limit = 2, window = 60) => {
  const r = await db.query(
    'SELECT kunity.consume_rate_limit($1, $2, $3) AS allowed', [key, limit, window],
  );
  return r.rows[0].allowed;
};

console.log('distributed rate limit');

await check('the shared ceiling holds across calls (same as across app instances)', async () => {
  assert.equal(await consume('member:tx:one', 2), true);
  assert.equal(await consume('member:tx:one', 2), true);
  assert.equal(await consume('member:tx:one', 2), false);
});

await check('a different caller has an independent bucket', async () => {
  assert.equal(await consume('member:tx:two', 2), true);
});

await check('an expired window resets the counter', async () => {
  await db.exec(`UPDATE kunity.rate_limit_buckets
    SET reset_at = now() - interval '1 second' WHERE bucket_key = 'member:tx:one'`);
  assert.equal(await consume('member:tx:one', 2), true);
});

await check('the same key with a different prefix cannot collide', async () => {
  await consume('prefix-a:key', 1);
  assert.equal(await consume('prefix-b:key', 1), true);
});

await check('invalid limits/windows/keys are refused', async () => {
  await assert.rejects(consume('bad-window', 1, 0), /invalid rate-limit window/i);
  await assert.rejects(consume('bad-limit', 0, 60), /invalid rate-limit ceiling/i);
  await assert.rejects(consume('', 1, 60), /invalid rate-limit bucket/i);
});

await check('browser roles cannot execute the counter or read the table', async () => {
  for (const role of ['anon', 'authenticated']) {
    await db.exec(`SET ROLE ${role};`);
    try {
      await assert.rejects(
        db.query("SELECT kunity.consume_rate_limit('x', 1, 60)"),
        /permission denied/i,
      );
      await assert.rejects(
        db.query('SELECT * FROM kunity.rate_limit_buckets'),
        /permission denied/i,
      );
    } finally {
      await db.exec('RESET ROLE;');
    }
  }
});

await db.close();
console.log(`\n${passed} distributed-rate-limit checks passed`);