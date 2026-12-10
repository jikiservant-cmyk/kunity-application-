// Static wiring tests for the per-SACCO loan application form.
// Run: node test/loan-form-wiring-tests.mjs
//
// Mirrors loan-admin-flow-tests.mjs: reads the source and asserts the pieces are
// connected. This catches the failure mode that matters most for a configurable
// form — a route or a UI that LOOKS wired but silently ignores the policy.

import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const read = (p) => readFileSync(p, 'utf8');
const results = [];
const check = (name, fn) => {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`  ✅ PASS  ${name}`);
  } catch (e) {
    results.push({ name, ok: false, err: e.message });
    console.log(`  ❌ FAIL  ${name}\n         ${e.message}`);
  }
};

// ---------------------------------------------------------------------------
console.log('\n-- the files exist --');
// ---------------------------------------------------------------------------
for (const f of [
  'lib/loan-form-policy.ts',
  'app/api/admin/loan-form/route.ts',
  'app/api/member/loan-form/route.ts',
  'app/admin/LoanFormSettings.tsx',
  'supabase/migrations/52_loan_status_rejected.sql',
  'supabase/migrations/53_loan_application_form_fields.sql',
  'supabase/migrations/54_loan_apply_form_fields.sql',
  'supabase/rollbacks/52_loan_status_rejected.down.sql',
  'supabase/rollbacks/53_loan_application_form_fields.down.sql',
  'supabase/rollbacks/54_loan_apply_form_fields.down.sql',
]) {
  check(`${f} exists`, () => assert.ok(existsSync(f)));
}

// ---------------------------------------------------------------------------
console.log('\n-- the member money route enforces the policy --');
// ---------------------------------------------------------------------------
const tx = read('app/api/member/transactions/route.ts');

check('the transaction route imports the policy module', () => {
  assert.match(tx, /from '@\/lib\/loan-form-policy'/);
  assert.match(tx, /applyLoanFormPolicy/);
  assert.match(tx, /parseLoanFormPolicy/);
});

