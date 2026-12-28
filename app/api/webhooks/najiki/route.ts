import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';
import { verifyNajikiWebhook } from '@/lib/payments/webhook-tenant-verifier';
import { verifyCollectionCallbackOwnership } from '@/lib/payments/collection-callback-ownership';

// Initialize a Supabase client with the service role key to bypass RLS for webhook posting.
function getSupabaseAdmin() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL || 'http://localhost:54321', // Dummy fallback for build phase
    process.env.SUPABASE_SERVICE_ROLE_KEY || 'dummy-key'
  );
}

// Webhook verification lives in its own module now, because it is tenant-aware:
// the SACCO that signed a notification is named in the body (tenantCode /
// tenantId), so we try that tenant's own secret first and then the application
// secret. See lib/payments/webhook-tenant-verifier.ts for the full reasoning,
// including why the application secret must keep working today.
//
// The old single-secret check that used to live here is gone: it compared only
// the application secret, so any holder of that one shared value could forge a
// notification naming any SACCO's payout — and settle_payout_from_notification
// resolves by a global payout id with no organization filter.


// Refund the wallet debit that paid for a NaJiki SMS that failed to deliver. Idempotent: the refund
// reference is derived from smsId, and refund_sms_wallet never refunds the same reference twice.
async function refundFailedSms(
  supabaseAdmin: ReturnType<typeof getSupabaseAdmin>,
  smsId: string
): Promise<'refunded' | 'not_found' | 'error'> {
  const { data: debit, error } = await supabaseAdmin
    .schema('public')
    .from('wallet_transactions')
    .select('wallet_id, amount, reference')
    .eq('description', `najiki_sms:${smsId}`)
    .eq('direction', 'debit')
    .maybeSingle();
  if (error) {
    console.error('[Najiki Webhook] Could not look up SMS debit:', error);
    return 'error';
  }
  if (!debit) return 'not_found';

  const { error: refundErr } = await supabaseAdmin.rpc('refund_sms_wallet', {
    p_wallet_id: debit.wallet_id,
    p_amount: Number(debit.amount),
    p_reference: `refund_najiki_${smsId}`,
    p_debit_reference: debit.reference,
  });
  if (refundErr) {
    console.error('[Najiki Webhook] Refund RPC failed:', refundErr);
    return 'error';
  }
  console.log(`[Najiki Webhook] Refunded failed SMS smsId=${smsId}`);
  return 'refunded';
}

