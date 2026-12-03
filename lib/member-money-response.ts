import { NextResponse } from 'next/server';

/**
 * Response shaping for member money movements.
 *
 * WHY THIS IS A SEPARATE MODULE
 *
 *   The previous route mapped a whitelist of error substrings to HTTP 400 and
 *   everything else to 500. That had three problems:
 *
 *     * a duplicate request (same idempotency key, concurrent) came back as a
 *       500 "Internal Server Error", which tells the client to retry — the exact
 *       opposite of what it should do;
 *     * a database error whose message happened to contain "not found" was
 *       reported to the member as a 400, hiding a genuine server fault;
 *     * the raw message of a real server error could reach the client.
 *
 *   Now the mapping is by PostgreSQL SQLSTATE first, message second, and it is
 *   tested directly (test/member-money-route-tests.mjs).
 */

/** Business-rule rejections raised by the RPCs with RAISE EXCEPTION. */
const BUSINESS_RULES: Array<{ test: RegExp; status: number; message?: string }> = [
  // Unique / duplicate: an idempotency key that already failed, or "you already
  // have an open loan". Not the client's fault in the first case, so it gets a
  // message that tells it what to do.
  { test: /idempotency key belongs to a failed attempt/i, status: 409,
    message: 'A previous attempt with this request key failed. Please retry as a new request.' },
  { test: /already have an open loan/i, status: 409,
    message: 'You already have a loan application or loan in progress.' },

  // Lock/retry-later class.
  { test: /still in progress/i, status: 409,
    message: 'An identical request is already being processed. Please wait a moment.' },

  // Input-class rejections. The SQL messages are already member-readable.
  { test: /amount must be (a finite number )?greater than zero/i, status: 400 },
  { test: /at most 2 decimal places/i, status: 400 },
  { test: /amount is out of range/i, status: 400 },
  { test: /insufficient funds/i, status: 400 },
  { test: /exceeds the (remaining loan balance|per-transaction limit)/i, status: 400 },
  { test: /would exceed the daily limit|withdrawal count would exceed/i, status: 400 },
  { test: /not in a repayable state/i, status: 400 },
  { test: /already been disbursed|already approved/i, status: 409 },
  { test: /cannot (approve|disburse)/i, status: 400 },
  { test: /disbursement amount mismatch/i, status: 400 },
  { test: /loan product is not available/i, status: 400 },
  { test: /loan amount must be/i, status: 400 },
  { test: /idempotency key is required/i, status: 400 },
  { test: /account is not active/i, status: 400 },

  // Per-SACCO withdrawal controls (file 06 of live-2026-11-30). These are
  // deliberate policy decisions by the SACCO, not faults, so they are 403 with
  // a plain explanation. A member who sees "not enabled" should ask their SACCO,
  // not retry.
  { test: /withdrawals are not enabled for this sacco/i, status: 403,
    message: 'Withdrawals are currently not available at your SACCO. Please contact them.' },
  { test: /withdrawals are not allowed on this savings product/i, status: 403,
    message: 'Your savings product does not allow withdrawals. Please contact your SACCO.' },
  { test: /withdrawals are disabled for this sacco/i, status: 403,
    message: 'Withdrawals are currently not available at your SACCO. Please contact them.' },
  { test: /no float wallet configured/i, status: 409 },
  // A key already used for a different amount/account. Retrying will not help;
  // the client must start a new request with a new key.
  { test: /already used for a different request/i, status: 409,
    message: 'This request key was already used for a different transaction. Please start the request again.' },
  // The SACCO's float, not the member's balance. Operational, and nothing has
  // moved, so it is a retry-later (503) rather than a rejection.
  { test: /float is insufficient/i, status: 503,
    message: 'Your SACCO cannot pay out that amount right now. Nothing was deducted; please contact them.' },
  // Frozen / closed savings link.
  { test: /frozen or closed|cannot be withdrawn from|minimum balance/i, status: 403 },

  // A payout with no destination is unpayable. This is a member-fixable input
  // problem (they removed the override and have no number on record), so it must
  // NOT fall through to the generic 500 that reads "try again" — retrying would
  // never work.
  { test: /no mobile money number is registered/i, status: 400,
    message: 'No mobile money number is registered on your account. Please contact your SACCO to add one.' },
  { test: /payout number must be 10 digits/i, status: 400 },
];

/**
 * Mapping for authorization-class failures. These deliberately share one
 * message so a caller cannot tell "does not exist" from "belongs to someone
 * else" — that distinction is an enumeration oracle for account and loan ids.
 */
const NOT_FOUND_MESSAGE = 'The account or loan was not found, or does not belong to you.';

export function memberMoneyError(error: { message?: string; code?: string; details?: string } | null): NextResponse {
  const message = String(error?.message ?? '');
  const code = String(error?.code ?? '');

  // 55P03 lock_not_available -> concurrent same-key request.
  if (code === '55P03') {
    return NextResponse.json(
      { error: 'An identical request is already being processed. Please wait a moment.', code: 'in_progress' },
      { status: 409 }
    );
  }

  // 42501 is used by the RPCs for "not yours" / "not active membership".
  if (code === '42501' || /not found in this organization/i.test(message)) {
    return NextResponse.json({ error: NOT_FOUND_MESSAGE, code: 'not_found' }, { status: 403 });
  }

  for (const rule of BUSINESS_RULES) {
    if (rule.test.test(message)) {
      return NextResponse.json({ error: rule.message ?? message, code: 'rejected' }, { status: rule.status });
    }
  }

  // Anything unrecognised is a server-side fault. Log it in full; tell the
  // member nothing beyond "try again".
  console.error('[member-money] unmapped RPC error:', { code, message, details: error?.details });
  return NextResponse.json({ error: 'We could not complete that request. Please try again.', code: 'server_error' },
    { status: 500 });
}

/**
 * A replayed request returns the original result. This is reported to the
 * client, because a member app that silently shows a second "withdrawal
 * successful" screen is misleading even when no extra money moved.
 */
export function memberMoneyResult(result: unknown): NextResponse {
  const record = (result ?? {}) as Record<string, unknown>;
  const replayed = record.replayed === true;

  const body: Record<string, unknown> = {
    success: true,
    replayed,
    result,
  };

  if (replayed) {
    body.message = 'This request was already processed. No new transaction was made.';
  }

  // A withdrawal debits the member inside SQL but the money leaves separately
  // (see lib/payments/payout-dispatcher). Reporting a bare "success" hides that
  // distinction, so state it explicitly: the client should say "on its way",
  // never "paid", until the payout row reaches 'sent'.
  //
  // The RPC returns payout_status 'pending' because the dispatch happens after
  // it commits. The route upgrades this to the dispatcher's real outcome.
  const payoutStatus = record.payout_status;
  if (typeof payoutStatus === 'string') {
    body.payout = {
      status: payoutStatus,
      payoutId: typeof record.payout_id === 'string' ? record.payout_id : null,
    };
  }

  return NextResponse.json(body);
}
