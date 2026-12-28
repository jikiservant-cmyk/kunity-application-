// ============================================================================
// NaJiki payout client — the withdrawal side of lib/payments/najiki-provider.ts
//
// The deposit client only ever calls POST /api/payments. Withdrawals need
// POST /api/payouts, which is a DIFFERENT contract with different rules. This
// module is that contract, derived from najiki-finance2 as it actually is:
//
//   src/lib/schemas.ts       CreatePayoutRequestSchema
//   src/lib/payout-handler.ts handleCreatePayout
//   src/lib/payout-security.ts checkPayoutPhone, resolvePayoutTenant
//
// Fields (camelCase, and NaJiki also accepts snake_case aliases):
//   applicationCode  required, must match an active `applications` row
//   tenantCode       REQUIRED for `sacco` — it decides whose wallet is debited
//   reasonCode       optional, max 64 chars
//   externalEntityId optional, opaque on their side
//   amount           number, finite, > 0, <= MAX_MAJOR_AMOUNT
//   currency         3 letters, default UGX
//   phoneNumber      9..15 chars; must resolve to a Ugandan MSISDN
//   idempotencyKey   min 8 chars, scoped per application
//   providerCode     optional, must be payout-capable
//   description      optional, max 200 chars
//   metadata         optional object
//
// Auth is `Authorization: Bearer <NAJIKI_API_KEY>` (x-api-key also accepted).
//
// IMPORTANT — the response IS the outcome. Unlike a deposit, a payout does not
// come back later on a partner webhook: `handleCreatePayout` runs the debit and
// the provider send inline and returns the terminal status in the 200 body.
// There is no payout notification path in najiki-finance2 (verified: no
// notification code anywhere in payout-handler.ts). So a caller MUST reconcile
// against this response and must treat a timeout as AMBIGUOUS, not as failed.
// ============================================================================

export type PayoutStatus = 'pending' | 'processing' | 'success' | 'failed';

import type { PayoutRequest, PayoutResult } from './types';
import { resolveNajikiBaseUrl } from '../najiki-url';
import { resolveNajikiCredential, resolveNajikiCredentialForOrganization } from './tenant-credentials';

export type { PayoutRequest, PayoutResult };

const UUID_OR_CODE_OK = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/**
 * NaJiki's own normalisation, mirrored so we fail with OUR message instead of
 * sending something their validator rejects with a 400.
 *
 *   "0772 123 456"   -> 256772123456
 *   "+256772123456"  -> 256772123456
 *   "00256772123456" -> 256772123456
 *   "772123456"      -> 256772123456
 *
 * Returned as typed, because a Ugandan mobile-money send is irreversible.
 */
/**
 * Normalise a Ugandan MSISDN to 2567XXXXXXXX.
 *
 * This is the canonical implementation for the whole app: the deposit client
 * imports it too, so a number cannot be formatted one way on the way in and
 * another on the way out. It mirrors NaJiki's own checkPayoutPhone, which
 * rejects anything that is not a Ugandan mobile number.
 */
