/**
 * The wording a member gets when their payment is refused.
 *
 * WHY THIS SUITE EXISTS
 *
 *   Production showed one message for everything:
 *     "We could not start this payment. No money was taken from your phone —
 *      please check the details and try again, or contact your SACCO."
 *
 *   It was wrong in both directions:
 *
 *   1. LivePay rejected the collection because the SACCO's account number was
 *      unset. The member was told to "check the details" — blaming them for a
 *      configuration fault they cannot see or fix.
 *
 *   2. The static-IP proxy refused the tunnel (HTTP 402, vendor out of credit)
 *      and NaJiki answers 502 for that. Our `status >= 500` branch turned every
 *      5xx into "we could not confirm whether your payment started — do not
 *      retry", warning about a double charge on a payment that provably never
 *      left. That is a false alarm, and false alarms are how people learn to
 *      ignore the real ones.
 *
 *   NaJiki already classifies these (src/lib/payment-errors.ts). These tests
 *   hold us to reading that verdict, and — more importantly — hold us to NOT
 *   inventing certainty when the verdict is missing.
 *
 * Run: node test/provider-rejection-message-tests.mjs
 */
import {
  classifyProviderRejection,
  UNCERTAIN_MESSAGE,
} from '../lib/payments/provider-rejection.ts';

let passed = 0;
let failed = 0;
const failures = [];

function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ✅ PASS  ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ❌ FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/** The live failure recorded on payment_intents, verbatim. */
const LIVE_MISSING_FIELDS = {
  httpStatus: 422,
  body: {
    error: 'Payment provider rejected collection: Missing required fields',
    code: 'PAYMENT_PROVIDER_REJECTED',
    retryable: false,
    failureReason: 'Missing required fields',
    hint: 'PIN not sent — verify SACCO LivePay Account Number + API Key in Setup and phone number.',
  },
};

/** The live failure recorded on payment_intents, verbatim. */
const LIVE_PROXY_402 = {
  httpStatus: 502,
  body: {
    error:
      'Payment infrastructure failure — static IP proxy refused the tunnel, so LivePay was never contacted: ' +
      'Static IP proxy error via LIVEPAY_PROXY_URL → 45.38.107.97:6014: CONNECT failed (HTTP/1.1 402 Payment Required).',
    code: 'PAYMENT_STATIC_PROXY_UNAVAILABLE',
    retryable: true,
    hint: 'NOT a LivePay rejection and NOT SACCO credentials. HTTP 402 means the proxy vendor account is out of credits.',
  },
};

console.log('== 1. The two failures that actually happened in production ==');

{
  const r = classifyProviderRejection(LIVE_MISSING_FIELDS);
  check('a provider rejection is classified as provider-rejected', r.class === 'provider-rejected', r.class);
  check('  ...it is NOT presented as a member mistake', !/check the details and try again/i.test(r.memberMessage), r.memberMessage);
  check('  ...it tells the member to contact their SACCO', /contact your SACCO/i.test(r.memberMessage));
  check('  ...it promises no money was taken', /No money was taken/i.test(r.memberMessage));
  check('  ...and it is a proven non-charge', r.definiteNonCharge === true);
  check('  ...operators get the account-number hint', /account number/i.test(r.operatorHint ?? ''), r.operatorHint);
  check('  ...the gateway code is preserved', r.code === 'PAYMENT_PROVIDER_REJECTED');
}

{
  const r = classifyProviderRejection(LIVE_PROXY_402);
  check('a proxy refusal is classified as proxy-unavailable', r.class === 'proxy-unavailable', r.class);
  check(
    '  ...the member is NOT told the outcome is unknown',
    !/could not confirm/i.test(r.memberMessage),
    r.memberMessage
  );
  check('  ...the member is told it was not started', /not started/i.test(r.memberMessage));
  check('  ...and told no money was taken', /No money was taken/i.test(r.memberMessage));
  check('  ...it is safe to retry, because LivePay was never contacted', r.retryable === true);
  check('  ...operators are told it is the proxy, not credentials', /proxy/i.test(r.operatorHint ?? ''), r.operatorHint);
  check('  ...HTTP 402 is explained', /402|credit/i.test(r.operatorHint ?? ''));
}

console.log('== 2. 502 must not become a double-charge warning ==');

{
  // THE REGRESSION: every 5xx used to become UNCERTAIN_MESSAGE.
  const r = classifyProviderRejection(LIVE_PROXY_402);
  check('a 502 with a definite non-charge verdict is not uncertain', r.memberMessage !== UNCERTAIN_MESSAGE);
  check('  ...so "do not retry" is never shown for it', !/Do not retry/i.test(r.memberMessage), r.memberMessage);
}

{
  // A 502 with NO verdict must stay uncertain. This is the case where guessing
  // in the member's favour would invite a second charge.
  const r = classifyProviderRejection({ httpStatus: 502, body: { error: 'Bad Gateway' } });
  check('a 502 with no verdict stays uncertain', r.class === 'unknown', r.class);
  check('  ...and keeps the cautious wording', r.memberMessage === UNCERTAIN_MESSAGE);
  check('  ...and is explicitly NOT a proven non-charge', r.definiteNonCharge === false);
}

{
  const r = classifyProviderRejection({ httpStatus: 504, body: null });
  check('a 504 with an empty body stays uncertain', r.definiteNonCharge === false && r.memberMessage === UNCERTAIN_MESSAGE);
}

{
  const r = classifyProviderRejection({ httpStatus: 500, body: '<html>oops</html>' });
  check('a 500 with a non-object body stays uncertain', r.definiteNonCharge === false);
}

console.log('== 3. The other real verdicts ==');

