import type { PaymentIntent, PaymentProvider, PayoutRequest, PayoutResult } from "./types";
import { sendPayout, normalizeUgandanPhone } from "./najiki-payout";
import { najikiHostLabel, resolveNajikiBaseUrl } from "../najiki-url";

// ============================================================================
// NaJiki deposit client. POST /api/payments.
//
// Contract source: najiki-finance2/src/lib/schemas.ts `CreatePaymentRequestSchema`
// and src/lib/payment-intent-handler.ts.
//
// What this file gets right, and the three things the previous version got wrong:
//
//  1. TENANT. Kunity's organization id is a UUID. NaJiki's `tenantCode` is the
//     SHORT CODE in public.tenants (`kun-sac`, `lun-sac`) — verified live: our
//     org `k-unity-sac` maps to tenant `kun-sac`. The old metadata fallback was
//     `metaTenantCode || organizationId || NAJIKI_TENANT_CODE`, so whenever the
//     caller passed nothing but an org id it sent the UUID as the tenant code,
//     and NaJiki answered 404 PAYOUT_UNKNOWN_TENANT / 400 for deposits. A UUID
//     that happens to be a tenant id is NOT a tenant code. This client refuses
//     to guess: callers pass the code, or we throw.
//
//  2. PAYMENT TYPE. `account_activation` is right for activation, but a plain
//     savings deposit is `deposit`. Defaulting everything to account_activation
//     made every deposit post as an activation fee, which posts to ACTIVATION
//     FEE INCOME rather than the member's savings.
//
//  3. CURRENCY. NaJiki upper-cases currency at the boundary; we do it first so
//     the value we log and the value their wallet keys on cannot differ.
//
// Also mirrored: NaJiki's own phone normalisation (they accept a loose 9..15
// character string and normalise to 2567XXXXXXXX in the gateway adapter), and
// their MAX_MAJOR_AMOUNT bound, so an obviously bad request fails here with a
// Kunity message instead of a 400 from their Zod schema.
// ============================================================================

/** najiki-finance2 src/lib/money.ts: MAX_MAJOR_AMOUNT. */
const MAX_MAJOR_AMOUNT = 999_999_999_999.99;

export interface DepositMetadata {
  memberId?: string | null;
  organizationId?: string | null;
  /**
   * NaJiki tenant code (public.tenants.code), NOT the Kunity organization uuid.
   * `/api/payments/intent` resolves it; pass it through unchanged.
   */
  tenantCode?: string | null;
  paymentTypeCode?: string | null;
  phoneNumber?: string | null;
  reference?: string | null;
  [key: string]: unknown;
}

export class NajikiProvider implements PaymentProvider {
  name = "najiki";

  /**
   * `credentials` lets the caller name the SACCO whose NaJiki key signs this
   * request. It is optional: with none supplied this uses the shared
   * NAJIKI_API_KEY and behaves exactly as before, so the PaymentProvider
   * interface and every other caller are untouched.
   *
   * It cannot be resolved inside this method because that needs a service-role
   * Supabase client, and a provider module must not own database access —
   * the same rule the payout and deposit paths follow.
   */
  async createPaymentIntent(
    amount: number,
    currency: string,
    metadata?: DepositMetadata,
    credentials?: { apiKey?: string | null }
  ): Promise<PaymentIntent> {
    // No fallback origin: guessing where the provider lives is how real payments
    // reached a stale deployment and every top-up failed with an HTML 500.
    const apiUrl = resolveNajikiBaseUrl();
    const host = najikiHostLabel(apiUrl);
    // `in`, not `??`: an explicitly empty key from the caller must stay empty and
    // fail loudly rather than silently fall back to the shared key.
    const apiKey =
      credentials && 'apiKey' in credentials
        ? String(credentials.apiKey ?? '')
        : process.env.NAJIKI_API_KEY || '';
    const applicationCode = process.env.NAJIKI_APPLICATION_CODE || "sacco";

    const md = metadata || {};
    const numericAmount = Number(amount);

    // ---- validate against NaJiki's schema before sending --------------------
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      throw new Error('Payment amount must be a finite number greater than zero');
    }
    if (numericAmount > MAX_MAJOR_AMOUNT) {
      throw new Error('Payment amount is out of range');
    }