export function normalizeUgandanPhone(raw: string): { ok: boolean; normalized: string; reason?: string } {
  const text = String(raw ?? '').trim();
  if (!text) return { ok: false, normalized: '', reason: 'A phone number is required' };

  let digits = text.replace(/[^\d+]/g, '').replace(/^\+/, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  // Local form 07XXXXXXXX (or bare 7XXXXXXXX) is Ugandan 2567XXXXXXXX.
  if (digits.startsWith('0') && digits.length === 10) digits = `256${digits.slice(1)}`;
  else if (digits.length === 9 && digits.startsWith('7')) digits = `256${digits}`;

  if (!/^\d{9,15}$/.test(digits)) {
    return { ok: false, normalized: digits, reason: `"${text}" is not a valid phone number` };
  }
  return { ok: true, normalized: digits };
}

export function normalizePayoutPhone(raw: string): { ok: boolean; normalized: string; reason?: string } {
  const base = normalizeUgandanPhone(raw);
  if (!base.ok) return base;
  if (!base.normalized.startsWith('2567')) {
    return {
      ok: false,
      normalized: base.normalized,
      reason: `"${raw}" is not a Ugandan mobile number (expected 2567XXXXXXXX)`,
    };
  }
  if (!/^\d{11,15}$/.test(base.normalized)) {
    return { ok: false, normalized: base.normalized, reason: `"${raw}" is not a valid mobile money number` };
  }
  return base;
}

/**
 * Validate a payout request exactly the way NaJiki's Zod schema does, before a
 * single byte leaves the process. A 400 from NaJiki is a bug report about us.
 */
export function validatePayoutRequest(input: {
  tenantCode?: string | null;
  amount: number;
  currency?: string;
  phoneNumber?: string;
  idempotencyKey?: string;
  description?: string;
  reasonCode?: string;
}): { ok: true; phone: string; currency: string } | { ok: false; error: string } {
  const tenantCode = String(input.tenantCode ?? '').trim();
  if (!tenantCode) {
    return { ok: false, error: 'tenantCode is required: a withdrawal debits one specific tenant wallet' };
  }
  if (!UUID_OR_CODE_OK.test(tenantCode)) {
    return { ok: false, error: `tenantCode "${tenantCode}" contains characters NaJiki will not accept` };
  }

  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, error: 'Payout amount must be a positive number' };
  }
  if (amount >= 1e12) {
    return { ok: false, error: 'Payout amount is out of range' };
  }

  const currency = String(input.currency ?? 'UGX').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    return { ok: false, error: 'currency must be a three-letter ISO 4217 code' };
  }

  const key = String(input.idempotencyKey ?? '').trim();
  if (key.length < 8) {
    return { ok: false, error: 'idempotencyKey must be at least 8 characters' };
  }

  const phone = normalizePayoutPhone(String(input.phoneNumber ?? ''));
  if (!phone.ok) return { ok: false, error: phone.reason || 'Invalid destination phone number' };

  if (input.description !== undefined && String(input.description).length > 200) {
    return { ok: false, error: 'description must be 200 characters or fewer' };
  }
  if (input.reasonCode !== undefined && String(input.reasonCode).length > 64) {
    return { ok: false, error: 'reasonCode must be 64 characters or fewer' };
  }

  return { ok: true, phone: phone.normalized, currency };
}

/** Build the exact body NaJiki's CreatePayoutRequestSchema expects. */
export function buildPayoutPayload(
  req: PayoutRequest,
  validated: { phone: string; currency: string }
): Record<string, unknown> {
  return {
    applicationCode: process.env.NAJIKI_APPLICATION_CODE || 'sacco',
    tenantCode: req.tenantCode,
    ...(req.reasonCode ? { reasonCode: req.reasonCode } : {}),
    ...(req.externalEntityId ? { externalEntityId: String(req.externalEntityId) } : {}),
    amount: Number(req.amount),
    currency: validated.currency,
    phoneNumber: validated.phone,
    idempotencyKey: req.idempotencyKey,
    ...(req.providerCode ? { providerCode: req.providerCode } : {}),
    ...(req.description ? { description: req.description } : {}),
    metadata: req.metadata ?? {},
  };
}

const AMBIGUOUS_PATTERNS =
  /timed out|timeout|ETIMEDOUT|ECONNRESET|EAI_AGAIN|socket hang up|network|fetch failed/i;

/**
 * Send a payout.
 *
 * Returns a result for every case that has an answer, and `ambiguous: true` for
 * the one case that does not: a transport failure where the request may have
 * reached NaJiki and been executed. That is deliberately not an exception —
 * an exception invites a retry, and retrying a mobile-money send is how a
 * member gets paid twice.
 */
