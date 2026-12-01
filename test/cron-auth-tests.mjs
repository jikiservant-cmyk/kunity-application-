/**
 * CRON_SECRET gate for every scheduled route.
 *
 * These routes move money and send SMS. The dangerous failure is not "wrong
 * secret is rejected" — it is "no secret configured means no auth required",
 * which would make the payout dispatcher publicly triggerable.
 *
 * Run: node_modules/.bin/tsx test/cron-auth-tests.mjs
 */
import assert from 'node:assert/strict';
import { cronAuthorized } from '../lib/cron-auth.ts';

let passed = 0;
const check = (name, fn) => {
  fn();
  passed++;
  console.log(`  ok - ${name}`);
};

const reqWith = (headerValue) => ({
  headers: { get: (k) => (k.toLowerCase() === 'authorization' ? (headerValue ?? null) : null) },
});

const SECRET = 'whsec_' + 'a'.repeat(48);
const withSecret = (fn) => {
  const prev = process.env.CRON_SECRET;
  process.env.CRON_SECRET = SECRET;
  try {
    fn();
  } finally {
    if (prev === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prev;
  }
};

const withoutSecret = (fn) => {
  const prev = process.env.CRON_SECRET;
  delete process.env.CRON_SECRET;
  try {
    fn();
  } finally {
    if (prev !== undefined) process.env.CRON_SECRET = prev;
  }
};

console.log('cron secret gate');

check('FAIL CLOSED: an unset secret rejects even a call with no Authorization header', () => {
  withoutSecret(() => assert.equal(cronAuthorized(reqWith(null)), false));
});

check('FAIL CLOSED: an unset secret rejects an EMPTY bearer token', () => {
  withoutSecret(() => assert.equal(cronAuthorized(reqWith('Bearer ')), false));
});

check('FAIL CLOSED: an unset secret rejects a correctly-shaped but arbitrary token', () => {
  withoutSecret(() => assert.equal(cronAuthorized(reqWith('Bearer ' + SECRET)), false));
});

check('the correct secret is accepted', () => {
  withSecret(() => assert.equal(cronAuthorized(reqWith('Bearer ' + SECRET)), true));
});

check('a wrong secret of the same length is rejected', () => {
  withSecret(() => {
    const wrong = 'x'.repeat(SECRET.length);
    assert.equal(cronAuthorized(reqWith('Bearer ' + wrong)), false);
  });
});

check('a truncated secret is rejected', () => {
  withSecret(() => assert.equal(cronAuthorized(reqWith('Bearer ' + SECRET.slice(0, 20))), false));
});

check('the secret as a prefix of a longer string is rejected', () => {
  withSecret(() => assert.equal(cronAuthorized(reqWith('Bearer ' + SECRET + 'x')), false));
});

check('a missing Authorization header is rejected', () => {
  withSecret(() => assert.equal(cronAuthorized(reqWith(null)), false));
});

check('a non-Bearer scheme is rejected even if it carries the secret', () => {
  withSecret(() => assert.equal(cronAuthorized(reqWith('Basic ' + SECRET)), false));
});

check('the bare secret without the Bearer prefix is rejected', () => {
  withSecret(() => assert.equal(cronAuthorized(reqWith(SECRET)), false));
});

console.log(`\n${passed} checks passed`);
