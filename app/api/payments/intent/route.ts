import { NextResponse } from 'next/server';
import { activationBlockReason } from '@/lib/activation-guard';
import crypto from 'crypto';
import { createServerClient } from '@supabase/ssr';
import { paymentIntentLimiter } from '@/lib/rate-limit';
import { raiseAlert } from '@/lib/ops-alerts';
import { najikiHostLabel, resolveNajikiBaseUrl, NajikiConfigError } from '@/lib/najiki-url';
import { resolveNajikiTenantCode } from '@/lib/payments/tenant-code';
import { resolveNajikiCredentialForOrganization } from '@/lib/payments/tenant-credentials';
import { checkNajikiAvailability, providerUnavailableMessage } from '@/lib/najiki-health';
import { internalApiError } from '@/lib/api-error';
import { classifyProviderRejection } from '@/lib/payments/provider-rejection';

// Once a provider request has been sent, a timeout or malformed response does
// not prove the collection failed. Never encourage an immediate second payment.
const UNCERTAIN_PAYMENT = 'We could not confirm whether your payment request started. Do not retry yet; check your mobile money and contact your SACCO for help.';

// SECURITY: CORS allowlist. Never reflect an arbitrary caller-supplied Origin —
// origin reflection lets any website execute authenticated cross-origin requests.
// Only origins explicitly configured for this deployment are allowed.
const getAllowedOrigins = (): string[] => {
  const origins: string[] = [];
  const candidates = [
    process.env.APP_URL,
    process.env.NEXT_PUBLIC_SITE_URL,
    process.env.NEXT_PUBLIC_APP_URL,
  ].filter(Boolean) as string[];
  for (const candidate of candidates) {
    try {
      origins.push(new URL(candidate).origin);
    } catch {
      // ignore malformed env values
    }
  }
  return origins;
};

const resolveCorsOrigin = (requestOrigin: string | null): string | null => {
  if (!requestOrigin) return null;
  return getAllowedOrigins().includes(requestOrigin) ? requestOrigin : null;
};

export async function OPTIONS(req: Request) {
  const allowedOrigin = resolveCorsOrigin(req.headers.get('origin'));
  return new NextResponse(null, {
    status: 204,
    headers: {
      ...(allowedOrigin ? { 'Access-Control-Allow-Origin': allowedOrigin } : {}),
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    },
  });
}