export async function sendPayout(
  req: PayoutRequest,
  /**
   * Optional service-role client. When absent, no per-SACCO credential lookup is
   * attempted and the shared NAJIKI_API_KEY is used — which is what every caller
   * and test did before per-SACCO credentials existed, so omitting it can never
   * be a regression.
   */
  resolveDb?: any
): Promise<PayoutResult> {
  const base = buildPayoutResult({ status: 'unknown', httpStatus: 0, amount: Number(req.amount) });

  // ---- Everything below this point is LOCAL: no byte reaches NaJiki. ---------
  // Every early return here is `attempted: false`, which the dispatcher maps to
  // a definite failure it may reverse. Marking these "unknown" is what parked
  // un-attempted payouts as possibly-paid and stranded them.
  const check = validatePayoutRequest(req);
  if (!check.ok) {
    console.error(`[najiki-payout] refusing to send: local validation failed: ${check.error}`);
    return { ...base, ok: false, attempted: false, error: check.error };
  }

  // Use the SAME resolver the deposit path uses. Doing it inline here meant the
  // two paths disagreed: deposits threw on a malformed URL while payouts
  // happily built `${url}/api/payouts` from it, so one endpoint worked and the
  // other silently 404'd.
  let apiUrl: string;
  try {
    apiUrl = resolveNajikiBaseUrl();
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[najiki-payout] refusing to send: ${message}`);
    return { ...base, ok: false, attempted: false, error: message };
  }

  // WHICH credential sends this payout. Option A: a SACCO may have its own
  // NaJiki key, so the key that debits kun-sac cannot debit lun-sac.
  //
  // Resolution happens AFTER local validation and BEFORE any money moves, and a
  // SACCO with an unreadable own key is refused rather than quietly downgraded
  // to the shared key. Falling back here would be worse than on a deposit: the
  // shared key could debit a wallet the operator was trying to isolate.
  //
  // With no per-SACCO key configured (every row today) this returns the shared
  // NAJIKI_API_KEY, so behaviour is unchanged.
  //
  // `resolveDb` is supplied by the caller (lib/payments/gateway.ts) rather than
  // constructed here, so this module stays free of the Supabase client and every
  // existing test that calls sendPayout() keeps working with the shared key.
  const credential = resolveDb
    ? await resolveNajikiCredentialForOrganization(resolveDb, req.organizationId ?? null)
    : resolveNajikiCredential(null, {});
  for (const warning of credential.warnings) console.warn(warning);
  const apiKey = (credential.apiKey || '').trim();
  if (!apiKey) {
    const message = credential.refused
      ? 'This SACCO has a NaJiki credential that cannot be read; refusing to send a payout. No money was moved.'
      : 'NAJIKI_API_KEY is not configured; cannot send a payout';
    console.error(
      `[najiki-payout] refusing to send: ${message} (source=${credential.source}, refused=${credential.refused === true})`
    );
    return { ...base, ok: false, attempted: false, error: message };
  }

  const payload = buildPayoutPayload(req, check);
  let response: Response;
  try {
    response = await fetch(`${apiUrl}/api/payouts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(payload),
      // A payout does the debit and the provider send inline; NaJiki allows
      // itself 30s. We wait a little longer than that so a slow success is not
      // mistaken for a failure.
      signal: AbortSignal.timeout(35000),
    });
  } catch (error: unknown) {
    // A transport-level throw. This one DID attempt the call, so it stays
    // ambiguous when the failure looks like a network break.
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...base,
      ok: false,
      attempted: true,
      ambiguous: AMBIGUOUS_PATTERNS.test(message),
      status: 'unknown',
      error: `NaJiki payout request failed before a response: ${message}`,
    };
  }

  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    // A non-JSON answer from a payout endpoint is never a success.
    return {
      ...base,
      ok: false,
      // We DID reach NaJiki and it answered, but with something we cannot read.
      // The request was attempted, so treat it as ambiguous rather than unpaid.
      attempted: true,
      ambiguous: true,
      httpStatus: response.status,
      error: `NaJiki returned a non-JSON payout response (HTTP ${response.status})`,
    };
  }

  const status = String(body.status ?? '').toLowerCase();

  // ---- A 4xx is a REFUSAL, not an unknown ------------------------------------
  //
  // NaJiki answers a bad API key (401), a bad payload (400), a forbidden tenant
  // (403) or a wrong path (404) with a JSON error body and no `status` field.
  // That used to parse to status 'unknown', which mapPayoutStatus treats as
  // "the money may have moved" — so a request NaJiki rejected outright got
  // parked as possibly-paid and later escalated to unreconcilable, while the
  // member stayed debited.
  //
  //   401/403  the request was never authorised, so no wallet was touched
  //   400/422  the payload was rejected before any debit
  //   404/405  nothing is listening at that path (usually a /api suffix bug)
  //
  // All of them are definite. Three codes are NOT, and each one is excluded for
  // a specific reason:
  //
  //   408 Request Timeout  the send may still land
  //   429 Too Many Requests  the first attempt may be in flight
  //   409 Conflict         THIS IS THE IDEMPOTENCY REPLAY. NaJiki answers a
  //                        repeated idempotencyKey with 409 plus a `code` that
  //                        says whether the earlier attempt PAID or FAILED.
  //                        Treating 409 as a refusal would reverse a member
  //                        whose money has already left — a double payment.
  //                        It must reach the duplicate block below.
  //
  // 5xx is also not definite: a server error can happen after the debit.
  const NOT_A_REFUSAL = [408, 409, 429];
  const nonRetryable4xx =
    response.status >= 400 &&
    response.status < 500 &&
    !NOT_A_REFUSAL.includes(response.status);

  if (nonRetryable4xx) {
    const reason =
      (body.error as string) ||
      (body.message as string) ||
      (body.failureReason as string) ||
      `NaJiki refused the payout (HTTP ${response.status})`;

    console.error(
      `[najiki-payout] NaJiki REFUSED the payout (HTTP ${response.status}): ${reason}. ` +
        `No transfer was made; the request can be reversed immediately.`
    );

    return {
      ...buildPayoutResult({
        status: 'failed',
        httpStatus: response.status,
        amount: Number(body.amount ?? req.amount),
      }),
      ok: false,
      // A contradictory provider ambiguity flag still wins: do not reverse if
      // the response itself says the outcome may have moved.
      ambiguous: body.ambiguous === true,
      // Attempted: we did reach NaJiki. But it refused, so this is a definite
      // failure rather than an unknown outcome unless the body contradicts it.
      attempted: true,
      failureReason: reason,
      error: reason,
      reference: (body.reference as string) ?? null,
      providerPayoutId: (body.providerPayoutId as string) ?? null,
      raw: body,
    };
  }

  const result: PayoutResult = {
    ok: response.ok && status === 'success',
    // NaJiki sends `ambiguous` explicitly when the provider call timed out after
    // the debit. Trust it over the HTTP code.
    ambiguous: body.ambiguous === true,
    status: (['pending', 'processing', 'success', 'failed'].includes(status)
      ? (status as PayoutStatus)
      : 'unknown'),
    payoutId: (body.payoutId as string) ?? null,
    reference: (body.reference as string) ?? null,
    providerPayoutId: (body.providerPayoutId as string) ?? null,
    amount: Number(body.amount ?? req.amount),
    currency: String(body.currency ?? check.currency),
    failureReason: (body.failureReason as string) ?? null,
    fundingStatus: (body.fundingStatus as string) ?? null,
    httpStatus: response.status,
    raw: body,
  };

  // ---- Idempotency replay -------------------------------------------------
  //
  // NaJiki answers a repeated idempotencyKey with 409 + a `code`, and the two
  // codes mean OPPOSITE things. Treating both as "rejected" is a double-payment
  // bug: the dispatcher reverses the member's debit on a rejection, and for an
  // already-paid withdrawal that hands the money back for money that has
  // already left. So the replay is resolved to its true state here, before the
  // caller ever sees it as a failure.
  const code = typeof body.code === 'string' ? body.code : null;
  const isDuplicate = body.duplicate === true || code === 'PAYOUT_IDEMPOTENCY_AMBIGUOUS' || code === 'PAYOUT_IDEMPOTENCY_SPENT';

  if (isDuplicate) {
    result.duplicate = true;
    result.duplicateCode = code;

    if (code === 'PAYOUT_IDEMPOTENCY_SPENT' && body.ambiguous !== true) {
      // Only the explicit SPENT discriminator proves that the earlier attempt
      // definitively failed. A 409 body merely saying "failed" is not enough:
      // the replay itself can be ambiguous and may describe a paid attempt.
      result.ok = false;
      result.ambiguous = false;
      result.status = 'failed';
      result.failureReason = (body.failureReason as string) ?? null;
      result.error = `NaJiki reports this payout key is spent (the earlier attempt failed and was reversed): ${
        result.failureReason || 'no reason given'
      }`;
      return result;
    }

    // AMBIGUOUS (or success): the first attempt may already have paid the
    // member. Terminal for this key — reconciling is safe, sending is not.
    result.ok = false;
    result.ambiguous = true;
    result.status = (['pending', 'processing'].includes(status) ? status : 'pending') as PayoutStatus;
    result.error =
      'NaJiki reports this withdrawal is already in flight with an unconfirmed outcome. ' +
      'It must be reconciled against NaJiki, never sent again.';
    return result;
  }

  if (!response.ok) {
    // No response in this branch is a successful payout verdict. In particular,
    // a proxy/5xx body can contain status:"failed"; that is not proof that the
    // transfer was not made. Keep the HTTP failure visible but park the money
    // state for reconciliation instead of reversing it blindly.
    result.ok = false;
    result.ambiguous = true;
    result.status = 'unknown';
  }

  if (!result.ok) {
    result.error =
      (body.error as string) ||
      result.failureReason ||
      `NaJiki rejected the payout (HTTP ${response.status}, status ${status || 'unknown'})`;
  }
  return result;
}

