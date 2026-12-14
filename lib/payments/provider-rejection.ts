/**
 * Turning a NaJiki rejection into something true.
 *
 * WHY THIS EXISTS
 *
 *   Every 4xx from the gateway produced one message: "We could not start this
 *   payment… please check the details and try again, or contact your SACCO."
 *   That message is confidently wrong in the two cases that actually happen:
 *
 *     - LivePay rejected the collection because the SACCO's account number is
 *       unset ("Missing required fields"). No retry by the member can fix that,
 *       and "check the details" blames them for our config.
 *     - The static-IP proxy refused the tunnel (HTTP 402 — vendor out of
 *       credit). Nothing the member typed was wrong either.
 *
 *   Worse, every 5xx was mapped to UNCERTAIN_PAYMENT ("do not retry yet; check
 *   your mobile money"). But NaJiki answers 502 specifically for "LivePay was
 *   never contacted", carries `retryable: true` and a code saying so. Telling a
 *   member to fear a double charge when the PIN was never sent is not caution,
 *   it is a false alarm that trains them to distrust the app.
 *
 * WHAT THIS DOES
 *
 *   NaJiki already classifies its own failures and tells us which is which
 *   (`payment-errors.ts`: PAYMENT_PROVIDER_REJECTED 422, 
 *   PAYMENT_STATIC_PROXY_UNAVAILABLE 502, PAYMENT_PROVIDER_UNREACHABLE 502).
 *   This module reads that verdict and produces:
 *
 *     - memberMessage: what the payer reads. Honest about who must act.
 *     - definiteNonCharge: true only when it is PROVEN no PIN was sent, which
 *       is what makes a "please try again" instruction safe to give.
 *     - operatorHint: the thing an operator must actually fix. Logged, never
 *       sent to a browser.
 *
 * WHAT IT REFUSES TO DO
 *
 *   It never upgrades an unknown rejection into a definite one. If the body
 *   carries no recognisable verdict, `definiteNonCharge` is false and the caller
 *   must keep the cautious "we could not confirm" wording. Guessing in the
 *   member's favour here means inviting a second charge.
 */

export type ProviderFailureClass =
  /** The provider received the request and refused it. Not retryable as-is. */
  | 'provider-rejected'
  /** Static-IP egress proxy refused the tunnel; the provider was never called. */
  | 'proxy-unavailable'
  /** The gateway could not reach the provider at all. */
  | 'provider-unreachable'
  /** Too many attempts. */
  | 'rate-limited'
  /** The request was addressed to the wrong tenant for this credential. */
  | 'tenant-scope-mismatch'
  /** The caller sent something malformed (bad phone, bad amount). */
  | 'validation'
  /** Gateway or tenant configuration — an operator must fix it. */
  | 'configuration'
  /** Nothing recognisable. Treat as uncertain. */
  | 'unknown';

export interface ProviderRejectionInput {
  httpStatus: number;
  body: unknown;
}

export interface ProviderRejection {
  class: ProviderFailureClass;
  /** NaJiki's own machine code, when it sent one. */
  code: string | null;
  /** What the payer should read. Already written for a member. */
  memberMessage: string;
  /**
   * True only when it is proven no PIN was sent and no money can move, which is
   * what makes "please try again" safe to tell a member.
   */
  definiteNonCharge: boolean;
  /** Whether retrying the same request could ever succeed unchanged. */
  retryable: boolean;
  /** What an operator must fix. For logs, never for a browser. */
  operatorHint: string | null;
  /** NaJiki's raw reason, for logs. */
  providerReason: string | null;
}

/** The wording used when we genuinely cannot tell whether a PIN was sent. */
export const UNCERTAIN_MESSAGE =
  'We could not confirm whether your payment request started. Do not retry yet; ' +
  'check your mobile money and contact your SACCO for help.';

const asObject = (value: unknown): Record<string, any> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : {};

const asString = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
};

/**
 * Known gateway failure reasons that point at a specific operator action.
 * Matched on the provider's own text, which is stable and quoted in our logs.
 */
const REASON_PATTERNS: Array<{ match: RegExp; hint: string }> = [
  {
    match: /missing required fields/i,
    hint:
      'The provider refused the collection for a missing field. This is a configuration problem, ' +
      'not a member error: check the SACCO LivePay account number (LIVEPAY_ACCOUNT_NO, or the ' +
      "tenant's account number in NaJiki Setup) and the API key. A blank account number sends " +
      'accountNumber:"" and LivePay answers exactly this.',
  },
  {
    match: /no active credentials configured/i,
    hint:
      'The tenant has no active credentials for the provider. Configure per-tenant credentials in ' +
      'NaJiki Setup, or set LIVEPAY_API_KEY and LIVEPAY_ACCOUNT_NO in the gateway environment.',
  },
  {
    match: /requires a tenantCode/i,
    hint: 'The application is multi-tenant and the request named no tenantCode. Send one.',
  },
  {
    match: /invalid or inactive tenant/i,
    hint: 'The tenantCode the request named is unknown or inactive in the gateway.',
  },
  {
    match: /static ip proxy/i,
    hint:
      'The static-IP egress proxy refused the CONNECT tunnel, so the provider was never contacted. ' +
      'HTTP 402 means the proxy vendor account is out of credit — top it up (LIVEPAY_PROXY_URL / ' +
      'QUOTAGUARDSTATIC_URL / FIXIE_URL).',
  },
];