    const finalCurrency = String(currency || 'UGX').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(finalCurrency)) {
      throw new Error('Currency must be a three-letter ISO 4217 code');
    }

    // NaJiki REQUIRES a tenant for the `sacco` application (see
    // TENANT_CREDENTIALS_REQUIRED_APP_CODES). Never substitute the org uuid:
    // it is not a tenant code and their lookup will not find it.
    const tenantCode = String(md.tenantCode ?? '').trim();
    if (!tenantCode) {
      throw new Error(
        'A NaJiki tenantCode is required for this payment. ' +
        'It is the SACCO code from NaJiki setup, not the Kunity organization id.'
      );
    }

    const paymentTypeCode = String(
      md.paymentTypeCode || process.env.NAJIKI_PAYMENT_TYPE_CODE || 'deposit'
    ).trim();
    if (!paymentTypeCode) {
      throw new Error('A paymentTypeCode is required');
    }

    const phone = normalizeUgandanPhone(String(md.phoneNumber ?? ''));
    if (!phone.ok) throw new Error(phone.reason || 'A valid phone number is required');

    // The member/entity id the payment is FOR. NaJiki stores this opaquely.
    const externalEntityId = String(md.memberId || md.organizationId || '').trim();
    if (!externalEntityId) {
      throw new Error('An externalEntityId (member id) is required for a payment');
    }

    const idempotencyKey = String(md.reference || '').trim();
    if (idempotencyKey.length < 8) {
      throw new Error('An idempotency key of at least 8 characters is required');
    }

    // ---- exact CreatePaymentRequestSchema shape ----------------------------
    const najikiPayload = {
      applicationCode,
      tenantCode,
      paymentTypeCode,
      externalEntityId,
      amount: numericAmount,
      currency: finalCurrency,
      phoneNumber: phone.normalized,
      idempotencyKey,
      metadata: {
        ...md,
        memberId: md.memberId ?? null,
        organizationId: md.organizationId ?? null,
        tenantCode,
        paymentTypeCode,
      },
    };

    console.log(`[NaJiki] Creating deposit ${numericAmount} ${finalCurrency} type=${paymentTypeCode} tenant=${tenantCode}`);

    let response: Response;
    try {
      response = await fetch(`${apiUrl}/api/payments`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(najikiPayload),
        // Without a timeout a slow NaJiki call would hang the admin request.
        signal: AbortSignal.timeout(20000),
      });
    } catch (error: any) {
      const reason = error?.name === 'TimeoutError' ? 'timed out after 20s' : (error?.message || 'network error');
      console.error(`[NaJiki] Could not reach ${host}: ${reason}`);
      throw new Error(
        `NaJiki could not be reached at ${host} (${reason}). ` +
        'Check that NAJIKI_API_URL points at the live NaJiki deployment.'
      );
    }

    const contentType = response.headers.get("content-type") || "";
    const isJson = contentType.includes("application/json");
    const bodyText = await response.text();

    // A non-JSON answer is never a valid payment API response. In practice it is
    // a framework error page (Next.js `<!DOCTYPE html>`) or a login redirect,
    // which means the configured origin is broken, stale or not NaJiki at all.
    if (!isJson) {
      const looksLikeHtml = /^\s*<!doctype html/i.test(bodyText) || /^\s*<html/i.test(bodyText);
      console.error(
        `[NaJiki] Non-JSON response from ${host}: HTTP ${response.status} ` +
        `(${looksLikeHtml ? 'HTML page' : contentType || 'unknown content type'}) ${bodyText.slice(0, 200)}`
      );
      throw new Error(
        `NaJiki returned ${looksLikeHtml ? 'an HTML page' : 'a non-JSON response'} (HTTP ${response.status}) ` +
        `from ${host} instead of a payment API response. That deployment is broken or stale — ` +
        'check that NAJIKI_API_URL points at the live NaJiki API.'
      );
    }

    let result: any;
    try {
      result = bodyText ? JSON.parse(bodyText) : {};
    } catch {
      console.error(`[NaJiki] Unparseable JSON from ${host}: ${bodyText.slice(0, 200)}`);
      throw new Error(`NaJiki returned an unreadable response (HTTP ${response.status}) from ${host}.`);
    }

    if (!response.ok) {
      console.error("[NaJiki] Payment initiation failed:", JSON.stringify(result, null, 2));
      // Surface their availableTenants list: an unknown tenant code is the most
      // common failure and the list is exactly what an operator needs.
      const available = Array.isArray(result.availableTenants)
        ? ` Available tenants: ${result.availableTenants.join(', ')}.`
        : '';
      throw new Error(
        (result.error || result.message || `NaJiki rejected the payment request (HTTP ${response.status})`) + available
      );
    }

    return {
      // CreatePaymentResponseSchema returns paymentId + reference. The reference
      // is what the webhook and the status route both key on.
      id: result.reference || result.paymentId || result.id || idempotencyKey,
      amount: numericAmount,
      currency: finalCurrency,
      status: result.status || "pending",
      providerInfo: result,
    };
  }

  /**
   * Send money out via POST /api/payouts.
   *
   * Deliberately thin: the withdrawal state machine (claim -> send -> settle,
   * with a reversal for a hard failure) lives in payout-dispatcher.ts, and the
   * payload contract lives in najiki-payout.ts. This method exists so a caller
   * holding a PaymentProvider can pay out without knowing which provider it is.
   */
  async createPayout(request: PayoutRequest, db?: any): Promise<PayoutResult> {
    // `db` is optional: the dispatcher passes its service-role client so the
    // payout can use the SACCO's own NaJiki key. Omitting it keeps the previous
    // behaviour (shared application key) for any caller that has not been given
    // one, including the tests that drive this interface directly.
    return sendPayout(request, db);
  }
}