/**
 * Map NaJiki's payout state onto kunity.withdrawal_payouts.status.
 *
 * The queue's states are pending|sending|sent|failed|cancelled. NaJiki's are
 * pending|processing|success|failed. 'ambiguous' is NOT 'failed' — it goes back
 * to 'pending' so it is retried by reconciliation against NaJiki rather than by
 * sending money again.
 */
export function mapPayoutStatus(result: PayoutResult): {
  status: 'sent' | 'failed' | 'pending';
  needsReconciliation: boolean;
} {
  // NEVER ATTEMPTED comes first, before every ambiguity rule.
  //
  // A send that was refused locally — bad config, failed validation, no API key
  // — provably did not pay anyone. It must be a definite failure the caller can
  // reverse at once, not a "maybe in flight" that gets parked.
  //
  // `attempted` is undefined for callers that predate the flag; those fall
  // through to the conservative behaviour below, which is the safe default.
  if (result.attempted === false) {
    return { status: 'failed', needsReconciliation: false };
  }

  if (result.ambiguous) return { status: 'pending', needsReconciliation: true };

  // Older injected/test results predate httpStatus. They retain the legacy
  // status-based behavior; real HTTP results always carry a numeric status.
  const httpStatus = Number.isFinite(result.httpStatus) ? result.httpStatus : 0;
  const successfulHttp = httpStatus === 0 || (httpStatus >= 200 && httpStatus < 300);
  const uncertainHttp =
    httpStatus >= 500 ||
    (httpStatus >= 300 && httpStatus < 400) ||
    httpStatus === 408 ||
    httpStatus === 429 ||
    httpStatus === 409;

  // A 409 is only a definite earlier-failure verdict when the provider gives
  // the explicit SPENT discriminator. A bare 409, or a replay with any other
  // code, may describe an attempt that is still in flight. Likewise, a 5xx or
  // redirect can contain a JSON body saying "failed" without proving that the
  // transfer never happened. Never let such a body authorize a reversal.
  const explicitSpent409 =
    httpStatus === 409 &&
    result.duplicateCode === 'PAYOUT_IDEMPOTENCY_SPENT' &&
    !result.ok &&
    result.status === 'failed';
  if (uncertainHttp && !explicitSpent409) {
    return { status: 'pending', needsReconciliation: true };
  }

  // `ok` and `status` must agree. A contradictory pair is not proof of either
  // payment or non-payment; park it for reconciliation rather than choosing the
  // branch that moves the member's money.
  if (result.ok || result.status === 'success') {
    if (result.ok && result.status === 'success' && successfulHttp) {
      return { status: 'sent', needsReconciliation: false };
    }
    return { status: 'pending', needsReconciliation: true };
  }
  if (result.status === 'failed') return { status: 'failed', needsReconciliation: false };
  if (result.status === 'pending' || result.status === 'processing') {
    return { status: 'pending', needsReconciliation: true };
  }
  // No usable status, and we may have put it on the wire: assume the money
  // could have moved. (Reached only when `attempted` is not explicitly false.)
  return { status: 'pending', needsReconciliation: true };
}

