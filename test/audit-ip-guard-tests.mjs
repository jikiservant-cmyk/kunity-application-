/**
 * kunity.audit_events.ip_address is PostgreSQL `inet` and .entity_id is `uuid`.
 *
 * The audit writer must never lose a row — an unlogged money-control change is
 * worse than a failed one. Both columns previously received whatever the caller
 * handed over, so a proxy header like `[2001:db8::1]:443` (real, and emitted by
 * plenty of them) made PostgreSQL answer 22P02 and the audit row was dropped
 * with only a console line.
 *
 * Run: node_modules/.bin/tsx test/audit-ip-guard-tests.mjs
 */
import assert from 'node:assert/strict';
import { toInetOrNull, toUuidOrNull } from '../lib/audit-logger.ts';

let passed = 0;
const check = (name, fn) => {
  fn();
  passed++;
  console.log(`  ok - ${name}`);
};

console.log('audit inet/uuid guards');

check('plain IPv4 survives untouched', () => {
  assert.equal(toInetOrNull('203.0.113.9'), '203.0.113.9');
});

check('the first address of an x-forwarded-for list is used', () => {
  assert.equal(toInetOrNull('203.0.113.9, 10.0.0.1, 172.16.0.1'), '203.0.113.9');
});

check('IPv4 with a port loses the port (inet rejects it)', () => {
  assert.equal(toInetOrNull('203.0.113.9:5555'), '203.0.113.9');
});

check('bracketed IPv6 with a port loses the brackets and port', () => {
  assert.equal(toInetOrNull('[2001:db8::1]:443'), '2001:db8::1');
});

check('bracketed IPv6 without a port loses the brackets', () => {
  assert.equal(toInetOrNull('[2001:db8::1]'), '2001:db8::1');
});

check('bare IPv6 survives untouched', () => {
  assert.equal(toInetOrNull('2001:db8::1'), '2001:db8::1');
});

check('a hostname is not an address and is dropped', () => {
  assert.equal(toInetOrNull('proxy.internal'), null);
});

check('the literal "unknown" is dropped, not sent to an inet column', () => {
  assert.equal(toInetOrNull('unknown'), null);
});

check('empty, null and undefined all become null', () => {
  for (const v of ['', '   ', null, undefined]) assert.equal(toInetOrNull(v), null);
});

check('a non-uuid entity id becomes null instead of losing the row', () => {
  assert.equal(toUuidOrNull('486ef96a-7073-4d62-8183-1135b55ff072'), '486ef96a-7073-4d62-8183-1135b55ff072');
  for (const v of ['nope', '', null, undefined, '486ef96a-7073-4d62-8183']) {
    assert.equal(toUuidOrNull(v), null);
  }
});

// The shapes below are the ones that MUST NOT reach PostgreSQL. This is the
// regression: if any of these are returned, the audit row is dropped again.
check('no returned value can be rejected by an inet cast (contains no comma/bracket/hostname)', () => {
  for (const raw of ['[2001:db8::1]:443', 'unknown, 10.0.0.1', 'proxy.internal', '203.0.113.9:80']) {
    const out = toInetOrNull(raw);
    if (out === null) continue;
    assert.ok(!out.includes(','), `${raw} -> ${out} still has a comma`);
    assert.ok(!out.includes('['), `${raw} -> ${out} still has a bracket`);
    assert.ok(!out.includes(']'), `${raw} -> ${out} still has a bracket`);
    assert.match(out, /^[0-9a-fA-F:.]+$/, `${raw} -> ${out} is not an IP literal`);
  }
});

console.log(`\n${passed} checks passed`);
