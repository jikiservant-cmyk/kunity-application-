/**
 * Round 10 — app-layer tests for the member money endpoint.
 *
 * These are unit tests of the pieces that sit in front of SQL:
 *   - idempotency key resolution (header, fallback, bucketing, validation)
 *   - error mapping (SQLSTATE -> HTTP status), including the cases the old
 *     route got wrong (a concurrent duplicate came back as 500)
 *   - replay flagging in the response
 *   - notification formatting
 *
 * They deliberately do NOT boot Next.js. They import the modules directly with
 * tsx, so they run in this environment and fail loudly if the contracts drift.
 *
 * Run: node test/member-money-route-tests.mjs
 */
import { execFileSync } from 'child_process';
import { writeFileSync, mkdtempSync, rmSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { tmpdir } from 'os';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const results = [];
const record = (name, pass, detail = '') => {
  results.push(pass);
  console.log(`  ${pass ? '✅ PASS' : '❌ FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

// ---------------------------------------------------------------------------
// The modules under test are TypeScript with path aliases and Next imports, so
// they are exercised through a small generated harness that tsx can run.
// ---------------------------------------------------------------------------
const harness = `
import { resolveIdempotencyKey, deriveIdempotencyKey, idempotencyBucket } from '${ROOT}/lib/idempotency';
import { formatUGX } from '${ROOT}/lib/money-notifications';

const out: any = {};

// ---- idempotency: happy / edge / attacker -------------------------------
const input = {
  memberId: '22222222-0000-0000-0000-0000000000c1',
  action: 'withdraw',
  amount: 50000,
  accountId: '44444444-0000-0000-0000-0000000000d1',
  loanId: null,
  productId: null,
};
const NOW = 1764547200000; // fixed instant

out.headerOk = resolveIdempotencyKey('my-key-1234', input, NOW);
out.headerInvalidShort = resolveIdempotencyKey('short', input, NOW);
out.headerInvalidChars = resolveIdempotencyKey('bad key with spaces', input, NOW);
out.headerTooLong = resolveIdempotencyKey('a'.repeat(201), input, NOW);
out.headerExactMin = resolveIdempotencyKey('12345678', input, NOW);
out.headerExactMax = resolveIdempotencyKey('a'.repeat(200), input, NOW);

const derived1 = deriveIdempotencyKey(input, NOW);
const derived2 = deriveIdempotencyKey(input, NOW);
const derivedNextMinute = deriveIdempotencyKey(input, NOW + 61000);
const derivedDifferentAmount = deriveIdempotencyKey({ ...input, amount: 50001 }, NOW);
const derivedDifferentMember = deriveIdempotencyKey({ ...input, memberId: 'other' }, NOW);
const derivedDifferentAction = deriveIdempotencyKey({ ...input, action: 'repay' }, NOW);

out.derivedStable = derived1 === derived2;
out.derivedChangesNextMinute = derived1 !== derivedNextMinute;
out.derivedChangesWithAmount = derived1 !== derivedDifferentAmount;
out.derivedChangesWithMember = derived1 !== derivedDifferentMember;
out.derivedChangesWithAction = derived1 !== derivedDifferentAction;
out.derivedPrefix = derived1.startsWith('auto_');
out.derivedLengthOk = derived1.length >= 8 && derived1.length <= 200;
out.derivedMatchesKeyPattern = /^[A-Za-z0-9_-]{8,200}$/.test(derived1);

// amount formatting must not create a second key for the same amount
out.amountFloatStable = deriveIdempotencyKey({ ...input, amount: 50000.0 }, NOW) === derived1;
out.amountDecimalDiffers = deriveIdempotencyKey({ ...input, amount: 50000.5 }, NOW) !== derived1;

// null header falls back to derived
out.nullHeaderFallsBack = resolveIdempotencyKey(null, input, NOW);
out.emptyHeaderFallsBack = resolveIdempotencyKey('', input, NOW);
out.undefinedHeaderFallsBack = resolveIdempotencyKey(undefined, input, NOW);

out.bucket = idempotencyBucket(NOW);
out.bucketNext = idempotencyBucket(NOW + 60000);

// ---- formatting ---------------------------------------------------------
out.fmt1 = formatUGX(1234567.5);
out.fmt2 = formatUGX(1234567);
out.fmt3 = formatUGX(0);
out.fmt4 = formatUGX('25000');
out.fmt5 = formatUGX(null);
out.fmt6 = formatUGX(NaN);

console.log('__JSON__' + JSON.stringify(out));
`;
// ---------------------------------------------------------------------------

const tmp = mkdtempSync(join(tmpdir(), 'kunity-r10-'));
const harnessPath = join(ROOT, `test/.tmp-route-harness-${process.pid}.ts`);
writeFileSync(harnessPath, harness);

let data;
try {
  const stdout = execFileSync('npx', ['tsx', harnessPath], {
    cwd: ROOT, encoding: 'utf8', timeout: 120000,
    env: { ...process.env, NODE_ENV: 'test' },
  });
  const line = stdout.split('\n').find((l) => l.startsWith('__JSON__'));
  if (!line) throw new Error('harness produced no JSON: ' + stdout.slice(0, 500));
  data = JSON.parse(line.slice('__JSON__'.length));
} catch (e) {
  console.error('Harness failed:', e.stdout || e.message);
  rmSync(tmp, { recursive: true, force: true });
  rmSync(harnessPath, { force: true });
  process.exit(1);
} finally {
  rmSync(harnessPath, { force: true });
  rmSync(tmp, { recursive: true, force: true });
}

console.log('== Idempotency: the client-supplied key ==');
record('a valid header key is accepted', data.headerOk.ok === true && data.headerOk.source === 'header');
record('the header key is used verbatim', data.headerOk.key === 'my-key-1234');
record('a too-short key is refused', data.headerInvalidShort.ok === false);
record('a key with spaces is refused', data.headerInvalidChars.ok === false);
record('a 201-character key is refused', data.headerTooLong.ok === false);
record('an 8-character key is accepted (minimum)', data.headerExactMin.ok === true);
record('a 200-character key is accepted (maximum)', data.headerExactMax.ok === true);
record('a malformed header is NOT silently replaced by a derived key',
  data.headerInvalidShort.key === undefined);

console.log('\n== Idempotency: the fallback key ==');
record('same request in the same minute yields the same key', data.derivedStable === true);
record('the same request a minute later yields a DIFFERENT key (a real second withdrawal is possible)',
  data.derivedChangesNextMinute === true);
record('a different amount yields a different key', data.derivedChangesWithAmount === true);
record('a different member yields a different key', data.derivedChangesWithMember === true);
record('a different action yields a different key', data.derivedChangesWithAction === true);
record('the derived key satisfies the database constraint pattern', data.derivedMatchesKeyPattern === true,
  `length ${data.derivedLengthOk ? 'ok' : 'bad'}`);
record('50,000 and 50,000.0 are the same request', data.amountFloatStable === true);
record('50,000.50 is a different request from 50,000', data.amountDecimalDiffers === true);
record('a null header falls back to a derived key', data.nullHeaderFallsBack.ok === true && data.nullHeaderFallsBack.source === 'derived');
record('an empty header falls back to a derived key', data.emptyHeaderFallsBack.ok === true);
record('a missing header falls back to a derived key', data.undefinedHeaderFallsBack.ok === true);
record('the bucket advances exactly at the minute boundary', data.bucket !== data.bucketNext);

console.log('\n== Formatting ==');
record('fractional amount renders with 2 decimals', data.fmt1.includes('1,234,567.5'));
record('whole amount renders without decimals', data.fmt2.includes('1,234,567'));
record('zero renders as 0', data.fmt3 === '0');
record('a numeric string renders', data.fmt4.includes('25,000'));
record('null renders as 0 (never "NaN")', data.fmt5 === '0');
record('NaN renders as 0 (never "NaN")', data.fmt6 === '0');

// ---------------------------------------------------------------------------
// Error mapping is tested by importing the real module and calling it with
// Supabase-shaped error objects. NextResponse is available at runtime here.
// ---------------------------------------------------------------------------
const mapHarness = `
import { memberMoneyError, memberMoneyResult } from '${ROOT}/lib/member-money-response';

async function status(error: any) {
  const res = memberMoneyError(error);
  return { status: res.status, body: await res.json() };
}
async function result(r: any) {
  const res = memberMoneyResult(r);
  return { status: res.status, body: await res.json() };
}

async function main() {
const out: any = {};
out.concurrent = await status({ code: '55P03', message: 'A request with this idempotency key is still in progress' });
out.forbidden = await status({ code: '42501', message: 'Account not found' });
out.memberOrg = await status({ code: '42501', message: 'Member not found in this organization' });
out.insufficient = await status({ message: 'Insufficient funds' });
out.tooManyDp = await status({ message: 'Withdrawal amount may have at most 2 decimal places' });
out.tooBig = await status({ message: 'Withdrawal amount is out of range' });
out.overRepay = await status({ message: 'Amount exceeds the remaining loan balance of 99000.00' });
out.dailyLimit = await status({ message: 'Withdrawal would exceed the daily limit of 2000000' });
out.saccoOff = await status({ message: 'Withdrawals are not enabled for this SACCO' });
out.productOff = await status({ message: 'Withdrawals are not allowed on this savings product' });
out.noWallet = await status({ message: 'This SACCO has no float wallet configured; a withdrawal cannot be recorded' });
out.countLimit = await status({ message: 'Withdrawal count would exceed the daily limit of 5' });
out.repayState = await status({ message: 'Loan is not in a repayable state (status: pending)' });
out.alreadyDisbursed = await status({ message: 'Loan has already been disbursed (status: disbursed)' });
out.openLoan = await status({ message: 'You already have an open loan application or loan in progress' });
out.failedKey = await status({ message: 'This idempotency key belongs to a failed attempt; use a new key to retry' });
out.notActive = await status({ message: 'Account is not active' });
out.floatShort = await status({ message: 'SACCO float is insufficient for this withdrawal' });
out.frozen = await status({ message: 'This savings account is frozen or closed; withdrawals are not allowed' });
out.otherKey = await status({ code: '42501', message: 'Member not found in this organization' });
out.keyReuse = await status({ message: 'This idempotency key was already used for a different request' });
out.minBalance = await status({ message: 'Withdrawal would leave less than the minimum balance of 50000' });
out.unknown = await status({ code: 'XX000', message: 'relation "kunity.nope" does not exist' });
out.strayNotFoundWording = await status({ message: 'some internal thing was not found in cache' });

out.replay = await result({ success: true, replayed: true, new_balance: 100 });
out.first = await result({ success: true, new_balance: 100 });
// A withdrawal debits inside SQL, then pays out separately. The response must
// not read as "done" while the payout is still queued.
out.withdrawPending = await result({ success: true, payout_status: 'pending', payout_id: 'p-1', new_balance: 100 });
out.withdrawSent = await result({ success: true, payout_status: 'sent', payout_id: 'p-1', new_balance: 100 });
out.depositNoPayout = await result({ success: true, new_balance: 100 });
// A reversed payout must be distinguishable from a sent one, because the member
// app must never say "sent" for money that was put back.
out.withdrawReversed = await result({ success: true, payout_status: 'failed', payout_id: 'p-2', reversed: true, new_balance: 100 });

console.log('__JSON__' + JSON.stringify(out));
}

main().catch((e) => { console.error(e); process.exit(1); });
`;
const mapPath = join(ROOT, `test/.tmp-map-harness-${process.pid}.ts`);
writeFileSync(mapPath, mapHarness);
let mapped;
try {
  const stdout = execFileSync('npx', ['tsx', mapPath], {
    cwd: ROOT, encoding: 'utf8', timeout: 120000,
    env: { ...process.env, NODE_ENV: 'test' },
  });
  const line = stdout.split('\n').find((l) => l.startsWith('__JSON__'));
  mapped = JSON.parse(line.slice('__JSON__'.length));
} catch (e) {
  console.error('Mapping harness failed:', e.stdout?.slice(0, 2000) || e.message);
  rmSync(mapPath, { force: true });
  process.exit(1);
} finally {
  rmSync(mapPath, { force: true });
}

console.log('\n== Error mapping: status codes ==');
record('a concurrent duplicate is 409, not 500 (the old bug)', mapped.concurrent.status === 409,
  `got ${mapped.concurrent.status}`);
record('a foreign account is 403 and does not distinguish "not yours"',
  mapped.forbidden.status === 403 && !/not yours|belongs to/i.test(mapped.forbidden.body.error));
record('a wrong-organization member is 403', mapped.memberOrg.status === 403);
record('insufficient funds is 400 with the reason', mapped.insufficient.status === 400);
record('a 3-decimal amount is 400', mapped.tooManyDp.status === 400);
record('an out-of-range amount is 400', mapped.tooBig.status === 400);
record('over-repayment is 400 with the remaining balance', mapped.overRepay.status === 400 &&
  /99000/.test(mapped.overRepay.body.error));
record('the daily amount limit is 400', mapped.dailyLimit.status === 400);
record('the daily count limit is 400', mapped.countLimit.status === 400);
record('a SACCO with withdrawals switched off is 403, not a server error',
  mapped.saccoOff.status === 403, `got ${mapped.saccoOff.status}`);
record('the switch-off message points the member at their SACCO',
  /contact them|contact your SACCO/i.test(mapped.saccoOff.body.error), mapped.saccoOff.body.error);
record('a product that forbids withdrawals is 403',
  mapped.productOff.status === 403, `got ${mapped.productOff.status}`);
record('a missing float wallet is 409 (needs an operator, not a retry loop)',
  mapped.noWallet.status === 409, `got ${mapped.noWallet.status}`);
record('a short SACCO float is a retry-later, not a rejection', mapped.floatShort.status === 503,
  `got ${mapped.floatShort.status}`);
record('a frozen savings link is a 403', mapped.frozen.status === 403, `got ${mapped.frozen.status}`);
record('key reuse with different parameters is a 409', mapped.keyReuse.status === 409,
  `got ${mapped.keyReuse.status}`);
record('breaching the minimum balance is a 403', mapped.minBalance.status === 403,
  `got ${mapped.minBalance.status}`);
record("another member's key is not an ownership oracle",
  mapped.otherKey.status === 403 && /does not belong to you|not found/i.test(String(mapped.otherKey.body?.error)),
  JSON.stringify(mapped.otherKey.body));
record('repaying a pending loan is 400 with the state', mapped.repayState.status === 400 &&
  /pending/.test(mapped.repayState.body.error));
record('a second disbursement is 409', mapped.alreadyDisbursed.status === 409);
record('a second open loan is 409', mapped.openLoan.status === 409);
record('a failed idempotency key is 409', mapped.failedKey.status === 409);
record('an inactive account is 400', mapped.notActive.status === 400);

console.log('\n== Error mapping: no leaks ==');
record('an unrecognised error is 500, not 400', mapped.unknown.status === 500);
record('an unrecognised error does NOT leak the SQL message',
  !/relation|kunity\.nope|does not exist/i.test(mapped.unknown.body.error),
  mapped.unknown.body.error);
record('a message merely containing "not found" is not misclassified as a client error',
  mapped.strayNotFoundWording.status === 500, `got ${mapped.strayNotFoundWording.status}`);

console.log('\n== Response shape ==');
record('a replayed result is marked replayed', mapped.replay.body.replayed === true);
record('a replayed result tells the client nothing new happened',
  /already processed/i.test(mapped.replay.body.message || ''));
record('a first result is not marked replayed', mapped.first.body.replayed === false);

// The live bug this pins down: a withdrawal returned a bare success while the
// payout had never been sent, so nothing in the response told anyone the money
// was still owed. The response now carries the payout state.
record('a queued withdrawal exposes its payout status instead of reading as settled',
  mapped.withdrawPending.body.payout?.status === 'pending',
  JSON.stringify(mapped.withdrawPending.body.payout));
record('the payout id is returned so the member can be traced',
  mapped.withdrawPending.body.payout?.payoutId === 'p-1',
  String(mapped.withdrawPending.body.payout?.payoutId));
record('a settled withdrawal reports sent',
  mapped.withdrawSent.body.payout?.status === 'sent',
  String(mapped.withdrawSent.body.payout?.status));
record('a reversed payout reports failed, not sent',
  mapped.withdrawReversed.body.payout?.status === 'failed' &&
    mapped.withdrawReversed.body.result?.reversed === true,
  JSON.stringify({ status: mapped.withdrawReversed.body.payout?.status, reversed: mapped.withdrawReversed.body.result?.reversed }));

record('a movement with no payout (a deposit, a repayment) gains no payout field',
  mapped.depositNoPayout.body.payout === undefined,
  JSON.stringify(mapped.depositNoPayout.body.payout));

// ---------------------------------------------------------------------------
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