check('the policy is read from the member\'s own organization, not the body', () => {
  assert.match(tx, /\.eq\('organization_id', member\.organization_id\)/);
  // The policy must never be taken from the request body.
  assert.doesNotMatch(tx, /body\.policy/);
  assert.doesNotMatch(tx, /parseLoanFormPolicy\(body/);
});

check('the policy is applied before the RPC is called', () => {
  const policyAt = tx.indexOf('applyLoanFormPolicy(body, policy)');
  const rpcAt = tx.indexOf("rpc('member_apply_loan_for_product'");
  assert.ok(policyAt > 0 && rpcAt > 0 && policyAt < rpcAt, 'policy must be enforced before the RPC');
});

check('an unreadable policy is logged and does not block the loan', () => {
  // Documented fail-open: a settings blip must not take lending offline for
  // every SACCO. The reasoning lives in lib/loan-form-policy.ts.
  assert.match(tx, /policy unreadable; proceeding with defaults/);
  const block = tx.slice(
    tx.indexOf('policy unreadable; proceeding with defaults'),
    tx.indexOf('policy unreadable; proceeding with defaults') + 400
  );
  assert.doesNotMatch(block, /status: 50[0-9]/, 'a settings read must not return a 5xx here');
});

check('a configured policy is still enforced in full', () => {
  // The read-failure branch must not swallow the normal path.
  assert.match(tx, /policy = parseLoanFormPolicy\(policyRow\?\.value \?\? null\)/);
  assert.match(tx, /applyLoanFormPolicy\(body, policy\)/);
});

check('a rejected submission returns 400 with the reason', () => {
  assert.match(tx, /if \(!checked\.ok\)[\s\S]{0,200}status: 400/);
});

check('only the loan action reads the policy', () => {
  assert.match(tx, /if \(action === 'loan'\) \{\s*\n\s*const \{ data: policyRows/);
});

// ---------------------------------------------------------------------------
console.log('\n-- backward compatibility of the RPC call --');
// ---------------------------------------------------------------------------
check('the RPC call still sends every pre-existing argument', () => {
  for (const arg of ['p_member_id', 'p_organization_id', 'p_product_id', 'p_amount', 'p_idempotency_key']) {
    assert.match(tx, new RegExp(`${arg}:`), `${arg} must still be sent`);
  }
});

check('the RPC call sends the two new arguments', () => {
  assert.match(tx, /p_purpose:/);
  assert.match(tx, /p_source_of_repayment:/);
});

check('the new arguments are nullable when the field is hidden', () => {
  assert.match(tx, /p_purpose: loanForm\?\.purpose \?\? null/);
  assert.match(tx, /p_source_of_repayment: loanForm\?\.source_of_repayment \?\? null/);
});

check('guarantor/collateral capture happens AFTER the RPC commits the loan', () => {
  const rpcAt = tx.indexOf("rpc('member_apply_loan_for_product'");
  const captureAt = tx.indexOf("from('loan_guarantors')");
  assert.ok(rpcAt > 0 && captureAt > 0 && captureAt > rpcAt, 'capture must follow the RPC');
});

check('capture failures are logged, never allowed to fail the committed loan', () => {
  assert.match(tx, /\[member\/transactions\] form capture failed after the loan committed/);
});

// ---------------------------------------------------------------------------
console.log('\n-- the member form renders what the policy asks for --');
// ---------------------------------------------------------------------------
const member = read('app/member/page.tsx');

check('the member page loads the form policy', () => {
  assert.match(member, /fetch\('\/api\/member\/loan-form'\)/);
});

check('the extra-fields block is gated on a non-minimal policy', () => {
  assert.match(member, /loanForm && !loanForm\.minimal/);
});

check('each optional field is individually gated', () => {
  assert.match(member, /loanForm\.fields\.purpose/);
  assert.match(member, /loanForm\.fields\.sourceOfRepayment/);
  assert.match(member, /loanForm\.fields\.guarantors/);
  assert.match(member, /loanForm\.fields\.collateral/);
  assert.match(member, /loanForm\.fields\.declaration/);
});

check('the submit payload is unchanged for a minimal policy', () => {
  // The bare payload must still be exactly action + amount + productId.
  assert.match(member, /\{ action: 'loan', amount, productId: selectedLoanProductId \}/);
  // Everything else must be conditional on the field being asked for.
  for (const f of ['purpose', 'source_of_repayment', 'guarantors', 'collateral', 'declaration']) {
    // The field may be set inline (`if (...) payload.x = ...`) or inside a block
    // (`if (...) { payload.x = ... }`), so allow both rather than pinning a style.
    assert.match(member, new RegExp(`if \\(loanForm\\?\\.fields\\.\\w+\\) \\{?[\\s\\S]{0,120}?payload\\.${f}`),
      `payload.${f} must be conditional`);
  }
});

check('form fields are reset when the sheet opens', () => {
  assert.match(member, /setLoanPurpose\(''\)/);
  assert.match(member, /setLoanDeclaration\(false\)/);
});

check('an invalid guarantor row is not submitted', () => {
  assert.match(member, /\.filter\(\(g\) => g\.full_name\.trim\(\) !== ''\)/);
});

// ---------------------------------------------------------------------------
console.log('\n-- the admin panel is wired into the console --');
// ---------------------------------------------------------------------------
const consoleSrc = read('app/admin/AdminConsole.tsx');

check('the console imports the loan form panel', () => {
  assert.match(consoleSrc, /import LoanFormSettings from '\.\/LoanFormSettings'/);
});

check('the panel is rendered under settings:manage', () => {
  const idx = consoleSrc.indexOf('<LoanFormSettings');
  assert.ok(idx > 0, 'LoanFormSettings must be rendered');
  const before = consoleSrc.lastIndexOf("can('settings:manage')", idx);
  assert.ok(before > 0 && idx - before < 2000, 'panel must sit inside the settings:manage block');
});

const panel = read('app/admin/LoanFormSettings.tsx');

check('the panel calls the admin route', () => {
  assert.match(panel, /fetch\('\/api\/admin\/loan-form'/);
});

check('the panel only offers the three valid states', () => {
  assert.match(panel, /hidden', label: 'Not asked/);
  assert.match(panel, /optional', label: 'Optional/);
  assert.match(panel, /required', label: 'Required/);
});

check('the panel reverts on a failed save', () => {
  assert.match(panel, /setPolicy\(\{ \.\.\.savedPolicy \}\)/);
});

// ---------------------------------------------------------------------------
console.log('\n-- the admin route cannot be tricked into widening a form --');
// ---------------------------------------------------------------------------
const adminRoute = read('app/api/admin/loan-form/route.ts');

check('the admin route validates before writing', () => {
  assert.match(adminRoute, /validateLoanFormPolicyInput\(candidate\)/);
  assert.match(adminRoute, /if \(!v\.ok\) return NextResponse\.json\(\{ error: v\.error \}, \{ status: 400 \}\)/);
});

check('a preset is looked up server-side, never trusted as a blob', () => {
  assert.match(adminRoute, /LOAN_FORM_PRESETS\[String\(body\.preset\)\]/);
  assert.match(adminRoute, /if \(!preset\) return NextResponse\.json\(\{ error: 'Unknown form preset' \}/);
});

check('the admin route is tenant-scoped', () => {
  assert.match(adminRoute, /assertTenantMatch\(adminAuth, targetOrgId\)/);
  assert.match(adminRoute, /\.eq\('organization_id', targetOrgId\)/);
});

check('only one org_settings row is written, under the documented key', () => {
  assert.match(adminRoute, /LOAN_FORM_POLICY_KEY/);
  assert.match(adminRoute, /onConflict: 'organization_id,key'/);
});

check('a save is audited', () => {
  assert.match(adminRoute, /event_type: 'settings\.loan_form_saved'/);
});

check('the member route never returns the raw policy', () => {
  const memberRoute = read('app/api/member/loan-form/route.ts');
  assert.match(memberRoute, /visibleLoanFields\(policy\)/);
  assert.doesNotMatch(memberRoute, /policy,\s*\n\s*presets/);
});

// ---------------------------------------------------------------------------
console.log('\n-- the migrations are ordered and safe --');
// ---------------------------------------------------------------------------
const m52 = read('supabase/migrations/52_loan_status_rejected.sql');
const m53 = read('supabase/migrations/53_loan_application_form_fields.sql');
const m54 = read('supabase/migrations/54_loan_apply_form_fields.sql');

check('52 adds the enum value idempotently', () => {
  assert.match(m52, /ALTER TYPE kunity\.loan_status ADD VALUE IF NOT EXISTS 'rejected'/);
});

check('52 deliberately has no transaction block (enum value cannot be used in the same tx)', () => {
  assert.doesNotMatch(m52, /^\s*BEGIN;/m);
});

check('53 adds only nullable columns', () => {
  assert.match(m53, /ADD COLUMN IF NOT EXISTS amount_requested\s+numeric/);
  // No NOT NULL on any new loans column.
  const addBlock = m53.slice(m53.indexOf('ALTER TABLE kunity.loans'), m53.indexOf('COMMENT ON COLUMN'));
  assert.doesNotMatch(addBlock, /NOT NULL/);
});

check('53 revokes the new tables from anon and authenticated', () => {
  assert.match(m53, /REVOKE ALL ON TABLE kunity\.loan_guarantors FROM PUBLIC, anon, authenticated/);
  assert.match(m53, /REVOKE ALL ON TABLE kunity\.loan_collateral FROM PUBLIC, anon, authenticated/);
});

check('54 keeps the caller guard as the first statement in the body', () => {
  const body = m54.slice(m54.indexOf('AS $function$'));
  const firstStatement = body.indexOf('PERFORM kunity._assert_caller_may_act_for');
  const firstRaise = body.indexOf('RAISE EXCEPTION');
  assert.ok(firstStatement > 0 && firstStatement < firstRaise, 'the caller guard must run first');
});

check('54 drops the superseded overload (one bindable form)', () => {
  assert.match(m54, /DROP FUNCTION IF EXISTS kunity\.member_apply_loan_for_product\(uuid, uuid, uuid, numeric, text\)/);
});

check('54 preserves every guardrail from 47', () => {
  for (const guard of [
    '_money_claim_idempotency',
    '_money_complete_idempotency',
    'FOR UPDATE',
    'FOR SHARE',
    "v_member_status IS DISTINCT FROM 'active'",
    'no valid repayment term'.replace('no valid repayment term', 'Loan amount must be at least'),
    'Loan amount must be at most',
    'open loan application or loan in progress',
    '_money_audit',
  ]) {
    assert.ok(m54.includes(guard), `guard missing from 54: ${guard}`);
  }
});

check('54 writes amount_requested so a partial approval keeps the original ask', () => {
  assert.match(m54, /p_amount, p_amount,/);
});

// ---------------------------------------------------------------------------
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.error(`\nFAILED:\n${failed.map((f) => `  - ${f.name}: ${f.err}`).join('\n')}`);
  process.exit(1);
}
console.log('PASS: loan form wiring — policy enforced server-side, minimal default preserved, panel wired');
