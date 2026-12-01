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
export async function sendPayout(req: PayoutRequest): Promise<PayoutResult> {
  const base = buildPayoutResult({ status: 'unknown', httpStatus: 0, amount: Number(req.amount) });

  const check = validatePayoutRequest(req);
  if (!check.ok) {
    return { ...base, ok: false, error: check.error };
  }

  const apiUrl = (process.env.NAJIKI_API_URL || '').trim().replace(/\/+$/, '');
  if (!apiUrl) {
    return { ...base, ok: false, error: 'NAJIKI_API_URL is not configured; cannot send a payout' };
  }
  const apiKey = (process.env.NAJIKI_API_KEY || '').trim();
  if (!apiKey) {
    return { ...base, ok: false, error: 'NAJIKI_API_KEY is not configured; cannot send a payout' };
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
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...base,
      ok: false,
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
      ambiguous: false,
      httpStatus: response.status,
      error: `NaJiki returned a non-JSON payout response (HTTP ${response.status})`,
    };
  }

  const status = String(body.status ?? '').toLowerCase();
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
  if (result.ambiguous) return { status: 'pending', needsReconciliation: true };
  if (result.ok) return { status: 'sent', needsReconciliation: false };
  if (result.status === 'failed') return { status: 'failed', needsReconciliation: false };
  if (result.status === 'pending' || result.status === 'processing') {
    return { status: 'pending', needsReconciliation: true };
  }
  // No usable status at all: assume the money may have moved.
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
