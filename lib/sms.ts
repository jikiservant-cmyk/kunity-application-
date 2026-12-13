import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';
import { interpolateTemplate } from './sms-templates';
import { normalizeUgandanPhone } from './validators';
import { smsSegments } from './sms-segments';
import { normalizeNajikiBaseUrl } from './najiki-url';
import { resolveNajikiTenantCode } from './payments/tenant-code';
import { resolveNajikiCredentialForOrganization } from './payments/tenant-credentials';

export interface SmsResult {
  success: boolean;
  messageId?: string;
  error?: string;
  costUGX?: number;
  newBalanceUGX?: number;
}

/**
 * Shared utility to dispatch SMS messages with Sacco wallet checks and ledgers.
 * Guaranteed to execute and be awaited synchronously for serverless safety.
 */
export async function sendSms({
  tenantId,
  recipientPhone,
  message,
  eventType,
  originUrl,
  templateData,
  idempotencyKey
}: {
  tenantId: string;
  recipientPhone: string;
  message?: string;
  eventType: string;
  originUrl?: string;
  templateData?: Record<string, string | number>;
  idempotencyKey?: string;
}): Promise<SmsResult> {
  try {
    // 0. Normalize and validate recipient phone number centrally
    const phoneResult = normalizeUgandanPhone(recipientPhone);
    if (!phoneResult.valid) {
      return { success: false, error: phoneResult.error || 'Invalid recipient phone number' };
    }
    const cleanPhone = phoneResult.phone;

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

    if (!supabaseUrl || !supabaseServiceKey) {
      console.error('[SMS Service] Configuration error: Missing URL or service role key.');
      return { success: false, error: 'Server database configuration missing' };
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    let applicationId = null;
    try {
      const { data: tenantData } = await supabaseAdmin
        .schema('public')
        .from('tenants')
        .select('application_id')
        .eq('id', tenantId)
        .maybeSingle();
      if (tenantData) {
        applicationId = tenantData.application_id;
      }
    } catch (e) {
      console.error('[SMS Service] Error fetching application_id for tenant:', e);
    }

    // Resolve custom template if available
    let finalMessage = message || '';

    if (eventType && templateData) {
      // SECURITY: never interpolate raw values into PostgREST .or() filters —
      // strip anything that could alter the filter expression.
      const safeEventType = String(eventType).replace(/[^A-Za-z0-9_-]/g, '');
      if (safeEventType) {
        const { data: templateRecord, error: tmplErr } = await supabaseAdmin
          .schema('public')
          .from('sms_templates')
          .select('*')
          .eq('tenant_id', tenantId)
          .eq('event_code', safeEventType)
          .eq('is_active', true)
          .maybeSingle();

        const templateBody = templateRecord?.body;
        if (!tmplErr && templateBody) {
          finalMessage = interpolateTemplate(templateBody, templateData);
        } else if (finalMessage) {
          finalMessage = interpolateTemplate(finalMessage, templateData);
        }
      }
    } else if (templateData && finalMessage) {
      finalMessage = interpolateTemplate(finalMessage, templateData);
    }

    if (!finalMessage.trim()) {
      return { success: false, error: 'No message content provided or resolved from template.' };
    }

    // 1. Calculate message cost details
    // SECURITY (pentest 2026-10-13): real GSM-7 / UCS-2 segment count.
    const segments = smsSegments(finalMessage.trim());
    const defaultCostPerSms = 50.00;

    // 2. Fetch active wallet from public.wallets (Sacco schema)
    let wallet = null;
    const { data: existingWallet, error: fetchWalletErr } = await supabaseAdmin
      .schema('public')
      .from('wallets')
      .select('*')
      .eq('tenant_id', tenantId)
      .maybeSingle();

    if (fetchWalletErr) {
      console.error('[SMS Service] Error fetching tenant wallet:', fetchWalletErr);
    }

    if (!existingWallet && !fetchWalletErr) {
      console.log(`[SMS Service] Auto-provisioning default sacco wallet for organization ${tenantId}...`);
      const { data: newWallet, error: createWalletErr } = await supabaseAdmin
        .schema('public')
        .from('wallets')
        .insert({
          tenant_id: tenantId,
          balance: 0.00,
          sms_rate: 50.00
        })
        .select('*')
        .maybeSingle();

      if (createWalletErr) {
        // FIN-29: a concurrent request may have provisioned the wallet first
        // (unique tenant) — re-fetch instead of failing the dispatch.
        const { data: refetched } = await supabaseAdmin
          .schema('public')
          .from('wallets')
          .select('*')
          .eq('tenant_id', tenantId)
          .maybeSingle();
        if (refetched) {
          wallet = refetched;
        } else {
          console.error('[SMS Service] Error provisioning default wallet:', createWalletErr);
        }
      } else {
        wallet = newWallet;
      }
    } else {
      wallet = existingWallet;
    }

    // FIN-28: sanitize the wallet's SMS rate — a stored 0, negative, or
    // non-finite rate must never make messages free (or the cost math NaN).
    // `wallet.sms_rate ? ...` alone passes "0" through (truthy string).
    const parsedRate = parseFloat(String(wallet?.sms_rate ?? ''));
    const effectiveRate = Number.isFinite(parsedRate) && parsedRate > 0 ? parsedRate : defaultCostPerSms;
    let totalCost = segments * effectiveRate;
    const currentBalance = wallet ? parseFloat(wallet.balance) : 0;
    const finalBalance = currentBalance - totalCost;

    // Check if wallet is active and has sufficient funds
    if (!wallet || currentBalance < totalCost) {
      const errorMsg = !wallet
        ? 'Tenant wallet not found'
        : `Insufficient funds: Required ${totalCost} UGX, balance is ${currentBalance} UGX`;

      console.warn(`[SMS Service] Dispatch aborted. ${errorMsg}`);

      // Log a failed event in the SMS logs for Sacco admins if possible
      const { error: logFailedErr } = await supabaseAdmin
        .schema('kunity')
        .from('sms_dispatch_log')
        .insert({
          tenant_id: tenantId,
          application_id: applicationId,
          phone_number: cleanPhone,
          compiled_message: finalMessage,
          cost: 0,
          transaction_type: 'debit',
          status: 'failed',
          event_code: eventType,
          provider_message_id: `failed_${Date.now()}`
        });

      if (logFailedErr) {
        console.warn(`[SMS Service] Optional failed log insertion skipped: ${logFailedErr.message}`);
      }

      return { success: false, error: errorMsg };
    }

    // FIN-32: never derive the debit key from message CONTENT. A content hash
    // makes an identical message to the same phone look like a replay, so the
    // second send went out without being charged. Callers that need retry
    // safety pass a stable idempotencyKey (per member, per broadcast
    // request, or per payment reference). Derived before the dispatch guard
    // below, which also hands it to NaJiki as the deduplication key.
    const resolvedIdempotencyKey = idempotencyKey
      ? `debit_${idempotencyKey}`
      : `debit_${crypto.randomUUID()}`;

    // 6. Resolve the NaJiki gateway configuration BEFORE taking any money.
    //    Previously the wallet was debited first and the configuration was only
    //    checked afterwards, so a missing NaJiki URL/key — or a SACCO whose NaJiki
    //    tenant code does not resolve — returned an error with the charge already
    //    committed and no message sent and no refund. Fail closed before the debit.
    const najikiUrl = process.env.NAJIKI_API_URL;
    const applicationCode = process.env.NAJIKI_APPLICATION_CODE || 'sacco';
    // The caller's own key goes to NaJiki as well, so a retry of the same
    // logical send is recognised there as well as by the wallet debit.
    const najikiIdempotencyKey = idempotencyKey || resolvedIdempotencyKey;
    
    // One resolver for every NaJiki tenant lookup (lib/payments/tenant-code.ts).
    // This used to read public.tenants.code directly with a global env fallback,
    // which cannot express two SACCOs having two different tenants and silently
    // used the same wallet for both.
    let tenantCode: string | undefined;
    try {
      const resolution = await resolveNajikiTenantCode(supabaseAdmin, tenantId);
      if (resolution.ok && resolution.tenantCode) {
        tenantCode = resolution.tenantCode;
      } else {
        console.error('[SMS Service] Could not resolve a NaJiki tenant code:', resolution.error);
      }
    } catch (e) {
      console.error('[SMS Service] Failed to fetch tenant code:', e);
    }

    // WHICH credential sends this SMS. Option A: a SACCO may have its own NaJiki
    // key. Resolved here, before the wallet debit below, so a SACCO with an
    // unreadable own key is refused while the member still has their money.
    //
    // With no per-SACCO key configured this returns the shared NAJIKI_API_KEY —
    // unchanged behaviour.
    const credential = await resolveNajikiCredentialForOrganization(supabaseAdmin, tenantId);
    for (const warning of credential.warnings) console.warn(warning);
    const apiKey = credential.apiKey;

    // Nothing has been charged yet, so refusing here costs the member nothing.
    if (!najikiUrl || !apiKey || !tenantCode) {
        console.error('[SMS Service] Dispatch aborted before billing. NaJiki Gateway configuration missing.');
        return { success: false, error: 'SMS Gateway configuration missing' };
    }
    const najikiBase = normalizeNajikiBaseUrl(najikiUrl);

    // 3. Deduct balance from public.wallets. Reaching this point means the
    //    gateway configuration resolved, so the charge can be followed by a send.
    const { data: debitResult, error: debitErr } = await supabaseAdmin
      .rpc('debit_sms_wallet', {
          p_wallet_id: wallet.id,
          p_amount: totalCost,
          p_idempotency_key: resolvedIdempotencyKey,
          p_tenant_id: tenantId,
          p_description: `SMS dispatch for event ${eventType || 'BROADCAST'}`
      })
      .single();

    if (debitErr) {
      console.error('[SMS Service] Failed to debit wallet:', debitErr);
      return { success: false, error: 'Failed to deduct wallet balance' };
    }

    // 4. Wallet transaction ledger is handled above

    // 5. Logging to sms_messages is now handled by the NaJiki Gateway Aggregator

    const maskedPhone = `${cleanPhone.slice(0, 4)}***${cleanPhone.slice(-2)}`;
    console.log(`[SMS Service] Dispatching payload to NaJiki at ${najikiBase}/api/messaging/send for phone ${maskedPhone}`);

    try {
      const response = await fetch(`${najikiBase}/api/messaging/send`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
          // NaJiki deduplicates on this key (unique per application), so a retried dispatch
          // returns the original SMS instead of sending and charging it again.
          'Idempotency-Key': najikiIdempotencyKey,
        },
        body: JSON.stringify({
          applicationCode,
          tenantCode,
          firstName: templateData?.firstName || templateData?.first_name,
          lastName: templateData?.lastName || templateData?.last_name,
          to: cleanPhone,
          message: finalMessage,
          eventType,
          idempotencyKey: najikiIdempotencyKey,
          // No `from`: NaJiki sends with its own registered sender ID. Passing the application
          // code here made it the sender ID, which the mobile network rejects.
        }),
        signal: AbortSignal.timeout(10000)
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`HTTP_${response.status}: ${errorText}`);
      }
      console.log(`[SMS Service] Successfully dispatched to NaJiki for ${maskedPhone}`);

      // SMS WORKFLOW FIX (2026-10-13): record the successful send in the SACCO's SMS log,
      // not only the failures, so admins can see what members were sent.
      let providerId: string | null = null;
      let najikiSmsId: string | null = null;
      try {
        const body = await response.clone().json();
        // NaJiki's messaging response identifies the queued SMS as `smsId`.
        // Keep it on the dispatch row so the delivery webhook and support can
        // correlate the same provider message, rather than only the wallet
        // debit that this id is already linked to below.
        providerId =
          body?.messageId || body?.id || body?.data?.messageId ||
          body?.smsId || body?.data?.smsId || null;
        najikiSmsId = body?.smsId ? String(body.smsId) : body?.data?.smsId ? String(body.data.smsId) : null;
      } catch {
        providerId = null;
      }
      // Link NaJiki's smsId to this debit. If NaJiki later reports SMS_DELIVERY_UPDATE 'failed',
      // the webhook finds the debit by this marker and refunds it.
      if (najikiSmsId) {
        const { error: linkErr } = await supabaseAdmin
          .schema('public')
          .from('wallet_transactions')
          .update({ description: `najiki_sms:${najikiSmsId}` })
          .eq('reference', resolvedIdempotencyKey)
          .eq('direction', 'debit');
        if (linkErr) {
          console.error('[SMS Service] Could not link SMS to its debit; a failed delivery will need manual refund:', linkErr, { najikiSmsId });
        }
      }
      const { error: sentLogErr } = await supabaseAdmin
        .schema('kunity')
        .from('sms_dispatch_log')
        .insert({
          tenant_id: tenantId,
          application_id: applicationId,
          phone_number: cleanPhone,
          compiled_message: finalMessage,
          cost: totalCost,
          transaction_type: 'debit',
          status: 'queued',
          event_code: eventType || null,
          provider_message_id: providerId ? String(providerId) : `sent_${crypto.randomUUID()}`
        });
      if (sentLogErr) {
        console.warn(`[SMS Service] Queued-message log insert failed (message was dispatched): ${sentLogErr.message}`);
      }
    } catch (err: any) {
      console.error(`[SMS Service] NaJiki dispatch failed:`, err);
      
      const status = /^HTTP_(\d{3}):/.exec(String(err.message))?.[1];
      // Conflict can mean this key already identifies a different queued SMS;
      // 408 and 429 may follow an ambiguous prior attempt. Never refund these
      // without reconciling the provider record.
      const isClientError = !!status && /^4\d\d$/.test(status) && !['408', '409', '429'].includes(status);
      
      // 7. Refund the wallet ONLY if it's a known HTTP error (e.g. 400 Bad Request)
      // Do NOT refund on network timeouts or 5xx, as the message might still be processing.
      if (isClientError) {
        // FIN-06 FIX: the previous refund called `credit_sms_wallet` with a
        // `p_idempotency_key` parameter that function does not accept — the RPC
        // lookup always failed, so failed SMS were debited but NEVER refunded.
        // Use the dedicated idempotent refund RPC instead.
        // Tied to the debit key so each refund maps to exactly one charge.
        const refundReference = `refund_${resolvedIdempotencyKey}`;

        const { data: refundResult, error: refundErr } = await supabaseAdmin
          .rpc('refund_sms_wallet', {
            p_wallet_id: wallet.id,
            p_amount: totalCost,
            p_reference: refundReference,
            p_debit_reference: resolvedIdempotencyKey
          })
          .single();

        let refundBalance: number | undefined;
        if (refundErr) {
          console.error('[SMS Service] Failed to refund wallet after failed dispatch:', refundErr);
          return { success: false, error: 'SMS was rejected but the wallet refund failed; manual review is required.' };
        } else if (refundResult) {
          const b = parseFloat(String((refundResult as { balance?: number | string }).balance ?? ''));
          if (Number.isFinite(b)) refundBalance = b;
        }
        refundBalance = refundBalance !== undefined ? refundBalance : finalBalance + totalCost;

        // 8. Update the SMS log status to failed
        await supabaseAdmin
          .schema('kunity')
          .from('sms_dispatch_log')
          .insert({
            tenant_id: tenantId,
            application_id: applicationId,
            phone_number: cleanPhone,
            compiled_message: finalMessage,
            cost: totalCost,
            transaction_type: 'debit',
            status: 'failed_refunded',
            event_code: eventType,
            provider_message_id: `failed_${Date.now()}`
          });

        return { success: false, error: `NaJiki dispatch failed (client error) and refunded. Error: ${err.message}` };
      }

      // 8. For network timeouts or 5xx, mark as 'unknown' or 'failed' but DO NOT refund to prevent abuse.
      await supabaseAdmin
        .schema('kunity')
        .from('sms_dispatch_log')
        .insert({
          tenant_id: tenantId,
          application_id: applicationId,
          phone_number: cleanPhone,
          compiled_message: finalMessage,
          cost: totalCost,
          transaction_type: 'debit',
          status: 'failed_no_refund',
          event_code: eventType,
          provider_message_id: `failed_${Date.now()}`
        });

      return { success: false, error: `NaJiki dispatch failed (network/server error). NO refund issued. Error: ${err.message}` };
    }

    return {
      success: true,
      messageId: `sent_via_najiki_${Date.now()}`,
      costUGX: totalCost,
      newBalanceUGX: finalBalance
    };
  } catch (error: any) {
    console.error('[SMS Service] Unhandled error during SMS handling:', error);
    return { success: false, error: error?.message || 'Internal SMS service error' };
  }
}