{
  const r = classifyProviderRejection({
    httpStatus: 502,
    body: { error: 'gateway could not reach LivePay: ECONNREFUSED', code: 'PAYMENT_PROVIDER_UNREACHABLE', retryable: true },
  });
  check('provider-unreachable is a proven non-charge', r.class === 'provider-unreachable' && r.definiteNonCharge);
  check('  ...and is retryable', r.retryable === true);
}

{
  const r = classifyProviderRejection({
    httpStatus: 409,
    body: { error: 'This API key belongs to tenant "kun-sac" and cannot collect for "lun-sac".', code: 'TENANT_KEY_SCOPE_MISMATCH' },
  });
  check('a tenant scope mismatch is not the member\'s fault', r.class === 'tenant-scope-mismatch');
  check('  ...and is not retryable', r.retryable === false);
  check('  ...and mentions the SACCO', /contact your SACCO/i.test(r.memberMessage));
}

{
  const r = classifyProviderRejection({
    httpStatus: 400,
    body: { error: 'Invalid destination number: not a Ugandan mobile', code: 'PAYMENT_PHONE_INVALID' },
  });
  check('a bad phone number IS the member\'s to fix', r.class === 'validation' && r.retryable);
  check('  ...and says so plainly', /phone number/i.test(r.memberMessage), r.memberMessage);
}

{
  const r = classifyProviderRejection({
    httpStatus: 400,
    body: {
      error: 'Application "sacco" requires a tenantCode for tenant collections.',
      hint: 'If this SACCO has only one branch/tenant, the gateway now auto-resolves it.',
    },
  });
  check('a missing tenantCode is a configuration problem', r.class === 'configuration', r.class);
  check('  ...and is not blamed on the member', !/check the details/i.test(r.memberMessage));
  check('  ...and is proven non-charge', r.definiteNonCharge === true);
}

{
  const r = classifyProviderRejection({
    httpStatus: 503,
    body: {
      error: 'Tenant "kun-sac" has no active credentials configured for LivePay.',
    },
  });
  check('missing tenant credentials point the operator at Setup', /Setup|credentials/i.test(r.operatorHint ?? ''), r.operatorHint);
}

{
  const r = classifyProviderRejection({ httpStatus: 429, body: { error: 'Too many requests' } });
  check('rate limiting is retryable and charges nothing', r.class === 'rate-limited' && r.retryable && r.definiteNonCharge);
}

console.log('== 4. Old gateway builds (no machine code) ==');

{
  // Only the reason text is available — the proxy case must still be caught,
  // because misreading it as "unknown" is what produced the false alarm.
  const r = classifyProviderRejection({
    httpStatus: 502,
    body: { error: 'Static IP proxy error via LIVEPAY_PROXY_URL: CONNECT failed (HTTP/1.1 402 Payment Required)' },
  });
  check('the proxy is recognised from the reason text alone', r.class === 'proxy-unavailable', r.class);
  check('  ...and is still a proven non-charge', r.definiteNonCharge === true);
}

{
  const r = classifyProviderRejection({ httpStatus: 422, body: { error: 'Missing required fields' } });
  check('"Missing required fields" without a code is caught', r.definiteNonCharge === true);
  check('  ...and the account-number hint is attached', /account number/i.test(r.operatorHint ?? ''), r.operatorHint);
}

console.log('== 5. Never leak operator detail to a member ==');

{
  const cases = [
    LIVE_MISSING_FIELDS,
    LIVE_PROXY_402,
    { httpStatus: 400, body: { error: 'Application "sacco" requires a tenantCode for tenant collections.' } },
    { httpStatus: 409, body: { error: 'x', code: 'TENANT_KEY_SCOPE_MISMATCH' } },
    { httpStatus: 502, body: { error: 'Bad Gateway' } },
  ];
  const leaks = cases.filter((c) => {
    const r = classifyProviderRejection(c);
    return (
      /LIVEPAY_PROXY_URL|QUOTAGUARDSTATIC_URL|FIXIE_URL/.test(r.memberMessage) ||
      /accountNumber|tenantCode|API key|credentials/i.test(r.memberMessage)
    );
  });
  check('no member message contains env var names or credential terms', leaks.length === 0, JSON.stringify(leaks));
}

{
  const cases = [LIVE_MISSING_FIELDS, LIVE_PROXY_402, { httpStatus: 502, body: null }];
  check(
    'every definite non-charge message says no money was taken',
    cases.every((c) => {
      const r = classifyProviderRejection(c);
      return !r.definiteNonCharge || /no money was taken/i.test(r.memberMessage);
    })
  );
}

console.log('== 6. Shape robustness ==');

{
  check('a null body does not throw', (() => { try { classifyProviderRejection({ httpStatus: 502, body: null }); return true; } catch { return false; } })());
  check('an array body does not throw', (() => { try { classifyProviderRejection({ httpStatus: 400, body: [1, 2] }); return true; } catch { return false; } })());
  check('a string body does not throw', (() => { try { classifyProviderRejection({ httpStatus: 400, body: 'nope' }); return true; } catch { return false; } })());
  check('a missing status does not throw', (() => { try { classifyProviderRejection({ httpStatus: undefined, body: {} }); return true; } catch { return false; } })());

  const r = classifyProviderRejection({ httpStatus: 422, body: { code: 'PAYMENT_PROVIDER_REJECTED', error: '   ' } });
  check('a whitespace-only reason is treated as absent', r.providerReason === null, JSON.stringify(r.providerReason));
  check('  ...and still produces a member message', typeof r.memberMessage === 'string' && r.memberMessage.length > 20);
}

console.log(`\n${passed}/${passed + failed} checks passed`);
if (failed.length) {
  console.error(`FAILED: ${failures.join(', ')}`);
  process.exit(1);
}
console.log('PASS: provider rejection messaging');
