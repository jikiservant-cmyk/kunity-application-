import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { memberActionLimiter } from '@/lib/rate-limit';
import { memberMoneyResult, memberMoneyError } from '@/lib/member-money-response';
import { isLocalUgandanMsisdn } from '@/lib/validators';
import { errorMessage } from '@/lib/errors';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Round 10. Member money movements: withdraw, apply for a loan, repay a loan.
 *
 * WHAT CHANGED FROM THE PREVIOUS VERSION, AND WHY
 *
 *  1. Idempotency. Every call to an RPC now carries an idempotency key. The key
 *     is the client's `Idempotency-Key` header when it sends one (the correct
 *     way to retry safely), and otherwise a deterministic key derived from
 *     (member, action, account, amount, and a minute-granularity bucket) so a
 *     double-click or a transport retry inside the same minute cannot move
 *     money twice. Before this, both requests went through.
 *
 *     Why a time bucket rather than a plain hash of the body: a member who
 *     genuinely withdraws 50,000 twice in a day must be able to do so. A
 *     body-only hash would silently swallow the second, legitimate withdrawal.
 *     A one-minute bucket accepts it a minute later. The trade-off is stated
 *     in the readiness report rather than hidden.
 *
 *  2. Every RPC result is checked for the replay flag and reported honestly, so
 *     the client can say "already processed" instead of showing a second
 *     success.
 *
 *  3. Error mapping now distinguishes: 409 for a concurrent request with the
 *     same key, 400 for a business-rule rejection, 429 for the limiter, 500 for
 *     a genuine server fault. The old code returned 400 for "Insufficient
 *     funds" and 500 for everything else including a duplicate request.
 *
 *  4. The amount is validated with the same rules the database enforces
 *     (finite, positive, at most 2 decimal places, within a sane magnitude) so
 *     an obviously bad request is rejected before it reaches a lock.
 *
 *  5. Audit actor / IP / user agent are passed to the RPC, which writes them
 *     into kunity.audit_events inside the money transaction.
 *
 * WHAT DID NOT CHANGE (deliberately)
 *
 *  * The service-role client still performs the RPCs. The RPCs themselves
 *    REVOKE from anon/authenticated and are only executable by service_role,
 *    so a member cannot call them directly. Member identity is resolved from
 *    the session (`auth.getUser()`), never from the request body — that is what
 *    prevents IDOR on the nominal owner. The account/loan ids in the body are
 *    re-scoped by member and organization inside SQL under FOR UPDATE.
 *  * Business rules live in SQL, not here. This route never decides whether a
 *    balance is sufficient; it only refuses malformed input early.
 */