function buildPayoutResult(seed: Partial<PayoutResult>): PayoutResult {
  return {
    ok: false,
    ambiguous: false,
    status: 'unknown',
    payoutId: null,
    reference: null,
    providerPayoutId: null,
    amount: 0,
    currency: 'UGX',
    failureReason: null,
    fundingStatus: null,
    httpStatus: 0,
    raw: null,
    ...seed,
  };
}

/**
 * Fetch the authoritative state of a payout we already sent.
 *
 * WHY THIS IS NEEDED
 *
 *   An ambiguous send parks the queue row in status 'sending' with
 *   'unconfirmed:awaiting_reconciliation', and the row is deliberately not
 *   claimable, because re-sending is how a member gets paid twice.
 *
 *   CORRECTION (round 19): an earlier version of this comment said NaJiki emits
 *   no payout webhook. That was WRONG — it does, from
 *   enqueuePayoutNotificationUnsafe (src/lib/payouts.ts). What was true is that
 *   /api/webhooks/najiki had no branch for it, so it fell through to the
 *   collections RPC and was never settled. That is fixed (see the route and
 *   migration 10), and the notification is now the primary path.
 *
 *   This poll is still needed, and is the reason it stays: a notification can
 *   be lost entirely (NaJiki gives up after maxAttempts), and an ambiguous send
 *   may not produce one at all. Polling is the backstop, not the primary.
 *
 *   NaJiki's GET /api/payouts/:reference resolves any non-terminal payout
 *   against the provider before answering (reconcileSinglePayoutById), so one
 *   call returns either a terminal state or a genuinely-still-in-flight one.
 *
 * `reference` is NaJiki's own reference (NJK-…), never our idempotency key —
 * the endpoint looks the row up by reference and 404s on anything else.
 */
