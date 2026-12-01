import crypto from 'crypto';

/**
 * Idempotency-key resolution for member money movements.
 *
 * WHY THIS EXISTS
 *
 *   Before Round 10 the member money endpoint had no replay protection at all:
 *   a double-click, a browser retry, or a flaky mobile connection that re-sent
 *   the request withdrew twice. The database now refuses to move money twice
 *   for the same key (see kunity._money_claim_idempotency), so the only
 *   remaining question is: what key does a caller get when it does not send one?
 *
 * TWO SOURCES, IN ORDER
 *
 *   1. The client's `Idempotency-Key` header. This is the correct mechanism: the
 *      client generates a key per logical request, and a retry of THAT request
 *      reuses the key. Validated strictly (8–200 chars, [A-Za-z0-9_-]) because
 *      the key is stored and unique-indexed.
 *
 *   2. A deterministic fallback derived from the request itself, in a
 *      ONE-MINUTE bucket. This is the safety net for clients that do not send
 *      the header yet.
 *
 * WHY THE FALLBACK IS BUCKETED BY TIME
 *
 *   A pure hash of (member, action, amount, account) would mean a member can
 *   only ever withdraw a given amount from a given account ONCE — forever. That
 *   is worse than the bug it fixes: it would silently swallow a legitimate
 *   second withdrawal.
 *
 *   A one-minute bucket means: repeated identical requests within the same
 *   minute are treated as one (which is exactly what a double-click or a
 *   transport retry looks like), while the same withdrawal a minute later goes
 *   through.
 *
 *   The cost, stated plainly: a member who genuinely wants to withdraw exactly
 *   the same amount twice within 60 seconds gets one withdrawal. That is a
 *   deliberate trade in favour of never double-spending, and it disappears
 *   entirely once the client sends its own key. It is listed in the readiness
 *   report as a known limitation, not as a solved problem.
 */

const KEY_PATTERN = /^[A-Za-z0-9_-]{8,200}$/;

export type IdempotencySource = 'header' | 'derived';

export interface IdempotencyDecision {
  ok: boolean;
  key?: string;
  source?: IdempotencySource;
  error?: string;
}

export interface IdempotencyInput {
  memberId: string;
  action: string;
  amount: number;
  accountId?: string | null;
  loanId?: string | null;
  productId?: string | null;
}

/** The fallback bucket. Exported so tests can reason about it explicitly. */
export function idempotencyBucket(now: number = Date.now(), bucketMs = 60_000): string {
  return String(Math.floor(now / bucketMs));
}

export function deriveIdempotencyKey(input: IdempotencyInput, now: number = Date.now()): string {
  // Fixed field order and a separator that cannot appear in a UUID, so two
  // different requests cannot produce the same pre-image.
  const material = [
    input.memberId,
    input.action,
    // Normalise the amount so 1000 and 1000.0 hash identically, and format to
    // 2dp so floating-point noise cannot split one withdrawal into two keys.
    input.amount.toFixed(2),
    input.accountId ?? '',
    input.loanId ?? '',
    input.productId ?? '',
    idempotencyBucket(now),
  ].join('|');

  return 'auto_' + crypto.createHash('sha256').update(material).digest('hex').slice(0, 40);
}

export function resolveIdempotencyKey(
  headerValue: string | null | undefined,
  input: IdempotencyInput,
  now: number = Date.now()
): IdempotencyDecision {
  if (typeof headerValue === 'string' && headerValue.length > 0) {
    // A client that sends a header gets no fallback: silently substituting a
    // different key for a malformed one would defeat the client's own retry
    // logic in the most confusing possible way.
    if (!KEY_PATTERN.test(headerValue)) {
      return {
        ok: false,
        error: 'Idempotency-Key must be 8-200 characters of A-Z, a-z, 0-9, underscore or hyphen',
      };
    }
    return { ok: true, key: headerValue, source: 'header' };
  }

  return { ok: true, key: deriveIdempotencyKey(input, now), source: 'derived' };
}