export async function POST(req: NextRequest) {
  try {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

    if (!supabaseUrl || !supabaseServiceKey) {
      return NextResponse.json({ error: 'Server configuration missing' }, { status: 500 });
    }

    const cookieStore = await cookies();
    const supabaseClient = createServerClient(supabaseUrl, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
      cookies: {
        get(name: string) { return cookieStore.get(name)?.value; }
      }
    });

    const { data: { user }, error: authError } = await supabaseClient.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Service-role client. Used only to run RPCs that are themselves
    // service_role-only and that re-derive authorization from the ids passed in.
    const supabaseAdminLocal = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const { action, amount, accountId, loanId, payoutPhone } = body;

    if (typeof action !== 'string' || !['withdraw', 'loan', 'repay'].includes(action)) {
      return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
    }

    // Amount validation, mirroring the database rules exactly. TypeScript
    // numbers cannot be NaN-checked in SQL, so it is done here; the SQL repeats
    // every rule that matters for money.
    if (typeof amount !== 'number' || !Number.isFinite(amount)) {
      return NextResponse.json({ error: 'Amount must be a finite number' }, { status: 400 });
    }
    if (amount <= 0) {
      return NextResponse.json({ error: 'Amount must be greater than zero' }, { status: 400 });
    }
    if (Math.abs(amount) >= 1e15) {
      return NextResponse.json({ error: 'Amount is out of range' }, { status: 400 });
    }
    if (Math.round(amount * 100) / 100 !== amount) {
      return NextResponse.json({ error: 'Amount may have at most 2 decimal places' }, { status: 400 });
    }

    // FIN-10: rate limit member money-movement operations.
    try {
      await memberActionLimiter.check(30, `member:tx:${user.id}`);
    } catch {
      return NextResponse.json(
        { error: 'Too many transaction requests. Please wait a moment before trying again.' },
        { status: 429 }
      );
    }

    // Validate identifiers before hitting the database.
    if ((action === 'withdraw' || action === 'repay') && (!accountId || !UUID_RE.test(String(accountId)))) {
      return NextResponse.json({ error: 'Invalid accountId' }, { status: 400 });
    }
    if (action === 'repay' && (!loanId || !UUID_RE.test(String(loanId)))) {
      return NextResponse.json({ error: 'Invalid loanId' }, { status: 400 });
    }

    // ---- withdrawal destination ------------------------------------------
    //
    // The payout defaults to the phone the SACCO already has on the member's
    // record. A member may CHOOSE to send it somewhere else, which is why this
    // is optional rather than required: an empty value means "use my
    // registered number", and the SQL falls back to it.
    //
    // Validated here the same way the member app validates it, because a
    // malformed number would otherwise be accepted by the withdrawal and only
    // fail later in the payout dispatcher — after the member's balance had
    // already been debited.
    let withdrawalPhone: string | null = null;
    if (action === 'withdraw' && payoutPhone != null && String(payoutPhone).trim() !== '') {
      const candidate = String(payoutPhone).trim();
      if (!isLocalUgandanMsisdn(candidate)) {
        return NextResponse.json(
          { error: 'The payout number must be 10 digits starting with 0, e.g. 0772123456.' },
          { status: 400 }
        );
      }
      withdrawalPhone = candidate;
    }
    if (action === 'loan') {
      const productId = body.productId;
      if (typeof productId !== 'string' || !UUID_RE.test(productId)) {
        return NextResponse.json({ error: 'Choose a loan product to apply.' }, { status: 400 });
      }
    }

    // Member record, keyed by the authenticated user id. This is the ONLY
    // source of member/organization identity; nothing in the body can override it.
    const { data: member, error: memberErr } = await supabaseAdminLocal
      .schema('kunity')
      .from('members')
      .select('id, organization_id')
      .eq('id', user.id)
      .maybeSingle();

    if (memberErr || !member) {
      return NextResponse.json({ error: 'Member profile not found' }, { status: 403 });
    }

    // ------------------------------------------------------------ idempotency --
    const { resolveIdempotencyKey } = await import('@/lib/idempotency');
    const idem = resolveIdempotencyKey(req.headers.get('Idempotency-Key'), {
      memberId: member.id,
      action,
      amount,
      accountId: accountId ?? null,
      loanId: loanId ?? null,
      productId: action === 'loan' ? body.productId : null,
    });

    if (!idem.ok) {
      return NextResponse.json({ error: idem.error }, { status: 400 });
    }

    // Request provenance for the audit row. `x-forwarded-for` is a list.
    const ipAddress = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || null;
    const userAgent = req.headers.get('user-agent') || null;

    let result: unknown;

    if (action === 'withdraw') {
      const { data, error } = await supabaseAdminLocal.schema('kunity').rpc('member_withdraw_atomic', {
        p_member_id: member.id,
        p_organization_id: member.organization_id,
        p_account_id: accountId,
        p_amount: amount,
        p_idempotency_key: idem.key,
        p_actor_id: null,          // SQL defaults the actor to the member's own profile
        p_ip_address: ipAddress,
        p_user_agent: userAgent,
        // NULL means "pay the number registered with the SACCO". The SQL
        // deliberately ignores NULL and falls back to member.phone, so an
        // older client that does not send this keeps working unchanged.
        p_destination_phone: withdrawalPhone,
      });
      if (error) return memberMoneyError(error);
      result = data;

      // -------------------------------------------------------- dispatch ----
      // The RPC debited the member and queued a kunity.withdrawal_payouts row
      // in 'pending' — atomically, so the ledger and the queue cannot disagree.
      // Something must then drain that queue, or the member is debited and never
      // paid.
      //
      // Until now the ONLY drainer was /api/cron/payouts (and /api/cron/tick).
      // Nothing was scheduled against either on this deployment, so a live
      // withdrawal sat in 'pending' with attempts = 0 forever. That is exactly
      // what a member reports as "wallet deducted but money never arrived".
      //
      // So the request that creates the payout now also drains it. This does not
      // replace the scheduler — it makes the common case independent of one,
      // and it is safe either way:
      //   • the claim is a conditional UPDATE (pending -> sending) that also
      //     matches the attempts count, so a cron running at the same moment
      //     cannot double-send;
      //   • the send uses an idempotency key derived from the payout id, so a
      //     retry by either path is deduplicated by NaJiki;
      //   • a failure here must never fail the withdrawal: the money has already
      //     moved and the queue row is visible. It is caught and reported.
      //
      // Targeted at THIS payout (max = 1, explicit id) so the member waits only
      // for their own send, and so one stuck row at the head of the queue cannot
      // starve later withdrawals.
      try {
        const { dispatchPendingPayouts, reconcileUnconfirmedPayouts } = await import(
          '@/lib/payments/payout-dispatcher'
        );
        const payoutId = (result as any)?.payout_id ? String((result as any).payout_id) : undefined;

        // Preflight. A payout left 'sending' by an interrupted request cannot be
        // claimed again (that is what prevents a double payment). Targeted claims
        // filter on this id AND status = 'pending', so such a row simply will not
        // match — no special handling needed, and no risk of it starving later
        // withdrawals.
        //
        // This read only avoids a pointless dispatcher round-trip when something
        // else (a scheduler, or a retry of the same request) already settled it
        // between the RPC committing and this line.
        let alreadySettled = false;
        if (payoutId) {
          const { data: own } = await supabaseAdminLocal
            .schema('kunity')
            .from('withdrawal_payouts')
            .select('id, status')
            .eq('id', payoutId)
            .maybeSingle();

          if ((own as any)?.status && (own as any).status !== 'pending') {
            console.info(
              `[member/transactions] payout ${payoutId} is already '${(own as any).status}'; not sending again`
            );
            alreadySettled = true;
          }
        }

        const outcomes = alreadySettled
          ? []
          : await dispatchPendingPayouts(
              { db: supabaseAdminLocal },
              member.organization_id,
              1,
              payoutId
            );

        const mine = outcomes.find((o: any) => o.payoutId === (result as any)?.payout_id);
        if (mine) {
          console.info(`[member/transactions] payout ${mine.payoutId} -> ${mine.outcome}`);

          // An ambiguous send parks in 'sending' and only reconciliation can
          // resolve it. With no scheduler running it would sit there forever, so
          // this request nudges reconciliation — but only for its own ambiguous
          // payout, and only one row. It will normally report "too recent to
          // poll" (the row is seconds old), which is the correct answer; the
          // value is that each later withdrawal drains an older stuck row.
          // A scheduler remains the proper fix.
          if (mine.outcome === 'retry') {
            try {
              await reconcileUnconfirmedPayouts(
                { db: supabaseAdminLocal },
                member.organization_id,
                1
              );
            } catch (reconcileErr) {
              console.warn(
                '[member/transactions] inline payout reconciliation failed:',
                errorMessage(reconcileErr, '')
              );
            }
          }

          // Reflect what actually happened, not what the RPC predicted. The RPC
          // commits before any send, so it can only ever say 'pending'.
          //   sent    -> 'sent'      the provider accepted it
          //   failed  -> 'failed'    the debit was reversed
          //   retry   -> 'sending'   ambiguous; reconciliation resolves it
          const observed =
            mine.outcome === 'sent'
              ? 'sent'
              : mine.outcome === 'failed'
                ? 'failed'
                : 'sending';
          result = { ...(result as any), payout_status: observed, reversed: mine.reversed };
        }
      } catch (dispatchErr) {
        // The withdrawal is committed; the row stays 'pending' for the scheduler
        // and for reconciliation. Never surface this as a failed withdrawal.
        console.error(
          '[member/transactions] inline payout dispatch failed (payout left pending):',
          errorMessage(dispatchErr, '')
        );
      }

    } else if (action === 'loan') {
      const { data, error } = await supabaseAdminLocal.schema('kunity').rpc('member_apply_loan_for_product', {
        p_member_id: member.id,
        p_organization_id: member.organization_id,
        p_product_id: body.productId,
        p_amount: amount,
        p_idempotency_key: idem.key,
      });
      if (error) return memberMoneyError(error);
      result = data;

    } else {
      const { data, error } = await supabaseAdminLocal.schema('kunity').rpc('member_repay_loan_atomic', {
        p_member_id: member.id,
        p_organization_id: member.organization_id,
        p_account_id: accountId,
        p_loan_id: loanId,
        p_amount: amount,
        p_idempotency_key: idem.key,
        p_actor_id: null,
        p_ip_address: ipAddress,
        p_user_agent: userAgent,
      });
      if (error) return memberMoneyError(error);
      result = data;
    }

    // ------------------------------------------------------------------- SMS --
    // Task 2 of this round: confirm the movement to the member, and never let a
    // messaging failure affect the response. `notifyMoneyMovement` swallows all
    // its own errors and is deliberately NOT awaited in a way that can throw.
    try {
      const { notifyMoneyMovement } = await import('@/lib/money-notifications');
      await notifyMoneyMovement({
        action: action as 'withdraw' | 'loan' | 'repay',
        organizationId: member.organization_id,
        memberId: member.id,
        result,
        source: 'member-transactions',
      });
    } catch (smsErr) {
      console.warn('[member/transactions] notification dispatch failed (money already committed):', smsErr);
    }

    return memberMoneyResult(result);
  } catch (err: unknown) {
    console.error(`Error in /api/member/transactions:`, errorMessage(err, ''));
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
