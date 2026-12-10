// Unit tests for lib/loan-form-policy.ts
// Run: node test/loan-form-policy-tests.mjs
//
// These pin the two properties that matter most:
//
//   1. BACKWARD COMPATIBILITY — a SACCO that never configures the form keeps
//      exactly today's behaviour. Not "similar to", identical.
//   2. A CLIENT CANNOT RELAX ITS OWN FORM — hidden fields are ignored, required
//      fields are refused, and the policy always comes from the server.

import {
  LOAN_FORM_DEFAULTS,
  LOAN_FORM_PRESETS,
  LOAN_FORM_FIELD_ORDER,
  parseLoanFormPolicy,
  serializeLoanFormPolicy,
  validateLoanFormPolicyInput,
  applyLoanFormPolicy,
  visibleLoanFields,
  isMinimalPolicy,
} from '../lib/loan-form-policy.ts';

const results = [];
const record = (name, pass, detail = '') => {
  results.push({ name, pass });
  console.log(`  ${pass ? '✅ PASS' : '❌ FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

// ---------------------------------------------------------------------------
console.log('\n-- defaults reproduce today\'s form exactly --');
{
  record('default policy is minimal', isMinimalPolicy(LOAN_FORM_DEFAULTS));
  record('purpose hidden by default', LOAN_FORM_DEFAULTS.purpose === 'hidden');
  record('source of repayment hidden by default', LOAN_FORM_DEFAULTS.source_of_repayment === 'hidden');
  record('guarantors hidden by default', LOAN_FORM_DEFAULTS.guarantors === 'hidden');
  record('collateral hidden by default', LOAN_FORM_DEFAULTS.collateral === 'hidden');
  record('declaration hidden by default', LOAN_FORM_DEFAULTS.declaration === 'hidden');

  // The whole point: a client that sends ONLY what today's form sends must be
  // accepted under the default policy.
  const legacy = applyLoanFormPolicy({ productId: 'x', amount: 5000 }, LOAN_FORM_DEFAULTS);
  record('a legacy body (product + amount only) is accepted', legacy.ok, legacy.ok ? '' : legacy.error);
  if (legacy.ok) {
    record('no purpose is invented', legacy.value.purpose === null);
    record('no guarantors are invented', legacy.value.guarantors.length === 0);
    record('no collateral is invented', legacy.value.collateral === null);
    record('declaration defaults to not accepted', legacy.value.declarationAccepted === false);
  }

  const visible = visibleLoanFields(LOAN_FORM_DEFAULTS);
  record('default visible fields are all false',
    !visible.purpose && !visible.sourceOfRepayment && !visible.guarantors && !visible.collateral && !visible.declaration);
}

// ---------------------------------------------------------------------------
console.log('\n-- a stored policy cannot be malformed into something wider --');
{
  record('null falls back to defaults', isMinimalPolicy(parseLoanFormPolicy(null)));
  record('undefined falls back to defaults', isMinimalPolicy(parseLoanFormPolicy(undefined)));
  record('empty string falls back to defaults', isMinimalPolicy(parseLoanFormPolicy('')));
  record('broken JSON falls back to defaults', isMinimalPolicy(parseLoanFormPolicy('{not json')));
  record('an array falls back to defaults', isMinimalPolicy(parseLoanFormPolicy([1, 2, 3])));
  record('a number falls back to defaults', isMinimalPolicy(parseLoanFormPolicy(42)));

  // An unknown field must never appear on the parsed policy.
  const withUnknown = parseLoanFormPolicy({ purpose: 'required', evil_field: 'required' });
  record('an unknown key is dropped', !('evil_field' in withUnknown));
  record('a known key is honoured', withUnknown.purpose === 'required');

  // An invalid state must not be taken as "required".
  const badState = parseLoanFormPolicy({ purpose: 'REQUIRED', collateral: 'yes', guarantors: null });
  record('an invalid state falls back to that field\'s default', isMinimalPolicy(badState),
    JSON.stringify(badState));

  // JSON-string form (what org_settings.value actually holds).
  const asString = parseLoanFormPolicy(serializeLoanFormPolicy(LOAN_FORM_PRESETS.full.policy));
  record('a JSON string round-trips', asString.collateral === 'required' && asString.guarantorCount === 2);

  const oneGuarantor = parseLoanFormPolicy({ guarantors: 'required', guarantorCount: '1' });
  record('guarantorCount "1" (string from a select) is honoured', oneGuarantor.guarantorCount === 1);
  const bogusCount = parseLoanFormPolicy({ guarantors: 'required', guarantorCount: 9 });
  record('an out-of-range guarantorCount stays 2', bogusCount.guarantorCount === 2);
}

// ---------------------------------------------------------------------------
console.log('\n-- admin validation is strict where parsing is lenient --');
{
  const ok = validateLoanFormPolicyInput({ purpose: 'required', guarantors: 'optional' });
  record('a valid payload is accepted', ok.ok, ok.ok ? '' : ok.error);
  record('omitted fields stay at their default', ok.ok && ok.value.collateral === 'hidden');

  const bad = validateLoanFormPolicyInput({ purpose: 'mandatory' });
  record('an unknown state is rejected', !bad.ok);
  record('the rejection names the state set', !bad.ok && /required, optional, hidden/.test(bad.error));

  const badCount = validateLoanFormPolicyInput({ guarantors: 'required', guarantorCount: 3 });
  record('guarantorCount 3 is rejected', !badCount.ok);

  record('a non-object is rejected', !validateLoanFormPolicyInput('nope').ok);
  record('an array is rejected', !validateLoanFormPolicyInput([]).ok);

  // Hiding guarantors while asking for a count: the count is neutralised.
  const conflicting = validateLoanFormPolicyInput({ guarantors: 'hidden', guarantorCount: 1 });
  record('hiding guarantors neutralises guarantorCount',
    conflicting.ok && conflicting.value.guarantorCount === LOAN_FORM_DEFAULTS.guarantorCount);

  record('every preset validates', Object.values(LOAN_FORM_PRESETS).every((p) => validateLoanFormPolicyInput(p.policy).ok));
  record('there are 4 presets', Object.keys(LOAN_FORM_PRESETS).length === 4);
  record('preset fields are all known', Object.values(LOAN_FORM_PRESETS).every((p) =>
    LOAN_FORM_FIELD_ORDER.every((f) => ['required', 'optional', 'hidden'].includes(p.policy[f]))));
}

// ---------------------------------------------------------------------------
console.log('\n-- required means required --');
{
  const required = LOAN_FORM_PRESETS.full.policy;

  const missing = applyLoanFormPolicy({ amount: 5000 }, required);
  record('a required purpose cannot be omitted', !missing.ok);
  record('the error names the field', !missing.ok && /Purpose of the loan/i.test(missing.error));

  const blank = applyLoanFormPolicy({ purpose: '   ', amount: 5000 }, required);
  record('a whitespace-only purpose is treated as missing', !blank.ok);

  const onlyPurpose = applyLoanFormPolicy({ purpose: 'School fees', amount: 5000 }, required);
  record('source of repayment is the next refusal', !onlyPurpose.ok && /Source of repayment/i.test(onlyPurpose.error));

  const withRepayment = applyLoanFormPolicy(
    { purpose: 'School fees', source_of_repayment: 'Salary', amount: 5000 },
    required
  );
  record('guarantors are the next refusal', !withRepayment.ok && /guarantor/i.test(withRepayment.error));

  const oneGuarantor = applyLoanFormPolicy(
    {
      purpose: 'School fees',
      source_of_repayment: 'Salary',
      guarantors: [{ full_name: 'Jane Doe', phone: '0772123456' }],
      amount: 5000,
    },
    required
  );
  record('one guarantor is not enough when two are required', !oneGuarantor.ok);
  record('the refusal is specific about the shortfall',
    !oneGuarantor.ok && /requires 2 guarantors/.test(oneGuarantor.error) && /1 provided/.test(oneGuarantor.error));

  const noCollateral = applyLoanFormPolicy(
    {
      purpose: 'School fees',
      source_of_repayment: 'Salary',
      guarantors: [{ full_name: 'Jane Doe' }, { full_name: 'John Doe' }],
      amount: 5000,
    },
    required
  );
  record('collateral is required in the full preset', !noCollateral.ok && /Collateral/i.test(noCollateral.error));

  const noDeclaration = applyLoanFormPolicy(
    {
      purpose: 'School fees',
      source_of_repayment: 'Salary',
      guarantors: [{ full_name: 'Jane Doe' }, { full_name: 'John Doe' }],
      collateral: { collateral_type: 'Motorcycle', description: 'Bajaj Boxer, UFH 123A' },
      amount: 5000,
    },
    required
  );
  record('the declaration must be ticked', !noDeclaration.ok && /declaration/i.test(noDeclaration.error));

  const complete = applyLoanFormPolicy(
    {
      purpose: 'School fees',
      source_of_repayment: 'Salary',
      guarantors: [
        { full_name: 'Jane Doe', membership_number: 'M-1', national_id: 'CM1234567ABC', phone: '0772123456' },
        { full_name: 'John Doe' },
      ],
      collateral: {
        collateral_type: 'Motorcycle',
        description: 'Bajaj Boxer, UFH 123A',
        estimated_value: '1500000',
        owner_name: 'Jane Doe',
        location: 'Kampala',
      },
      declaration: true,
      amount: 5000,
    },
    required
  );
  record('a complete full-form submission is accepted', complete.ok, complete.ok ? '' : complete.error);
  if (complete.ok) {
    record('both guarantors are kept', complete.value.guarantors.length === 2);
    record('guarantor details are preserved', complete.value.guarantors[0].national_id === 'CM1234567ABC');
    record('an invalid guarantor phone is dropped, not fatal', complete.value.guarantors[1].phone === null);
    record('collateral value is parsed as a number', complete.value.collateral.estimated_value === 1500000);
    record('the declaration is recorded', complete.value.declarationAccepted === true);
  }
}

// ---------------------------------------------------------------------------
console.log('\n-- hidden means ignored, never rejected --');
{
  // An admin hides collateral while a client still posts it: accept, store nothing.
  const hiddenButSent = applyLoanFormPolicy(
    { collateral: { collateral_type: 'Land', description: 'Plot 7' }, purpose: 'x' },
    LOAN_FORM_DEFAULTS
  );
  record('a hidden field sent by an old client does not fail the request', hiddenButSent.ok,
    hiddenButSent.ok ? '' : hiddenButSent.error);
  record('a hidden field is not stored', hiddenButSent.ok && hiddenButSent.value.collateral === null);

  // guarantorCount must not be enforced when guarantors are only optional.
  const optionalGuarantors = parseLoanFormPolicy({ guarantors: 'optional', guarantorCount: 2 });
  const noneProvided = applyLoanFormPolicy({}, optionalGuarantors);
  record('optional guarantors may be omitted entirely', noneProvided.ok);
  record('optional guarantors yield an empty list', noneProvided.ok && noneProvided.value.guarantors.length === 0);

  // A guarantor row with just a phone number is an empty slot, not a guarantor.
  const nameless = applyLoanFormPolicy(
    { guarantors: [{ phone: '0772123456' }] },
    parseLoanFormPolicy({ guarantors: 'optional' })
  );
  record('a nameless guarantor row is discarded', nameless.ok && nameless.value.guarantors.length === 0);
}

// ---------------------------------------------------------------------------
console.log('\n-- hostile input --');
{
  const full = LOAN_FORM_PRESETS.full.policy;

  const huge = 'x'.repeat(5000);
  const clamped = applyLoanFormPolicy(
    {
      purpose: huge,
      source_of_repayment: 'Salary',
      guarantors: [{ full_name: 'A' }, { full_name: 'B' }],
      collateral: { collateral_type: 'Land', description: 'Plot' },
      declaration: true,
    },
    full
  );
  record('over-long text is clamped, not rejected', clamped.ok && clamped.value.purpose.length === 500);

  const badPhone = applyLoanFormPolicy(
    {
      purpose: 'p', source_of_repayment: 's',
      guarantors: [{ full_name: 'A', phone: 'not-a-phone' }, { full_name: 'B' }],
      collateral: { collateral_type: 'Land', description: 'Plot' },
      declaration: true,
    },
    full
  );
  record('a malformed phone nulls the field rather than the application',
    badPhone.ok && badPhone.value.guarantors[0].phone === null);

  // A guarantor array that is not an array at all.
  const notArray = applyLoanFormPolicy(
    {
      purpose: 'p', source_of_repayment: 's', guarantors: 'nope',
      collateral: { collateral_type: 'Land', description: 'Plot' }, declaration: true,
    },
    full
  );
  record('a non-array guarantors value is refused as missing, not crashed',
    !notArray.ok && /guarantor/i.test(notArray.error));

  // Negative / NaN / absurd collateral values never become money.
  for (const bad of [-1, 'NaN', 'Infinity', 1e20, 'abc']) {
    const c = applyLoanFormPolicy(
      {
        purpose: 'p', source_of_repayment: 's',
        guarantors: [{ full_name: 'A' }, { full_name: 'B' }],
        collateral: { collateral_type: 'Land', description: 'Plot', estimated_value: bad },
        declaration: true,
      },
      full
    );
    record(`collateral value ${JSON.stringify(bad)} becomes null, not money`,
      c.ok && c.value.collateral.estimated_value === null);
  }

  // prototype pollution style keys must not leak onto the policy object.
  const proto = parseLoanFormPolicy(JSON.parse('{"__proto__":{"purpose":"required"}}'));
  record('__proto__ cannot widen the policy', proto.purpose === LOAN_FORM_DEFAULTS.purpose);
}

// ---------------------------------------------------------------------------
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.error(`\nFAILED:\n${failed.map((f) => `  - ${f.name}`).join('\n')}`);
  process.exit(1);
}
console.log('PASS: loan form policy — defaults preserve today\'s form, required is enforced, hidden is ignored');