export function classifyProviderRejection(input: ProviderRejectionInput): ProviderRejection {
  const status = Number(input.httpStatus) || 0;
  const body = asObject(input.body);

  const code = asString(body.code);
  const providerReason = asString(body.error) ?? asString(body.failureReason) ?? asString(body.message);
  const gatewayHint = asString(body.hint);
  const gatewayRetryable = body.retryable === true;

  const hintFromReason = providerReason
    ? REASON_PATTERNS.find((p) => p.match.test(providerReason))?.hint ?? null
    : null;

  const build = (
    cls: ProviderFailureClass,
    memberMessage: string,
    definiteNonCharge: boolean,
    retryable: boolean,
    operatorHint: string | null
  ): ProviderRejection => ({
    class: cls,
    code,
    memberMessage,
    definiteNonCharge,
    retryable,
    operatorHint: operatorHint ?? gatewayHint ?? hintFromReason,
    providerReason,
  });

  // ---- The gateway names the class itself. Trust it over the status code. ----

  if (code === 'PAYMENT_STATIC_PROXY_UNAVAILABLE') {
    return build(
      'proxy-unavailable',
      'The mobile money service is temporarily unavailable, so your payment was not started. ' +
        'No money was taken from your phone. Please try again in a little while.',
      // LivePay was never contacted: no PIN, no debit, safe to retry.
      true,
      true,
      hintFromReason
    );
  }

  if (code === 'PAYMENT_PROVIDER_UNREACHABLE') {
    return build(
      'provider-unreachable',
      'The mobile money service is temporarily unavailable, so your payment was not started. ' +
        'No money was taken from your phone. Please try again in a little while.',
      true,
      true,
      hintFromReason
    );
  }

  if (code === 'TENANT_KEY_SCOPE_MISMATCH') {
    return build(
      'tenant-scope-mismatch',
      'This payment was addressed to the wrong SACCO account, so it was not started. ' +
        'No money was taken from your phone. Please contact your SACCO.',
      true,
      false,
      'The API key belongs to a different tenant than the request named.'
    );
  }

  if (code === 'PAYMENT_PROVIDER_REJECTED') {
    return build(
      'provider-rejected',
      // The provider answered and said no. No PIN was sent.
      'Your mobile money provider did not accept this payment request, so it was not started. ' +
        'No money was taken from your phone. Please contact your SACCO.',
      true,
      false,
      hintFromReason
    );
  }

  // ---- Older gateway builds send no code; fall back to the reason text. ----

  if (providerReason && /static ip proxy/i.test(providerReason)) {
    return build(
      'proxy-unavailable',
      'The mobile money service is temporarily unavailable, so your payment was not started. ' +
        'No money was taken from your phone. Please try again in a little while.',
      true,
      true,
      hintFromReason
    );
  }

  if (status === 429) {
    return build(
      'rate-limited',
      'Too many payment attempts. Please wait a minute and try again — no money was taken.',
      true,
      true,
      'Rate limited at the gateway.'
    );
  }

  if (status === 409) {
    return build(
      'tenant-scope-mismatch',
      'This payment was addressed to the wrong SACCO account, so it was not started. ' +
        'No money was taken from your phone. Please contact your SACCO.',
      true,
      false,
      'The gateway refused the tenant for this credential.'
    );
  }

  // A validation error is the one 4xx a member can actually fix.
  if (status === 400 || status === 422) {
    const isPhone = /invalid destination number|phone/i.test(providerReason ?? '');
    const isConfig = /requires a tenantCode|no active credentials|invalid or inactive tenant/i.test(
      providerReason ?? ''
    );

    if (isPhone) {
      return build(
        'validation',
        'Please check the phone number and the amount, then try again. ' +
          'No money was taken from your phone.',
        true,
        true,
        providerReason
      );
    }

    if (isConfig) {
      return build(
        'configuration',
        'Payments are not set up correctly for your SACCO yet, so this payment was not started. ' +
          'No money was taken from your phone. Please contact your SACCO.',
        true,
        false,
        hintFromReason
      );
    }

    if (status === 400 || code === 'Validation failed') {
      return build(
        'validation',
        'Please check the details and try again. No money was taken from your phone.',
        true,
        true,
        providerReason
      );
    }

    return build(
      'provider-rejected',
      'Your mobile money provider did not accept this payment request, so it was not started. ' +
        'No money was taken from your phone. Please contact your SACCO.',
      true,
      false,
      hintFromReason
    );
  }

  // ---- Anything else: refuse to guess in the member's favour. ----

  return build(
    'unknown',
    UNCERTAIN_MESSAGE,
    // NOT proven. The caller must not tell the member to retry.
    false,
    gatewayRetryable,
    hintFromReason
  );
}
