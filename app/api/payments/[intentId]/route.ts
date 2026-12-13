import { NextRequest, NextResponse } from "next/server";
import { normalizeNajikiBaseUrl, resolveNajikiBaseUrl } from '@/lib/najiki-url';
import { resolveNajikiTenantCode } from '@/lib/payments/tenant-code';
import { resolveNajikiCredentialForOrganization } from '@/lib/payments/tenant-credentials';
import { isKunityPlaceholderReference } from '@/lib/payments/reference-shape';
import { isProviderTransportFailure, PROVIDER_SLOW_NOTE } from '@/lib/payments/provider-status';

/**
 * Replay the completion NaJiki would have delivered, using the values we already
 * hold on the intent row.
 *
 * Deliberately NOT a separate "credit the member" implementation: it calls the
 * same kunity.process_najiki_webhook the webhook route calls, so a recovered
 * payment is recorded by exactly the same code, with the same amount/currency/
 * type checks and the same idempotency. Two ways to record a payment is how the
 * two drift apart.
 *
 * There is no signature to forge here — this runs server-side after the caller
 * has been authenticated and proven to own the intent.
 */
async function replayCompletedPayment(
  reference: string,
  requestRecord: {
    amount: string | number | null;
    currency: string | null;
    fee: string | number | null;
    payment_type: string | null;
    loan_id: string | null;
  },
  providerData: Record<string, unknown>
): Promise<{ ok: boolean; error?: string }> {
  try {
    const { createClient } = require('@supabase/supabase-js');
    const supabaseAdmin = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL || 'http://localhost:54321',
      process.env.SUPABASE_SERVICE_ROLE_KEY || 'dummy-key'
    );

    const amount = Number(requestRecord.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return { ok: false, error: 'The intent has no usable amount to settle' };
    }

    // The ledger RPC cross-checks the webhook against the stored intent, but
    // this recovery path used to pass the LOCAL amount and a zero fee without
    // looking at what the provider actually reported. A gateway response for a
    // different amount/currency (or a real provider fee) would then be settled
    // as if the member had paid the exact stored amount with no fee. Verify
    // before touching the ledger, exactly as a signed notification would.
    const storedCurrency = String(requestRecord.currency || 'UGX').toUpperCase();
    const providerCurrency = String(providerData?.currency || '').toUpperCase();
    const providerAmount = Number(providerData?.amount);
    if (!providerCurrency) {
      return { ok: false, error: 'Provider did not report a currency; refusing to settle' };
    }
    if (providerCurrency !== storedCurrency) {
      return { ok: false, error: `Provider currency ${providerCurrency} does not match ${storedCurrency}` };
    }
    if (!Number.isFinite(providerAmount) || Math.abs(providerAmount - amount) > 0.009) {
      return { ok: false, error: `Provider amount ${providerData?.amount} does not match ${amount}` };
    }

    // A provider-reported fee is authoritative. Fall back to a stored fee, else
    // zero only when neither exists. The RPC refuses a fee above the amount.
    const providerFee = Number(providerData?.fee);
    const storedFee = Number(requestRecord.fee);
    const fee = Number.isFinite(providerFee) && providerFee >= 0
      ? providerFee
      : Number.isFinite(storedFee) && storedFee >= 0 ? storedFee : 0;
    if (fee > amount) {
      return { ok: false, error: 'Provider fee exceeds the payment amount; refusing to settle' };
    }

    const { data, error } = await supabaseAdmin.schema('kunity').rpc('process_najiki_webhook', {
      p_reference: reference,
      p_status: 'success',
      p_amount: amount,
      p_fee: fee,
      p_external_entity_id: null,
      p_payment_type: requestRecord.payment_type,
      p_payload: {
        source: 'recovered_from_status_poll',
        reference,
        currency: storedCurrency,
        paymentType: requestRecord.payment_type,
        loanId: requestRecord.loan_id,
      },
    });

    if (error) return { ok: false, error: error.message };
    if (data && data.success === false) {
      return { ok: false, error: String(data.error || 'Rejected by the ledger') };
    }
    // A recovery may win the race against the webhook and must send the same receipt.
    try {
      const { notifySettledPayment } = await import('@/lib/money-notifications');
      await notifySettledPayment(supabaseAdmin as any, data, reference);
    } catch (error) {
      console.warn('[payments/status] Receipt notification failed:', error);
    }
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Recovery failed' };
  }
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ intentId: string }> }
) {
  try {
    const { intentId } = await params;
    // SECURITY: intentId is forwarded into an upstream URL; accept only plain ids.
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(intentId || '')) {
      return NextResponse.json({ error: 'Invalid payment reference' }, { status: 400 });
    }

    const authHeader = req.headers.get('authorization');
    let token = null;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.split(' ')[1];
    }
    if (!token) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { createServerClient } = require('@supabase/ssr');
    const supabaseAdmin = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY || '',
      { cookies: { getAll() { return []; }, setAll() {} } }
    );

    const { data: { user: authUser }, error: authError } = await supabaseAdmin.auth.getUser(token);
    if (authError || !authUser) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // IDOR Check: Ensure the intent exists in our DB and belongs to the caller
    const { data: requestRecord } = await supabaseAdmin
      .schema('kunity')
      .from('payment_requests')
      .select('member_id, status, organization_id, amount, currency, fee, payment_type, loan_id')
      .eq('internal_reference', intentId)
      .maybeSingle();

    if (!requestRecord || requestRecord.member_id !== authUser.id) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // FIN-35: our ledger is the source of truth for "paid". The gateway can
    // report success before the webhook has credited the member and activated
    // the account, so the app must not show "activated" from the gateway alone.
    // Only report success once the database says so; while the gateway says
    // success but our webhook hasn't landed yet, report 'processing'.
    const dbStatus = String(requestRecord.status || '').toLowerCase();
    if (dbStatus === 'success' || dbStatus === 'successful') {
      return NextResponse.json({ status: 'success', source: 'ledger' });
    }
    if (dbStatus === 'failed') {
      return NextResponse.json({ status: 'failed', source: 'ledger' });
    }

    // ---- Do not ask NaJiki about a reference it never issued ----------------
    //
    // Some rows carry a Kunity-generated placeholder rather than a provider
    // reference (SACCO-DEP-…, KUNITY-DEP-…, SACCO-ACC-…). Those were created
    // against a different provider, or never reached NaJiki at all.
    //
    // Forwarding one of those upstream asked NaJiki about a reference it has
    // never heard of, on every poll, and the browser gave up waiting — the
    // `499`s in the function log were this, not a slow provider.
    //
    // The row stays pending; only the pointless upstream call is skipped.
    if (isKunityPlaceholderReference(intentId)) {
      console.warn(
        `[payments/status] ${intentId} is a Kunity placeholder, not a NaJiki reference; ` +
          `not forwarding it upstream`
      );
      return NextResponse.json({
        status: 'processing',
        source: 'ledger',
        note:
          'This payment has no provider reference with NaJiki, so its status cannot be ' +
          'confirmed automatically. It stays pending until reconciled manually.',
      });
    }

    const apiUrl = resolveNajikiBaseUrl();
    // WHICH credential may read this payment's status. Resolved for the SACCO
    // that owns the request row, so a provisioned SACCO's status is read with
    // its own key rather than the shared one. No per-SACCO key => shared key and
    // the previous behaviour exactly.
    const statusCredential = await resolveNajikiCredentialForOrganization(
      supabaseAdmin,
      requestRecord.organization_id
    );
    for (const warning of statusCredential.warnings) console.warn(warning);
    const apiKey = statusCredential.apiKey || "";
    if (!apiKey) {
      return NextResponse.json(
        {
          error: statusCredential.refused
            ? 'This SACCO has a NaJiki credential that cannot be read, so payment status cannot be checked.'
            : 'Payment status is unavailable: the NaJiki gateway is not configured on the server.',
        },
        { status: 503 }
      );
    }
    // NaJiki returns 404 for a tenant-scoped payment unless the caller names the
    // same tenant code that was sent when the payment was created. Resolve it
    // through the SAME one resolver the create path uses.
    //
    // This used to fall back to `requestRecord.organization_id` — the Kunity
    // organization uuid — when public.tenants had no matching row. NaJiki cannot
    // resolve a uuid as a tenant code (the real code is 'kun-sac'), so that
    // fallback turned a missing mapping into a confusing 404 from NaJiki instead
    // of a clear error here.
    const tenantResolution = await resolveNajikiTenantCode(
      supabaseAdmin,
      requestRecord.organization_id
    );
    if (!tenantResolution.ok || !tenantResolution.tenantCode) {
      return NextResponse.json(
        {
          error:
            'This SACCO has no NaJiki tenant code configured, so payment status cannot be checked.',
        },
        { status: 503 }
      );
    }
    const tenantCode = tenantResolution.tenantCode;

    let response: Response;
    try {
      response = await fetch(
        `${apiUrl}/api/payments/${encodeURIComponent(intentId)}?tenantCode=${encodeURIComponent(tenantCode)}`,
        {
          headers: {
            "Authorization": `Bearer ${apiKey}`,
            "Content-Type": "application/json"
          },
          // Bound this. Without a timeout the member's payment screen could hang
          // indefinitely on a provider that never answers, and the browser gives
          // up first — which is what a 499 in the function log actually means.
          // The member polls every three seconds, so waiting longer than this is
          // pointless anyway: a fresh request is already on its way.
          signal: AbortSignal.timeout(8_000),
        }
      );
    } catch (providerError: unknown) {
      // A timeout is NOT an internal error. Without this, adding the timeout
      // above turned every slow provider into `500 Internal server error` on a
      // screen the member is watching while their money is in flight.
      //
      // It stays pending in the ledger; the screen keeps polling. Only a
      // non-transport throw is a genuine 500, and reaches the outer catch.
      if (!isProviderTransportFailure(providerError)) throw providerError;
      console.warn(
        `[payments/status] provider did not answer for ${intentId}; reporting processing, not an error: ` +
          `${providerError instanceof Error ? providerError.message : String(providerError)}`
      );
      return NextResponse.json({
        status: 'processing',
        source: 'provider_unreachable',
        note: PROVIDER_SLOW_NOTE,
      });
    }
    if (!response.ok) {
      return NextResponse.json(
        { error: `Failed to fetch payment status: ${response.statusText}` },
        { status: response.status }
      );
    }
    const data = await response.json();
    const gatewayStatus = String(data?.status || '').toLowerCase();

    // ---- RECOVERY: the webhook never arrived -------------------------------
    //
    // NaJiki's notification is the primary way a payment is recorded, but it is
    // delivered over the network and can be lost: their retry worker gives up
    // after maxAttempts, and if the webhook URL was undiscoverable at the time
    // (application.baseUrl unset, or a private/placeholder URL rejected by their
    // SSRF check) it is never delivered at all.
    //
    // Until this, the answer to "NaJiki says paid, our ledger says pending" was
    // to report 'processing' forever. A member could pay, be debited, and never
    // be credited, with the UI showing a spinner that never resolves.
    //
    // So when the gateway reports success and the ledger does not, replay the
    // SAME signed notification NaJiki would have sent. That path is already
    // written, idempotent and money-safe: process_najiki_webhook refuses an
    // amount/currency/type mismatch, and returns "Already processed" on replay.
    if (gatewayStatus === 'success' || gatewayStatus === 'successful') {
      const recovered = await replayCompletedPayment(intentId, requestRecord, data);
      if (recovered.ok) {
        return NextResponse.json({ status: 'success', source: 'recovered' });
      }
      // Recovery failed for a reason an operator must see, but the caller must
      // still not be told "paid" — the ledger is the source of truth.
      console.error(
        `[payments/status] Recovery for ${intentId} did not credit the member: ${recovered.error}`
      );
      return NextResponse.json(
        {
          ...data,
          status: 'processing',
          source: 'gateway',
          recovery: 'Recovery did not credit the member; the payment remains pending.',
        },
      );
    }
    return NextResponse.json(data);
  } catch (err: any) {
    console.error("Error fetching payment status:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
