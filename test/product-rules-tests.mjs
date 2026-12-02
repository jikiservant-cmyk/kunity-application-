/**
 * Unit tests for lib/product-rules.ts (Node TypeScript type stripping).
 * Run: node test/product-rules-tests.mjs
 */
import assert from 'node:assert/strict';
import { validateSavingsProduct, validateLoanProduct } from '../lib/product-rules.ts';

const cases = [
  ['savings: valid product', () => validateSavingsProduct({ name: '  Child  Savings ', interestRate: '6.5', minBalance: 0, allowsWithdrawals: false, depositFrequency: 'weekly', contributionAmount: 2000 }),
    (r) => r.ok && r.value.name === 'Child Savings' && r.value.interest_rate === 6.5 && r.value.allows_withdrawals === false && r.value.deposit_frequency === 'weekly'],
  ['savings: name too short', () => validateSavingsProduct({ name: 'A', interestRate: 5, depositFrequency: 'weekly' }), (r) => !r.ok && /name/.test(r.error)],
  ['savings: rate above 100', () => validateSavingsProduct({ name: 'Plan', interestRate: 150, depositFrequency: 'weekly' }), (r) => !r.ok && /Interest rate/.test(r.error)],
  ['savings: negative rate', () => validateSavingsProduct({ name: 'Plan', interestRate: -1, depositFrequency: 'weekly' }), (r) => !r.ok],
  ['savings: non-numeric rate', () => validateSavingsProduct({ name: 'Plan', interestRate: 'abc', depositFrequency: 'weekly' }), (r) => !r.ok],
  ['savings: unknown frequency', () => validateSavingsProduct({ name: 'Plan', interestRate: 5, depositFrequency: 'yearly' }), (r) => !r.ok && /frequency/.test(r.error)],
  ['savings: monthly plan allowed', () => validateSavingsProduct({ name: 'Plan', interestRate: 5, depositFrequency: 'monthly', contributionAmount: 5000 }), (r) => r.ok && r.value.deposit_frequency === 'monthly' && r.value.contribution_amount === 5000],
  ['savings: missing contribution rejected', () => validateSavingsProduct({ name: 'Plan', interestRate: 5 }), (r) => !r.ok && /contribution/i.test(r.error)],
  ['savings: zero contribution rejected', () => validateSavingsProduct({ name: 'Plan', interestRate: 5, contributionAmount: 0 }), (r) => !r.ok],
  ['savings: fractional cent rejected', () => validateSavingsProduct({ name: 'Plan', interestRate: 5, contributionAmount: 2.001 }), (r) => !r.ok],
  ['savings: frequency defaults to weekly', () => validateSavingsProduct({ name: 'Plan', interestRate: 5, contributionAmount: 2000 }), (r) => r.ok && r.value.deposit_frequency === 'weekly'],
  ['savings: withdrawals default allowed', () => validateSavingsProduct({ name: 'Plan', interestRate: 5, depositFrequency: 'weekly', contributionAmount: 2000 }), (r) => r.ok && r.value.allows_withdrawals === true],
  ['savings: negative minimum balance', () => validateSavingsProduct({ name: 'Plan', interestRate: 5, minBalance: -10, depositFrequency: 'weekly' }), (r) => !r.ok],
  ['loan: valid product', () => validateLoanProduct({ termMonths: 6, name: 'Development Loan', interestRate: 12, minAmount: 100000, maxAmount: '2000000' }),
    (r) => r.ok && r.value.max_principal === 2000000 && r.value.min_principal === 100000 && r.value.term_months === 6],
  ['loan: max below min', () => validateLoanProduct({ termMonths: 6, name: 'Bad', interestRate: 5, minAmount: 500, maxAmount: 100 }), (r) => !r.ok && /cannot be less/.test(r.error)],
  ['loan: zero maximum', () => validateLoanProduct({ termMonths: 6, name: 'Bad', interestRate: 5, maxAmount: 0 }), (r) => !r.ok],
  ['loan: missing maximum means no upper limit (NULL)', () => validateLoanProduct({ termMonths: 6, name: 'Open', interestRate: 5 }), (r) => r.ok && r.value.max_principal === null && r.value.min_principal === 0],
  ['loan: negative maximum refused', () => validateLoanProduct({ termMonths: 6, name: 'Bad', interestRate: 5, maxAmount: -5 }), (r) => !r.ok],
  ['loan: name with only spaces', () => validateLoanProduct({ termMonths: 6, name: '   ', interestRate: 5, maxAmount: 1000 }), (r) => !r.ok],
  ['loan: missing term refused', () => validateLoanProduct({ name: 'Open', interestRate: 5 }), (r) => !r.ok && /term/i.test(r.error)],
  ['loan: fractional term refused', () => validateLoanProduct({ name: 'Open', interestRate: 5, termMonths: 1.5 }), (r) => !r.ok && /term/i.test(r.error)],
  ['loan: zero term refused', () => validateLoanProduct({ name: 'Open', interestRate: 5, termMonths: 0 }), (r) => !r.ok && /term/i.test(r.error)],
  ['loan: term over 360 refused', () => validateLoanProduct({ name: 'Open', interestRate: 5, termMonths: 361 }), (r) => !r.ok && /term/i.test(r.error)],
  ['loan: name not a string', () => validateLoanProduct({ termMonths: 6, name: 12, interestRate: 5, maxAmount: 1000 }), (r) => !r.ok],
];

let failed = 0;
for (const [name, make, check] of cases) {
  try {
    const r = make();
    assert.ok(check(r), JSON.stringify(r));
    console.log(`  ✅ PASS  ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ❌ FAIL  ${name}\n      ${e.message}`);
  }
}
console.log(`\nRESULTS: ${cases.length - failed}/${cases.length} passed`);
process.exit(failed ? 1 : 0);
