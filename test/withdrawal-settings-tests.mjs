// Unit tests for lib/withdrawal-settings.ts
// Run: node test/withdrawal-settings-tests.mjs
//
// These guard the contract the admin console relies on: a setting the console
// accepts must be a setting the SQL can actually enforce, and a setting the
// console rejects must never reach the database.

import { validateWithdrawalSettings, validateAmount, validateTimezone, WITHDRAWAL_DEFAULTS, WITHDRAWAL_KEYS, MAX_DAILY_COUNT } from '../lib/withdrawal-settings.ts';

const results = [];
const record = (name, pass, detail = '') => {
  results.push({ name, pass });
  console.log(`  ${pass ? '✅ PASS' : '❌ FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const okPayload = {
  maxPerTxn: 500000,
  maxPerDay: 2000000,
  maxPerDayCount: 5,
  timezone: 'Africa/Kampala',
};

console.log('\n-- keys match what the SQL reads --');
{
  record('enabled key is withdraw.enabled', WITHDRAWAL_KEYS.enabled === 'withdraw.enabled');
  record('per-txn key is withdraw.max_per_txn', WITHDRAWAL_KEYS.maxPerTxn === 'withdraw.max_per_txn');
  record('per-day key is withdraw.max_per_day', WITHDRAWAL_KEYS.maxPerDay === 'withdraw.max_per_day');
  record('count key is withdraw.max_per_day_count', WITHDRAWAL_KEYS.maxPerDayCount === 'withdraw.max_per_day_count');
  record('timezone key is withdraw.timezone', WITHDRAWAL_KEYS.timezone === 'withdraw.timezone');
  record('default is DISABLED (SACCO opts in)', WITHDRAWAL_DEFAULTS.enabled === false);
  record('default timezone is Africa/Kampala', WITHDRAWAL_DEFAULTS.timezone === 'Africa/Kampala');
}

console.log('\n-- happy path --');
{
  const v = validateWithdrawalSettings(okPayload);
  record('a sane payload is accepted', v.ok, v.ok ? '' : v.error);
  record('values are echoed back', v.ok && v.value.maxPerTxn === 500000 && v.value.maxPerDay === 2000000);

  const strings = validateWithdrawalSettings({
    maxPerTxn: '500000', maxPerDay: '2000000', maxPerDayCount: '5', timezone: 'Africa/Kampala',
  });
  record('numeric strings from a form field are accepted', strings.ok, strings.ok ? '' : strings.error);

  // SQL parity: _setting_num accepts scientific notation, so the console must
  // too, or an admin could be blocked from saving a value the DB would honour.
  const sci = validateWithdrawalSettings({
    maxPerTxn: '1e5', maxPerDay: '2e6', maxPerDayCount: '5', timezone: 'Africa/Kampala',
  });
  record('scientific notation is accepted, matching the SQL cast',
    sci.ok && sci.value.maxPerTxn === 100000 && sci.value.maxPerDay === 2000000,
    sci.ok ? JSON.stringify(sci.value) : sci.error);

  const min = validateWithdrawalSettings({ maxPerTxn: 1, maxPerDay: 1, maxPerDayCount: 1, timezone: 'UTC' });
  record('the smallest legal limits are accepted', min.ok, min.ok ? '' : min.error);
}

console.log('\n-- rejections --');
{
  const cases = [
    ['zero per-transaction limit', { ...okPayload, maxPerTxn: 0 }],
    ['negative per-transaction limit', { ...okPayload, maxPerTxn: -100 }],
    ['zero daily limit', { ...okPayload, maxPerDay: 0 }],
    ['negative daily limit', { ...okPayload, maxPerDay: -1 }],
    ['daily lower than per-transaction', { ...okPayload, maxPerTxn: 500000, maxPerDay: 100000 }],
    ['non-numeric per-transaction limit', { ...okPayload, maxPerTxn: 'abc' }],
    ['non-numeric daily limit', { ...okPayload, maxPerDay: 'lots' }],
    ['unit-suffixed string', { ...okPayload, maxPerTxn: '500000 UGX' }],
    ['hex string', { ...okPayload, maxPerTxn: '0x10' }],
    ['thousands separator', { ...okPayload, maxPerTxn: '1,000' }],
    ['three decimal places', { ...okPayload, maxPerTxn: 1000.005 }],
    ['infinite value', { ...okPayload, maxPerTxn: Infinity }],
    ['NaN value', { ...okPayload, maxPerTxn: NaN }],
    ['null limit', { ...okPayload, maxPerTxn: null }],
    ['absent limit', (() => { const p = { ...okPayload }; delete p.maxPerTxn; return p; })()],
    ['limit above the hard cap', { ...okPayload, maxPerTxn: 2e12, maxPerDay: 3e12 }],
    ['count of zero', { ...okPayload, maxPerDayCount: 0 }],
    ['count above the hard cap', { ...okPayload, maxPerDayCount: MAX_DAILY_COUNT + 1 }],
    ['fractional count', { ...okPayload, maxPerDayCount: 2.5 }],
    ['non-numeric count', { ...okPayload, maxPerDayCount: 'several' }],
    ['invalid timezone', { ...okPayload, timezone: 'Mars/Olympus' }],
    ['empty timezone', { ...okPayload, timezone: '' }],
    ['null payload', null],
  ];

  for (const [label, payload] of cases) {
    const v = validateWithdrawalSettings(payload);
    record(`rejects ${label}`, !v.ok, v.ok ? 'ACCEPTED (should not be)' : v.error);
  }
}

console.log('\n-- enabled is NOT settable through a bulk save --');
{
  const v = validateWithdrawalSettings({ ...okPayload, enabled: true });
  record('a save payload carrying enabled=true is ignored, not honoured',
    v.ok && !('enabled' in v.value), v.ok ? Object.keys(v.value).join(',') : v.error);
}

console.log('\n-- amount helper --');
{
  record('accepts 2dp', validateAmount(1000.55, 'X').ok);
  record('rejects 3dp', !validateAmount(1000.555, 'X').ok);
  record('rejects zero', !validateAmount(0, 'X').ok);
  record('rejects negative', !validateAmount(-5, 'X').ok);
  record('rejects text', !validateAmount('ten', 'X').ok);
  const msg = validateAmount(-5, 'Daily limit');
  record('error names the field', !msg.ok && /Daily limit/.test(msg.error), msg.ok ? '' : msg.error);
}

console.log('\n-- timezone helper --');
{
  record('Africa/Kampala is valid', validateTimezone('Africa/Kampala').ok);
  record('UTC is valid', validateTimezone('UTC').ok);
  record('Africa/Nairobi is valid', validateTimezone('Africa/Nairobi').ok);
  record('garbage is rejected', !validateTimezone('Nowhere/Special').ok);
  record('numeric junk is rejected', !validateTimezone('12345').ok);
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) {
  console.log('\nFAILED:');
  for (const f of failed) console.log('  - ' + f.name);
}
process.exit(failed.length ? 1 : 0);