export async function POST(req: Request) {
  try {
    const rawBody = await req.text();
    const signatureHeader = req.headers.get('x-najiki-signature');
    const timestampHeader = req.headers.get('x-najiki-timestamp');

    // The body has to be parsed BEFORE verification now, because the tenant that
    // signed it is named inside the payload (tenantCode/tenantId). Parsing is
    // not a trust decision: nothing below acts on `body` until verification has
    // succeeded, and a body that fails to parse is rejected either way.
    let body;
    try {
      body = JSON.parse(rawBody);
    } catch {
      console.error('[Najiki Webhook] Invalid JSON payload');
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    // 1. Verify webhook signature FIRST, and for the tenant the body names.
    //
    //    The tenant's own secret is tried first, then the application secret.
    //    With no per-tenant webhook secrets configured (every tenant today) this
    //    reduces exactly to the previous application-secret-only behaviour.
    const verification = await verifyNajikiWebhook({
      rawBody,
      signatureHeader,
      timestampHeader,
      body,
      db: getSupabaseAdmin(),
    });

    for (const warning of verification.warnings) console.warn(`[Najiki Webhook] ${warning}`);

    if (!verification.ok) {
      console.error(`[Najiki Webhook] Invalid signature: ${verification.detail}`);
      return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
    }

    console.log(
      `[Najiki Webhook] Signature accepted (${verification.verifiedWith} secret` +
        `${verification.tenantCode ? `, tenant=${verification.tenantCode}` : ''})`
    );

    // SMS delivery updates share this endpoint (NaJiki sends them to the same webhook path).
    // They are not payments: acknowledge them so NaJiki does not treat the call as failed.
    // A 'failed' update means NaJiki could not deliver the message, so the sender's wallet is refunded.
    // The debit was linked to NaJiki's smsId when the message was queued (lib/sms.ts, messaging gateway).
    if (body?.eventType === 'SMS_DELIVERY_UPDATE') {
      const smsId = body.smsId ? String(body.smsId) : '';
      console.log(`[Najiki Webhook] SMS delivery update ${body.reference ?? smsId}: ${body.status}`);
      if (body.status === 'failed' && smsId) {
        const outcome = await refundFailedSms(getSupabaseAdmin(), smsId);
        if (outcome === 'error') {
          // NaJiki does not retry delivery updates, so this must be visible in logs for manual refund.
          console.error(`[Najiki Webhook] REFUND FAILED for smsId=${smsId}; needs manual review`);
          return NextResponse.json({ error: 'Refund failed' }, { status: 500 });
        }
        if (outcome === 'not_found') {
          // The callback can beat the request that links smsId to the debit.
          // Ask NaJiki to retry rather than acknowledging and losing the refund.
          console.warn(`[Najiki Webhook] No debit link yet for smsId=${smsId}; retry required`);
          return NextResponse.json({ error: 'SMS debit link not available yet' }, { status: 503 });
        }
      }
      return NextResponse.json({ received: true, eventType: 'SMS_DELIVERY_UPDATE' });
    }

    // NaJiki webhook payload
    const payloadData = body.data || body;

    // ---- PAYOUT NOTIFICATIONS ------------------------------------------------
    //
    // NaJiki sends partner notifications for withdrawals too, from
    // enqueuePayoutNotificationUnsafe (src/lib/payouts.ts), and they arrive at
    // this same URL — resolvePartnerWebhookUrl returns one path per application.
    // The shape is deliberately different from a collection: `direction:
    // 'payout'`, a `payoutIntentId`, `providerPayoutId`, `fundingStatus`, and no
    // `paymentType`.
    //
    // Without this branch a payout notification falls through to the COLLECTIONS
    // RPC (process_najiki_webhook), which looks up a payment_requests row by
    // reference. There is no such row for a withdrawal, so the money is never
    // settled: a payout NaJiki already PAID stays 'sending' forever, and nothing
    // detects it. Confirmed by driving this route with NaJiki's real payload
    // shape and its real signer.
    const isPayoutNotification = payloadData.direction === 'payout' || !!payloadData.payoutIntentId;
    if (isPayoutNotification) {
      const payoutStatus = String(payloadData.status || '').trim().toLowerCase();
      const payoutReference = payloadData.reference ? String(payloadData.reference) : '';
      const payoutMetadata = (payloadData.metadata || {}) as Record<string, unknown>;
      const kunityPayoutId =
        typeof payoutMetadata.kunityPayoutId === 'string' ? payoutMetadata.kunityPayoutId : '';

      console.log(
        `[Najiki Webhook] Payout notification ${payoutReference}: status=${payoutStatus}` +
          ` kunityPayoutId=${kunityPayoutId || 'unknown'}`
      );

      if (!kunityPayoutId && !payoutReference) {
        // Nothing identifies the row. 400 is correct: NaJiki will not retry a
        // malformed body into a different answer.
        return NextResponse.json({ error: 'Payout notification has no id' }, { status: 400 });
      }

      // Only terminal states settle the queue. 'processing'/anything else is
      // acknowledged and left alone — the reconciliation pass owns those.
      if (payoutStatus !== 'success' && payoutStatus !== 'failed') {
        return NextResponse.json({ received: true, direction: 'payout', status: payoutStatus });
      }

      const admin = getSupabaseAdmin();

      // SECURITY: the body names the tenant, and `settle_payout_from_notification`
      // resolves by a GLOBAL payout id with no organization filter. So the tenant
      // in the body must be the tenant that owns the payout row we are about to
      // settle. Without this, a legitimate signature for SACCO B could settle
      // SACCO A's payout — a mislabelled forgery, or a genuinely misrouted
      // notification. This check works today, with no per-tenant secret.
      //
      // Fail closed: if we can name the payout but cannot confirm which tenant
      // owns it, we refuse (500) so NaJiki retries rather than settling blind.
      {
        const claimedCode = (payloadData.tenantCode ?? body?.tenantCode ?? null) as string | null;
        const claimedId = (payloadData.tenantId ?? body?.tenantId ?? null) as string | null;

        if (claimedCode || claimedId) {
          const { data: owner, error: ownerErr } = await admin
            .schema('kunity')
            .from('withdrawal_payouts')
            .select('id, organization_id')
            .eq(kunityPayoutId ? 'id' : 'provider_ref', kunityPayoutId || payoutReference)
            .maybeSingle();

          if (ownerErr) {
            console.error('[Najiki Webhook] Could not resolve payout owner:', ownerErr);
            return NextResponse.json({ error: 'Could not verify payout tenant' }, { status: 500 });
          }

          if (owner?.organization_id) {
            const { data: org, error: orgErr } = await admin
              .schema('kunity')
              .from('organizations')
              .select('id, code')
              .eq('id', owner.organization_id)
              .maybeSingle();

            if (orgErr) {
              console.error('[Najiki Webhook] Could not read owning organization:', orgErr);
              return NextResponse.json({ error: 'Could not verify payout tenant' }, { status: 500 });
            }

            // `public.tenants.code` is the NaJiki tenant code and does NOT always
            // match the organization code (org `k-unity-sac` is tenant `kun-sac`),
            // so the comparison is on the tenant id, which is the organization id.
            const orgMatchesId =
              claimedId && String(org?.id ?? '').toLowerCase() === String(claimedId).toLowerCase();

            if (!orgMatchesId) {
              // No UUID cast: live tenant codes include non-UUID strings.
              const { data: tenant, error: tenantErr } = await admin
                .schema('public')
                .from('tenants')
                .select('id, code')
                .eq('code', String(claimedCode ?? ''))
                .maybeSingle();

              if (tenantErr) {
                console.error('[Najiki Webhook] Could not resolve claimed tenant:', tenantErr);
                return NextResponse.json({ error: 'Could not verify payout tenant' }, { status: 500 });
              }

              const tenantMatchesOrg =
                tenant && String(tenant.id).toLowerCase() === String(org?.id ?? '').toLowerCase();

              if (!tenantMatchesOrg) {
                console.error(
                  `[Najiki Webhook] Payout tenant mismatch: payout=${kunityPayoutId || payoutReference} ` +
                    `belongs to org=${org?.code ?? owner.organization_id} but the body claims ` +
                    `tenantCode=${claimedCode ?? 'none'} tenantId=${claimedId ?? 'none'}. Refusing to settle.`
                );
                return NextResponse.json({ error: 'Payout tenant mismatch' }, { status: 403 });
              }
            }
          }
        }
      }
      const { data: settled, error: settleErr } = await admin.schema('kunity').rpc(
        'settle_payout_from_notification',
        {
          p_kunity_payout_id: kunityPayoutId || null,
          p_najiki_reference: payoutReference || null,
          p_succeeded: payoutStatus === 'success',
          p_failure_reason: payloadData.failureReason ?? null,
          p_provider_ref: payloadData.providerPayoutId ?? null,
        }
      );

      if (settleErr) {
        console.error('[Najiki Webhook] Payout settle RPC failed:', settleErr);
        // 500 so NaJiki retries: the money HAS moved, so this must not be lost.
        return NextResponse.json({ error: 'Could not settle payout' }, { status: 500 });
      }

      console.log('[Najiki Webhook] Payout settled:', settled);
      return NextResponse.json({ success: true, direction: 'payout', result: settled });
    }

    const {
      reference,
      amount,
      externalEntityId,
      paymentType,
      metadata,
      fee = 0 // Default to 0 if fee not provided
    } = payloadData;

    // SECURITY (pentest 2026-10-17): normalize status casing before every
    // comparison. An unrecognized status used to fall through the SMS branch to
    // the generic payment RPC, which ACKed it with 200 ("intermediate status
    // recorded") while never crediting the wallet — silent money loss if a
    // provider ever changes casing ("SUCCESS" vs "success").
    const status = String(payloadData.status || '').trim().toLowerCase();

    const finalPaymentType = paymentType || payloadData.paymentTypeCode || metadata?.paymentTypeCode;
    const isSuccessfulPaymentStatus = status === 'success' || status === 'successful';
    const isFailedPaymentStatus = ['failed', 'failure', 'cancelled', 'canceled', 'expired', 'rejected'].includes(status);

    if (!reference && !externalEntityId) {
      console.error('[Najiki Webhook] Missing reference or externalEntityId');
      return NextResponse.json({ error: 'Missing reference or externalEntityId' }, { status: 400 });
    }

    console.log(`[Najiki Webhook] Processing payment: reference=${reference}, status=${status}, amount=${amount}, fee=${fee}`);

    const supabaseAdmin = getSupabaseAdmin();

    if (finalPaymentType === 'BUY_SMS' && (isSuccessfulPaymentStatus || isFailedPaymentStatus)) {
      const terminalLedgerStatus = isSuccessfulPaymentStatus ? 'success' : 'failed';
      console.log(`[Najiki Webhook] Handling SMS Topup ${terminalLedgerStatus} for reference=${reference}`);
      if (!reference) {
        return NextResponse.json({ error: 'Missing SMS top-up reference' }, { status: 400 });
      }

      // Resolve the ledger transaction by exact, parameterized id/reference lookup.
      // During a very fast callback, the NaJiki reference may arrive before the
      // create-payment response has linked our pre-written row. NaJiki echoes
      // metadata.reference, which is the local idempotency reference we wrote first.
      const lookupReferences = [...new Set([
        typeof reference === 'string' ? reference.trim() : '',
        typeof metadata?.reference === 'string' ? metadata.reference.trim() : '',
      ].filter(Boolean))];
      let request = null;
      let lookupError = null;
      for (const lookupReference of lookupReferences) {
        if (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(lookupReference)) {
          const { data, error } = await supabaseAdmin
            .schema('public')
            .from('wallet_transactions')
            .select('*')
            .eq('id', lookupReference)
            .maybeSingle();
          request = data;
          lookupError = error;
        }
        if (!request && !lookupError) {
          const { data, error } = await supabaseAdmin
            .schema('public')
            .from('wallet_transactions')
            .select('*')
            .eq('reference', lookupReference)
            .maybeSingle();
          request = data;
          lookupError = error;
        }
        if (request || lookupError) break;
      }
      if (lookupError) {
        console.error('[Najiki Webhook] SMS top-up lookup failed:', lookupError);
        return NextResponse.json({ error: 'Could not verify SMS top-up' }, { status: 500 });
      }
      if (!request) {
        // NaJiki treats most 4xx responses as permanent. 503 is deliberate:
        // this can be the create-response/link race, so ask it to retry rather
        // than permanently dropping a paid top-up.
        return NextResponse.json({ error: 'SMS top-up transaction not found yet' }, { status: 503 });
      }
      if (request.type !== 'sms_topup' || request.direction !== 'credit') {
        return NextResponse.json({ error: 'Transaction is not a pending SMS top-up' }, { status: 409 });
      }
      if (!request.tenant_id || String(request.tenant_id) !== String(externalEntityId || '')) {
        console.error(`[Najiki Webhook] SMS top-up tenant mismatch for reference=${reference}`);
        return NextResponse.json({ error: 'SMS top-up tenant mismatch' }, { status: 409 });
      }

      const incomingAmount = Number(amount);
      const storedAmount = Number(request.amount);
      if (!Number.isFinite(incomingAmount) || incomingAmount <= 0
          || !Number.isFinite(storedAmount) || storedAmount <= 0
          || Math.abs(incomingAmount - storedAmount) > 0.01) {
        console.error(`[Najiki Webhook] Invalid or mismatched SMS top-up amount: incoming ${amount} != stored ${request.amount}`);
        return NextResponse.json({ error: 'Amount mismatch' }, { status: 400 });
      }

      const incomingCurrency = typeof payloadData.currency === 'string'
        ? payloadData.currency.trim().toUpperCase()
        : '';
      const storedCurrency = typeof request.currency === 'string' && request.currency.trim()
        ? request.currency.trim().toUpperCase()
        : 'UGX';
      if (!incomingCurrency || incomingCurrency !== storedCurrency) {
        console.error(`[Najiki Webhook] Invalid or mismatched SMS top-up currency: incoming ${incomingCurrency || '(missing)'} != stored ${storedCurrency}`);
        return NextResponse.json({ error: 'Currency mismatch' }, { status: 409 });
      }

      const alreadyCredited = request.note === 'success' || request.status === 'success';
      const alreadyFailed = request.note === 'failed' || request.status === 'failed';
      const ledgerIsPending = (!request.note || request.note === 'pending')
        && (!request.status || request.status === 'pending');
      if (isSuccessfulPaymentStatus && alreadyFailed) {
        return NextResponse.json({ error: 'SMS top-up was already marked failed' }, { status: 409 });
      }
      if (isFailedPaymentStatus && alreadyCredited) {
        return NextResponse.json({ error: 'SMS top-up was already credited' }, { status: 409 });
      }
      if (!alreadyCredited && !alreadyFailed && !ledgerIsPending) {
        return NextResponse.json({ error: 'SMS top-up transaction is not pending' }, { status: 409 });
      }

      // Keep Kunity's payment_requests record in sync with terminal provider
      // callbacks. The SQL payment RPC records BUY_SMS status without posting a
      // SACCO journal; only its success path below credits the separate SMS wallet.
      const { data: paymentResult, error: paymentRpcError } = await supabaseAdmin
        .schema('kunity')
        .rpc('process_najiki_webhook', {
          p_reference: reference,
          p_status: status,
          p_amount: incomingAmount,
          p_fee: fee,
          p_external_entity_id: externalEntityId,
          p_payment_type: finalPaymentType,
          p_payload: body,
        });
      if (paymentRpcError) {
        console.error('[Najiki Webhook] Could not record SMS payment status:', paymentRpcError);
        return NextResponse.json({ error: 'Could not record SMS payment status' }, { status: 500 });
      }
      if (paymentResult?.success === false && paymentResult.error !== 'Unknown payment reference') {
        console.error('[Najiki Webhook] SMS payment rejected by payment ledger:', paymentResult);
        return NextResponse.json({ error: paymentResult.error || 'SMS payment rejected' }, { status: 409 });
      }
      if (paymentResult?.error === 'Unknown payment reference') {
        // The wallet top-up row is the authoritative credit record. The companion
        // payment_requests row is best-effort and is written after the provider
        // returns its reference, so it can legitimately be absent during a race.
        console.warn(`[Najiki Webhook] No payment_requests row yet for SMS reference=${reference}; wallet ledger remains authoritative`);
      }
      const paymentRequestStatus = String(paymentResult?.status || '').toLowerCase();
      if (isSuccessfulPaymentStatus && paymentRequestStatus === 'failed') {
        return NextResponse.json({ error: 'SMS payment was already marked failed' }, { status: 409 });
      }
      if (isFailedPaymentStatus && paymentRequestStatus === 'success') {
        return NextResponse.json({ error: 'SMS payment was already marked successful' }, { status: 409 });
      }

      if (isFailedPaymentStatus) {
        if (alreadyFailed) {
          console.log(`[Najiki Webhook] SMS Topup failure already recorded for reference=${reference}`);
          return NextResponse.json({ success: true, message: 'Already processed' });
        }

        // Record the provider's terminal failure without changing the wallet balance.
        // Match the values we read so a concurrent success callback/credit cannot
        // be overwritten by this failure.
        let failedUpdate = supabaseAdmin
          .schema('public')
          .from('wallet_transactions')
          .update({ note: 'failed', status: 'failed', updated_at: new Date().toISOString() })
          .eq('id', request.id);
        failedUpdate = request.note == null
          ? failedUpdate.is('note', null)
          : failedUpdate.eq('note', request.note);
        failedUpdate = request.status == null
          ? failedUpdate.is('status', null)
          : failedUpdate.eq('status', request.status);

        const { data: failedRow, error: failedUpdateError } = await failedUpdate
          .select('id')
          .maybeSingle();
        if (failedUpdateError) {
          console.error('[Najiki Webhook] Could not mark SMS top-up failed:', failedUpdateError);
          return NextResponse.json({ error: 'Could not record SMS top-up failure' }, { status: 500 });
        }
        if (!failedRow) {
          const { data: latestRow, error: latestReadError } = await supabaseAdmin
            .schema('public')
            .from('wallet_transactions')
            .select('note, status')
            .eq('id', request.id)
            .maybeSingle();
          if (latestReadError) {
            console.error('[Najiki Webhook] Could not verify SMS top-up failure state:', latestReadError);
            return NextResponse.json({ error: 'Could not verify SMS top-up failure state' }, { status: 500 });
          }
          if (latestRow?.note === 'success' || latestRow?.status === 'success') {
            return NextResponse.json({ error: 'SMS top-up was already credited' }, { status: 409 });
          }
          if (latestRow?.note !== 'failed' && latestRow?.status !== 'failed') {
            return NextResponse.json({ error: 'Could not record SMS top-up failure' }, { status: 500 });
          }
        }

        console.log(`[Najiki Webhook] SMS Topup marked failed for reference=${reference}`);
        return NextResponse.json({ success: true, message: 'SMS top-up marked failed' });
      }

      if (alreadyCredited) {
        console.log(`[Najiki Webhook] SMS Topup already processed for reference=${reference}`);
        return NextResponse.json({ success: true, message: 'Already processed' });
      }

      const { error: creditErr } = await supabaseAdmin.rpc('credit_sms_wallet_idempotent', {
        p_wallet_id: request.wallet_id,
        p_transaction_id: request.id,
        p_amount: storedAmount,
      });

      if (creditErr) {
        console.error('[Najiki Webhook] Error crediting wallet balance:', creditErr);
        return NextResponse.json({ error: 'Failed to credit wallet' }, { status: 500 });
      }
      console.log(`[Najiki Webhook] Successfully credited SMS wallet for reference=${reference}`);
      return NextResponse.json({ success: true, message: 'SMS Topup credited' });
    }

    // A signature authenticates Najiki, not the owner of the referenced Kunity
    // row. Bind ordinary collections to that row before invoking the
    // service-role RPC. In particular, one SACCO's tenant secret must not be
    // able to settle another SACCO's payment, and a member id in the callback
    // must not redirect settlement to a different member. The specialized
    // BUY_SMS fast path above has its own wallet-tenant and ledger checks.
    const ownership = await verifyCollectionCallbackOwnership({
      db: supabaseAdmin,
      reference: typeof reference === 'string' ? reference : '',
      externalEntityId,
      metadata: metadata && typeof metadata === 'object' ? metadata : null,
      body,
    });
    if (!ownership.ok) {
      console.error(
        `[Najiki Webhook] Collection ownership rejected for reference=${reference}: ` +
          `${ownership.code} (${ownership.error})`
      );
      return NextResponse.json(
        { error: ownership.error, code: ownership.code },
        { status: ownership.status }
      );
    }

    // 2. Call our ATOMIC PostgreSQL function to process everything in one transaction
    const { data: result, error: rpcError } = await supabaseAdmin.schema('kunity').rpc('process_najiki_webhook', {
      p_reference: reference,
      p_status: status,
      p_amount: amount,
      p_fee: fee,
      p_external_entity_id: externalEntityId,
      p_payment_type: finalPaymentType,
      p_payload: body
    });

    if (rpcError) {
      const correlationId = crypto.randomUUID();
      console.error(`[webhooks/najiki rpc] ${correlationId}:`, rpcError);
      return NextResponse.json(
        { error: 'Internal server error', correlationId },
        { status: 500, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    console.log('[Najiki Webhook] Success:', result);

    // Current NaJiki treats 4xx responses (except 408/429) as permanent and
    // will not retry them. A missing reference can be a create-response race,
    // so return a retryable 503 for that case. Signed amount/currency/type
    // mismatches are permanent business rejections and remain 409.
    if (result && result.success === false) {
      console.error('[Najiki Webhook] Rejected by ledger:', result);
      const statusCode = result.error === 'Unknown payment reference' ? 503 : 409;
      return NextResponse.json({ error: result.error || 'Rejected', data: result }, { status: statusCode });
    }

    // Only the settlement path that newly records the payment sends its receipt.
    try {
      const { notifySettledPayment } = await import('@/lib/money-notifications');
      await notifySettledPayment(supabaseAdmin as any, result, reference);
    } catch (error) {
      console.warn('[Najiki Webhook] Receipt notification failed:', error);
    }

    // Returns a 200 OK so NaJiki knows we received it
    return NextResponse.json({ success: true, data: result });
  } catch (error: any) {
    console.error('[Najiki Webhook] Unhandled error:', error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