export async function fetchPayoutStatus(
  reference: string,
  organizationId?: string | null,
  resolveDb?: any
): Promise<PayoutResult> {
  const base = buildPayoutResult({ status: 'unknown', httpStatus: 0 });

  const apiUrl = (process.env.NAJIKI_API_URL || '').trim().replace(/\/+$/, '');

  // WHICH credential may read this payout.
  //
  // This lookup was the last NaJiki call that authenticated with the shared key
  // while already holding a SACCO in hand: reconcileUnconfirmedPayouts() passes
  // an organizationId, but the request underneath it was tenant-blind. Once a
  // SACCO is provisioned with its own key its payouts would stop reconciling —
  // and reconciliation is the path that refunds a debited member, so the failure
  // would look like a member stuck without their money rather than a credential
  // problem.
  //
  // Both new arguments are optional. With no `resolveDb` this is the previous
  // behaviour exactly, so a test double with signature `(reference)` and any
  // caller that has not been updated keep working unchanged.
  const credential = resolveDb
    ? await resolveNajikiCredentialForOrganization(resolveDb, organizationId ?? null)
    : resolveNajikiCredential(null, {});
  for (const warning of credential.warnings) console.warn(warning);
  const apiKey = (credential.apiKey || '').trim();

  if (!apiUrl || !apiKey) {
    return {
      ...base,
      error: credential.refused
        ? 'This SACCO has a NaJiki credential that cannot be read; refusing to reconcile its payout.'
        : 'NAJIKI_API_URL / NAJIKI_API_KEY are not configured; cannot reconcile',
    };
  }
  if (!reference) {
    return { ...base, error: 'A NaJiki payout reference is required to reconcile' };
  }

  let response: Response;
  try {
    response = await fetch(`${apiUrl}/api/payouts/${encodeURIComponent(reference)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(15000),
    });
  } catch (error: unknown) {
    // A reconciliation read is safe to repeat, so a transport failure is NOT
    // ambiguous here — it simply tells us nothing yet.
    const message = error instanceof Error ? error.message : String(error);
    return { ...base, error: `NaJiki payout status request failed: ${message}` };
  }

  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    return { ...base, httpStatus: response.status, error: `NaJiki returned non-JSON payout status (HTTP ${response.status})` };
  }

  // A non-2xx response is not a payout verdict. In particular, do not let an
  // error body saying `status: failed` authorize a reversal, or `status:
  // success` authorize a sent write. The dispatcher also checks this boundary
  // for injected fetchers; normalizing here keeps every caller safe.
  const status = response.ok ? String(body.status ?? '').toLowerCase() : 'unknown';
  return {
    ok: response.ok && status === 'success',
    ambiguous: response.ok ? body.ambiguous === true : true,
    status: (response.ok && ['pending', 'processing', 'success', 'failed'].includes(status)
      ? (status as PayoutStatus)
      : 'unknown'),
    payoutId: (body.payoutId as string) ?? null,
    reference: (body.reference as string) ?? reference,
    providerPayoutId: (body.providerPayoutId as string) ?? null,
    amount: Number(body.amount ?? 0),
    currency: String(body.currency ?? 'UGX'),
    failureReason: (body.failureReason as string) ?? null,
    fundingStatus: (body.fundingStatus as string) ?? null,
    httpStatus: response.status,
    raw: body,
    ...(response.ok ? {} : { error: (body.error as string) || `HTTP ${response.status}` }),
  };
}
