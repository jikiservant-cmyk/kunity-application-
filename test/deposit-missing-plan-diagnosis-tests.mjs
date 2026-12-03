/**
 * Live incident, 2026-12-03: a member with an ACTIVE savings plan was refused a
 * deposit with "Choose a savings plan before depositing."
 *
 * What the evidence showed:
 *   - the member's `member_savings` row was active, not deleted;
 *   - its `accounts` row was active, not deleted;
 *   - RLS let the browser read both, and the member app's own guard would have
 *     refused an empty selection with DIFFERENT wording before calling the API.
 *
 * So the member did choose a plan. The request simply reached the route without
 * `savingsMembershipId` — the signature of a stale client bundle — and the route
 * reported it as if the member had not chosen.
 *
 * This test pins the two properties that matter:
 *   1. the message no longer blames the member's selection;
 *   2. the response carries a stable machine code and the refusal is logged with
 *      enough context to tell a stale client from a data problem.
 *
 * Run: node test/deposit-missing-plan-diagnosis-tests.mjs
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const route = readFileSync(join(ROOT, 'app/api/payments/intent/route.ts'), 'utf8');

const results = [];
const record = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  console.log(`  ${pass ? '✅ PASS' : '❌ FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

console.log('== the deposit refusal no longer blames the member ==');

record(
  'the old message is gone',
  !route.includes('Choose a savings plan before depositing.'),
  route.includes('Choose a savings plan before depositing.') ? 'still present' : 'removed'
);

record(
  'the new message says the app is out of date',
  /Your app is out of date/.test(route) && /did not send the savings plan/.test(route),
  'wording'
);

record(
  'it promises no money was taken',
  /No money was taken/.test(route),
  'reassurance present'
);

console.log('\n== the refusal is diagnosable, not just readable ==');

record(
  'a stable machine code is returned',
  route.includes("code: 'DEPOSIT_PLAN_NOT_SENT'"),
  'DEPOSIT_PLAN_NOT_SENT'
);

record(
  'the route logs the member and organization',
  /\[payments\/intent\] deposit intent arrived without a usable savingsMembershipId/.test(route) &&
    /memberId: finalMemberId/.test(route) &&
    /organizationId: finalOrganizationId/.test(route),
  'context logged'
);

record(
  'it records what type/value actually arrived, so "absent" is distinguishable from "malformed"',
  /receivedType: typeof selected/.test(route) && /receivedValue:/.test(route),
  'receivedType / receivedValue'
);

record(
  'the user agent is logged, which is what identifies a stale bundle',
  /userAgent: req\.headers\.get\('user-agent'\)/.test(route),
  'user agent'
);

console.log('\n== the guards that must NOT have changed ==');

// The distinction matters: an INVALID id must still reach the real membership
// check, which verifies ownership. If the new message were returned for a
// well-formed but foreign id, the route would leak that the id was not theirs
// AND skip the tenant check.
record(
  'a well-formed id still goes through the ownership/tenant/active checks',
  /\.eq\('id', selected\)\.eq\('organization_id', finalOrganizationId\)\.eq\('member_id', finalMemberId\)/.test(route) &&
    /This savings plan is not available for deposits\./.test(route),
  'unchanged'
);

record(
  'the FIN-36 activation message is untouched and still distinct',
  route.includes('Open a savings plan first, then purchase the activation card.'),
  'distinct message'
);

record(
  'the refusal is still a 400 before any provider call',
  /DEPOSIT_PLAN_NOT_SENT[\s\S]{0,40}\},\s*\{ status: 400, headers: corsHeaders \}/.test(route),
  'status 400'
);

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) {
  console.log('\nFAILURES:');
  for (const f of failed) console.log(`  - ${f.name} (${f.detail})`);
  process.exit(1);
}