export async function POST(req: Request) {
  const allowedOrigin = resolveCorsOrigin(req.headers.get('origin'));
  const corsHeaders: Record<string, string> = {
    ...(allowedOrigin ? { 'Access-Control-Allow-Origin': allowedOrigin } : {}),
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };

  try {
    const body = await req.json();
    const { amount, currency, phoneNumber, paymentTypeCode, memberId, organizationId } = body;

    // Check Authorization
    const authHeader = req.headers.get('authorization');
    let token = null;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.split(' ')[1];
    }
    if (!token) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: corsHeaders });
    }

    const supabaseAdminLocal2 = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY || '',
      {
        cookies: {
          getAll() { return []; },
          setAll() {},
        },
      }
    );

    const { data: { user: authUser }, error: authError } = await supabaseAdminLocal2.auth.getUser(token);
    if (authError || !authUser) {
      return NextResponse.json({ error: 'Unauthorized: Invalid or expired session token' }, { status: 401, headers: corsHeaders });
    }

    if (memberId && memberId !== authUser.id) {
      return NextResponse.json({ error: 'Forbidden: Cannot create intent for another member' }, { status: 403, headers: corsHeaders });
    }
    const finalMemberId = authUser.id; // Force memberId to be the authenticated user


    // 1. Validate inputs
    // SECURITY: amount must be a strictly positive, finite number. A truthy
    // check alone would let negative amounts through (-5 is truthy in JS).
    const numericAmount = Number(amount);
    if (!amount || !phoneNumber || !memberId) {
      return NextResponse.json({ error: 'Missing required fields' }, { status: 400, headers: corsHeaders });
    }
    if (typeof amount !== 'number' || !Number.isFinite(numericAmount) || numericAmount <= 0) {
      return NextResponse.json({ error: 'Invalid amount: must be a positive number' }, { status: 400, headers: corsHeaders });
    }

    // This ledger and the SACCO products currently operate in UGX only. Never
    // let a caller choose a different denomination for an otherwise identical
    // numeric balance movement.
    const requestedCurrency = currency == null
      ? 'UGX'
      : (typeof currency === 'string' ? currency.trim().toUpperCase() : '');
    if (requestedCurrency !== 'UGX') {
      return NextResponse.json({ error: 'Unsupported currency. Payments must be in UGX.' }, { status: 400, headers: corsHeaders });
    }
    const finalCurrency = 'UGX';

    // Apply rate limiting per member or phone number
    try {
      await paymentIntentLimiter.check(15, `payment:${authUser.id}`);
    } catch {
      return NextResponse.json(
        { error: 'Too many payment requests. Please wait a minute before retrying.' },
        { status: 429, headers: corsHeaders }
      );
    }

    // 2. Generate a secure idempotency key
    // 16 random bytes (128 bits), not 4. The key is also sent to the provider,
    // so it must be unguessable as well as unique.
    const idempotencyKey = `najiki_${Date.now()}_${crypto.randomBytes(16).toString('hex')}`;

    // SECURITY: Resolve the caller's organization from SERVER-AUTHORITATIVE
    // records — never trust a client-supplied organizationId for gateway tenant
    // routing. A caller must only ever create payment intents tied to an
    // organization they actually belong to.
    let resolvedOrgId: string | null = null;

    const { data: callerMember } = await supabaseAdminLocal2
      .schema('kunity')
      .from('members')
      .select('id, organization_id, status')
      .eq('id', authUser.id)
      .maybeSingle();

    if (callerMember?.organization_id) {
      resolvedOrgId = callerMember.organization_id;
    } else {
      // No member record: only allow tenant-scoped admin operations (e.g. BUY_SMS
      // topups), resolved from the authoritative admin_profiles.tenant_id.
      const isBuySms = (paymentTypeCode || '').toUpperCase() === 'BUY_SMS';
      if (isBuySms) {
        const { data: adminProfile } = await supabaseAdminLocal2
          .from('admin_profiles')
          .select('tenant_id, role')
          .eq('id', authUser.id)
          .maybeSingle();
        const isAdmin = adminProfile && ['sacco_admin', 'system_admin', 'super_admin'].includes(adminProfile.role);
        if (isAdmin && adminProfile.tenant_id) {
          resolvedOrgId = adminProfile.tenant_id;
        }
      }
    }

    if (!resolvedOrgId) {
      return NextResponse.json(
        { error: 'Forbidden: Caller is not a member of any organization' },
        { status: 403, headers: corsHeaders }
      );
    }

    // If the client supplied an organizationId, it must match the
    // server-resolved organization. Mismatch = cross-tenant probing → reject.
    if (organizationId && organizationId !== resolvedOrgId) {
      return NextResponse.json(
        { error: 'Forbidden: organizationId does not match your organization membership' },
        { status: 403, headers: corsHeaders }
      );
    }
    const finalOrganizationId = resolvedOrgId;

    // FIN-23 (source): the stored payment type is later trusted by the webhook
    // RPC's whitelist. Only the types the member app actually uses are allowed
    // for member callers; unknown types would be held for review at webhook
    // time anyway — reject them here with a clear error.
    // A member calling without a type is making a savings deposit. Defaulting
    // this to account_activation posted every plain deposit to ACTIVATION FEE
    // INCOME instead of the member's savings account.
    const requestedType = (paymentTypeCode || 'deposit').trim();
    const isMemberCaller = !!callerMember?.organization_id;
    // loan_repayment is a collection NaJiki supports and Kunity now posts
    // (see process_najiki_webhook): the member pays their instalment by mobile
    // money instead of from a savings balance.
    const memberAllowedTypes = ['deposit', 'account_activation', 'loan_repayment'];
    if (isMemberCaller && !memberAllowedTypes.includes(requestedType)) {
      return NextResponse.json(
        { error: `Invalid paymentTypeCode. Allowed: ${memberAllowedTypes.join(', ')}` },
        { status: 400, headers: corsHeaders }
      );
    }
    // A loan repayment must name the loan. Falling back to "the member's only
    // repayable loan" is done in the webhook, but when the member HAS a loan id
    // it must not be dropped: a repayment allocated to the wrong loan corrupts
    // both schedules. An unknown or foreign loan id is rejected here.
    let loanId: string | null = null;
    if (requestedType === 'loan_repayment') {
      const requestedLoanId = typeof body.loanId === 'string' ? body.loanId.trim() : '';
      if (requestedLoanId) {
        const { data: loanCheck, error: loanErr } = await supabaseAdminLocal2
          .schema('kunity')
          .from('loans')
          .select('id, status, member_id')
          .eq('id', requestedLoanId)
          .maybeSingle();

        if (loanErr) {
          console.error('[payments/intent] loan lookup failed:', loanErr);
          return NextResponse.json({ error: 'Could not verify the loan. No payment was requested.' }, { status: 503, headers: corsHeaders });
        }
        if (!loanCheck || loanCheck.member_id !== authUser.id) {
          return NextResponse.json({ error: 'Loan not found for this member' }, { status: 404, headers: corsHeaders });
        }
        if (!['disbursed', 'active'].includes(String(loanCheck.status))) {
          return NextResponse.json(
            { error: `This loan cannot be repaid (status: ${loanCheck.status})` },
            { status: 409, headers: corsHeaders }
          );
        }
        loanId = requestedLoanId;
      }
    }

    // Resolve the destination before contacting the payment provider. Never
    // accept a member-supplied account without verifying membership, tenant,
    // account ownership and active status on the server.
    let savingsMembershipId: string | null = null;
    if (isMemberCaller && requestedType === 'deposit') {
      const selected = body.savingsMembershipId;
      if (typeof selected !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(selected)) {
        // Do NOT tell the member to "choose a savings plan" here. They almost
        // certainly did choose one: the member app's own guard refuses an empty
        // selection (with different wording) before it ever calls this route, so
        // a missing id means the request reached us without the field. Blaming
        // the selection sent us hunting a data problem that did not exist.
        //
        // A stale client bundle is the realistic cause: it posts this route
        // without savingsMembershipId. Report it as such, and log enough to
        // tell a stale client from a genuine data problem.
        console.warn(
          '[payments/intent] deposit intent arrived without a usable savingsMembershipId',
          {
            memberId: finalMemberId,
            organizationId: finalOrganizationId,
            receivedType: typeof selected,
            receivedValue: typeof selected === 'string' ? selected.slice(0, 64) : null,
            userAgent: req.headers.get('user-agent')?.slice(0, 160) ?? null,
          }
        );
        return NextResponse.json(
          {
            error:
              'Your app is out of date — it did not send the savings plan with this deposit. ' +
              'Please close the app completely and open it again, then retry. No money was taken.',
            code: 'DEPOSIT_PLAN_NOT_SENT',
          },
          { status: 400, headers: corsHeaders }
        );
      }
      const { data: membership, error: membershipError } = await supabaseAdminLocal2
        .schema('kunity').from('member_savings')
        .select('id, account_id, status, accounts!inner(id, organization_id, member_id, is_active, deleted_at)')
        .eq('id', selected).eq('organization_id', finalOrganizationId).eq('member_id', finalMemberId)
        .eq('status', 'active').is('deleted_at', null).maybeSingle();
      if (membershipError) {
        console.error('[payments/intent] savings membership lookup failed:', membershipError);
        return NextResponse.json({ error: 'Could not verify the savings plan. No payment was requested.' }, { status: 503, headers: corsHeaders });
      }
      const account = membership?.accounts as unknown as { id: string; organization_id: string; member_id: string; is_active: boolean; deleted_at: string | null } | null;
      if (!membership || !account || account.id !== membership.account_id || account.organization_id !== finalOrganizationId || account.member_id !== finalMemberId || !account.is_active || account.deleted_at) {
        return NextResponse.json({ error: 'This savings plan is not available for deposits.' }, { status: 404, headers: corsHeaders });
      }
      savingsMembershipId = membership.id;
    }

    // FIN-36: an activation payment needs a savings account to post into. If
    // the member has none, the payment webhook cannot record the money and
    // rolls back, so the member would be charged and never activated. Refuse
    // up front and tell the member to open a plan first.
    if (isMemberCaller && requestedType === 'account_activation') {
      // FIN-40: declined/suspended members and members with an activation
      // payment already in progress may not start another one.
      const { data: pendingActivation } = await supabaseAdminLocal2
        .schema('kunity')
        .from('payment_requests')
        .select('created_at')
        .eq('member_id', authUser.id)
        .eq('organization_id', resolvedOrgId)
        .eq('payment_type', 'account_activation')
        .in('status', ['pending', 'processing'])
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      const blockReason = activationBlockReason({
        memberStatus: callerMember?.status,
        pendingActivationCreatedAt: pendingActivation?.created_at ?? null,
        now: Date.now(),
      });
      if (blockReason) {
        return NextResponse.json({ error: blockReason }, { status: 409, headers: corsHeaders });
      }

      const { data: memberAccounts } = await supabaseAdminLocal2
        .schema('kunity')
        .from('accounts')
        .select('id, is_active')
        .eq('member_id', authUser.id)
        .eq('organization_id', resolvedOrgId);
      if (!memberAccounts || memberAccounts.length === 0) {
        return NextResponse.json(
          { error: 'Open a savings plan first, then purchase the activation card.' },
          { status: 400, headers: corsHeaders }
        );
      }
      // FIN-39: an already-activated member must not pay the activation fee
      // again (it would be credited to their balance a second time).
      if (memberAccounts.some((a: any) => a.is_active === true)) {
        return NextResponse.json(
          { error: 'Your account is already activated.' },
          { status: 400, headers: corsHeaders }
        );
      }
    }

    // Admin BUY_SMS topups keep their own type (credited via wallet_transactions).

    // FIN-31b: enforce the member minimums SERVER-SIDE. The member app only
    // enforces them in the browser, so a direct API call could activate an
    // account (or make a deposit) for any amount, e.g. UGX 1.
    const MEMBER_MIN_AMOUNTS: Record<string, number> = {
      account_activation: 5000,
      // A flat 1,000 for every member money-in path. This was 2,000, which
      // silently refused a genuine small deposit while the UI offered the
      // member nothing to explain it.
      deposit: 1000,
      loan_repayment: 1000,
    };
    if (isMemberCaller && numericAmount < (MEMBER_MIN_AMOUNTS[requestedType] ?? 0)) {
      return NextResponse.json(
        { error: `Minimum ${requestedType === 'account_activation' ? 'activation fee' : 'deposit'} is UGX ${MEMBER_MIN_AMOUNTS[requestedType].toLocaleString()}` },
        { status: 400, headers: corsHeaders }
      );
    }

    // Resolve the NaJiki tenant CODE for this SACCO from public.tenants.code.
    //
    // NaJiki's `sacco` application requires this on every deposit, and it
    // decides whose wallet is credited — so an unresolved tenant is a REFUSAL,
    // never a guess. The organization code is NOT the tenant code: verified
    // live, organization k-unity-sac (486ef96a-…) is tenant kun-sac.
    const tenantResolution = await resolveNajikiTenantCode(supabaseAdminLocal2, finalOrganizationId);
    if (!tenantResolution.ok) {
      console.error('[payments/intent] tenant resolution failed:', tenantResolution.error);
      return NextResponse.json(
        {
          error:
            'This SACCO has no NaJiki tenant configured, so a payment cannot be collected. No money was taken.',
        },
        { status: 503, headers: corsHeaders }
      );
    }
    const tenantCode: string = String(tenantResolution.tenantCode);

    // Resolve WHICH credential authenticates this deposit. Option A: a SACCO may
    // have its own NaJiki key, so a key leaked from one SACCO cannot act on
    // another's wallet. With no per-SACCO key configured this returns the shared
    // NAJIKI_API_KEY, which is exactly the previous behaviour.
    //
    // A SACCO that HAS a key we cannot decrypt resolves to null and is REFUSED
    // here rather than silently transacting as the shared key — the same rule
    // NaJiki applies to its own tenant signing secrets (outbound-signing.ts).
    const credential = await resolveNajikiCredentialForOrganization(supabaseAdminLocal2, finalOrganizationId);
    for (const warning of credential.warnings) console.warn(warning);
    if (!credential.apiKey) {
      console.error(
        `[payments/intent] No usable NaJiki credential for org=${finalOrganizationId} ` +
          `(source=${credential.source}, refused=${credential.refused === true}). Refusing before any money moves.`
      );
      return NextResponse.json(
        { error: 'This SACCO cannot collect payments right now. No money was taken.' },
        { status: 503, headers: corsHeaders }
      );
    }
    console.log(
      `[payments/intent] NaJiki credential source=${credential.source} hint=...${credential.hint ?? '?'} ` +
        `tenant=${tenantCode}`
    );

    // No default origin. A missing/malformed NAJIKI_API_URL must fail here, before
    // any payment request is made, rather than silently reaching a stale host.
    const baseUrl = resolveNajikiBaseUrl();
    const najikiHost = najikiHostLabel(baseUrl);

    // Preflight: one cheap probe (cached for 30s) so a provider that is down or
    // serving HTML fails in about a second with a real message, instead of after
    // the member has been asked to approve a PIN prompt that can never arrive.
    const availability = await checkNajikiAvailability();
    if (!availability.ok) {
      console.error(
        `[payments/intent] Refusing to create an intent: NaJiki at ${najikiHost} ${availability.reason}.`
      );
      return NextResponse.json(
        { error: providerUnavailableMessage(availability) },
        { status: 503, headers: corsHeaders }
      );
    }

    // 3. Map Kunity's context to NaJiki's expected payload structure
    const najikiPayload = {
      applicationCode: process.env.NAJIKI_APPLICATION_CODE || 'sacco',
      tenantCode: tenantCode,
      paymentTypeCode: requestedType,
      externalEntityId: finalMemberId,
      amount: numericAmount,     // Ensure strict number type
      currency: finalCurrency,
      phoneNumber: phoneNumber,
      idempotencyKey: idempotencyKey,
      metadata: {
        memberId: finalMemberId,
        organizationId: finalOrganizationId,
        paymentTypeCode
      }
    };

    // 4. Send the request to NaJiki using the secure API key
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/api/payments`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // Per-SACCO when configured, otherwise the shared application key.
          'Authorization': `Bearer ${credential.apiKey}`
        },
        body: JSON.stringify(najikiPayload),
        signal: AbortSignal.timeout(20000),
      });
    } catch (networkError: any) {
      const reason = networkError?.name === 'TimeoutError' ? 'timed out after 20s' : (networkError?.message || 'network error');
      console.error(`[payments/intent] NaJiki unreachable at ${najikiHost}: ${reason}`);
      return NextResponse.json(
        { error: UNCERTAIN_PAYMENT },
        { status: 502, headers: corsHeaders }
      );
    }

    const responseText = await response.text();
    const contentType = response.headers.get('content-type') || '';
    const looksLikeHtml = /^\s*<!doctype html/i.test(responseText) || /^\s*<html/i.test(responseText);
    let data;

    // A payment API answers JSON. Anything else (an HTML error page, a login
    // redirect) means the configured origin is broken or stale — never leak that
    // page to the member, and never pretend it is a payment result.
    if (!contentType.includes('application/json') || looksLikeHtml) {
      console.error(
        `[payments/intent] NaJiki at ${najikiHost} returned ${looksLikeHtml ? 'HTML' : 'non-JSON'} ` +
        `(HTTP ${response.status}) instead of JSON: ${responseText.substring(0, 200)}`
      );
      return NextResponse.json(
        {
          error: UNCERTAIN_PAYMENT,
        },
        { status: 502, headers: corsHeaders }
      );
    }

    try {
      data = responseText ? JSON.parse(responseText) : {};
    } catch (e) {
      console.error(`[payments/intent] Unparseable JSON from ${najikiHost}: ${responseText.substring(0, 200)}`);
      return NextResponse.json(
        { error: UNCERTAIN_PAYMENT },
        { status: 502, headers: corsHeaders }
      );
    }

    if (!response.ok) {
      // Log the provider's own words for operators; never hand them to a member.
      // "NaJiki Error (503): Service temporarily unavailable" told the payer
      // nothing they could act on and read like the app itself had failed.
      //
      // NaJiki already classifies its own failures (src/lib/payment-errors.ts):
      // a 422 means LivePay refused the collection, a 502 with
      // PAYMENT_STATIC_PROXY_UNAVAILABLE means the egress proxy refused the
      // tunnel and LivePay was NEVER contacted. Those two need opposite words —
      // one is "your SACCO must fix its setup", the other is "nothing happened,
      // try again shortly". Collapsing them was the bug: every 5xx became
      // "we could not confirm… do not retry", which is a false double-charge
      // warning for a payment that provably never left.
      const rejection = classifyProviderRejection({ httpStatus: response.status, body: data });

      // The operator-facing detail stays in the logs. `code` and `hint` are the
      // actionable parts and used to be dropped entirely.
      console.error(
        `[payments/intent] NaJiki rejected the request at ${najikiHost} ` +
          `(HTTP ${response.status}, class=${rejection.class}, code=${rejection.code ?? 'none'}): ` +
          `${String(rejection.providerReason ?? JSON.stringify(data) ?? '').slice(0, 300)}` +
          (rejection.operatorHint ? ` | FIX: ${rejection.operatorHint}` : '')
      );

      const transient = response.status >= 500 || [408, 409, 429].includes(response.status);

      // Still-uncertain is still uncertain: if we cannot prove the provider was
      // never contacted, keep the cautious wording and the 502 the client
      // already understands for "outcome unknown".
      if (transient && !rejection.definiteNonCharge) {
        return NextResponse.json(
          { error: UNCERTAIN_PAYMENT, code: rejection.code },
          { status: 502, headers: corsHeaders }
        );
      }

      // Proven not charged. Tell the member the truth, and pass the machine code
      // through so support can act without reading our logs.
      return NextResponse.json(
        {
          error: rejection.memberMessage,
          code: rejection.code,
          retryable: rejection.retryable,
        },
        { status: transient ? 502 : response.status, headers: corsHeaders }
      );
    }

    // Get the actual reference generated by NaJiki (or fallback to idempotencyKey)
    const najikiReference = data.reference || data.id || idempotencyKey;

    const intent = {
      id: najikiReference, // Use NaJiki reference as the ID so frontend can poll the correct endpoint
      amount: numericAmount,
      currency: finalCurrency,
      status: 'pending',
      providerInfo: data
    };

    // Generate a valid UUID for the payment_requests primary key id
    const dbId = crypto.randomUUID();
    const finalPaymentTypeCode = requestedType;

    // Fallback to service role admin client bypass if available
    const supabaseAdminLocal3 = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY || '',
      { cookies: { getAll() { return []; }, setAll() {} } }
    );

    // Named so the recovery path below can retry the SAME row without the plan
    // link if the first attempt fails.
    const insertRow: Record<string, unknown> = {
      id: dbId,
      organization_id: finalOrganizationId,
      member_id: finalMemberId,
      amount: numericAmount,
      currency: finalCurrency,
      phone_number: phoneNumber,
      status: 'pending',
      direction: 'inbound',
      idempotency_key: idempotencyKey,
      internal_reference: najikiReference, // Store the NaJiki reference as the internal reference so webhook / status matches
      payment_type: finalPaymentTypeCode,
      ...(loanId ? { loan_id: loanId } : {}),
      ...(savingsMembershipId ? { savings_membership_id: savingsMembershipId } : {}),
      payload: intent,
      provider: 'najiki'
    };

    const { error: adminInsertError } = await supabaseAdminLocal3
      .schema('kunity').from('payment_requests').insert(insertRow);

    if (adminInsertError) {
      // The provider call above ALREADY SUCCEEDED. Refusing with a generic
      // "unavailable" leaves the member charged with no record anywhere in
      // kunity, and invites them to retry into a second charge.
      //
      // This is not hypothetical: production was missing the
      // payment_requests.savings_membership_id column that this INSERT writes,
      // so every deposit carrying a savings plan failed here with
      // `column ... does not exist` — after NaJiki had sent the PIN prompt.
      // The row never landed, so nothing could be reconciled.
      //
      // (1) Try again without the plan link. That column is only an EVP
      //     preference for which savings account should receive the money;
      //     without it the webhook falls back to the member's default account,
      //     which is the pre-existing behaviour for every legacy request. A
      //     payment that reaches the ledger, possibly into the wrong plan, is
      //     recoverable by a transfer. A payment with no row at all is not.
      const bare: Record<string, unknown> = { ...insertRow };
      delete bare.savings_membership_id;

      const { error: retryError } = await supabaseAdminLocal3
        .schema('kunity').from('payment_requests').insert(bare);

      if (!retryError) {
        console.error(
          `[payments/intent] RECOVERED A LOST PAYMENT: the insert failed with "${adminInsertError.message}" ` +
          `but succeeded without savings_membership_id. Reference ${najikiReference}, amount ` +
          `${numericAmount} ${finalCurrency}, member ${finalMemberId}. The money may land in the ` +
          `member's default savings account instead of the selected plan — reconcile the plan.`
        );
        await raiseAlert({
          severity: 'critical',
          code: 'payment_insert_recovered_without_plan',
          message:
            'A deposit reached the provider but the payment row could only be written without its ' +
            'savings plan. The member was charged and the money is recorded, but it may settle into ' +
            'the default savings account rather than the one selected.',
          details: {
            reference: najikiReference,
            amount: numericAmount,
            currency: finalCurrency,
            member_id: finalMemberId,
            organization_id: finalOrganizationId,
            savings_membership_id: savingsMembershipId,
            first_error: adminInsertError.message,
          },
        });
        return NextResponse.json({ success: true, intent: intent }, { headers: corsHeaders });
      }

      // Both attempts failed. Never say "unavailable" here: money may already
      // have been requested from the member. Say what is true, hand back the
      // provider reference so support can reconcile it manually, and make the
      // failure loud enough to find in the logs.
      console.error(
        '[payments/intent] PAYMENT LOST FROM THE LEDGER — the provider accepted the request but no ' +
        `payment_requests row could be written. reference=${najikiReference} ` +
        `provider_id=${data?.providerPaymentId ?? data?.id ?? 'unknown'} amount=${numericAmount} ` +
        `${finalCurrency} member=${finalMemberId} org=${finalOrganizationId} ` +
        `first_error="${adminInsertError.message}" retry_error="${retryError.message}"`
      );
      await raiseAlert({
        severity: 'critical',
        code: 'payment_accepted_but_not_recorded',
        message:
          'A payment was accepted by the provider but could not be recorded in the ledger. The member ' +
          'may be charged with no record. Reconcile by the provider reference immediately.',
        details: {
          reference: najikiReference,
          provider_payment_id: data?.providerPaymentId ?? data?.id ?? null,
          amount: numericAmount,
          currency: finalCurrency,
          member_id: finalMemberId,
          organization_id: finalOrganizationId,
          first_error: adminInsertError.message,
          retry_error: retryError.message,
        },
      });

      return NextResponse.json(
        {
          error:
            'Your payment request reached your mobile money provider but we could not confirm it on ' +
            'our side. Do NOT retry — you may be charged twice. Contact your SACCO and quote this ' +
            `reference: ${najikiReference}`,
          code: 'PAYMENT_ACCEPTED_NOT_RECORDED',
          reference: najikiReference,
        },
        { status: 503, headers: corsHeaders }
      );
    }

    // 5. Return the payment status back to Kunity's frontend
    return NextResponse.json({ success: true, intent: intent }, { headers: corsHeaders });

  } catch (error: any) {
    console.error('Kunity Backend Error:', error);
    if (error instanceof NajikiConfigError) {
      // Deployment misconfiguration, not a caller error: say so once, in the
      // logs, and give the member something true and non-technical.
      return NextResponse.json(
        { error: 'Payments are not configured correctly on the server. Please contact your SACCO.' },
        { status: 503, headers: corsHeaders }
      );
    }
    return internalApiError('payments/intent', error, corsHeaders);
  }
}
