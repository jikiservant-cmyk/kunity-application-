import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { memberActionLimiter } from '@/lib/rate-limit';
import { memberMoneyResult, memberMoneyError } from '@/lib/member-money-response';
import { isLocalUgandanMsisdn } from '@/lib/validators';
import { errorMessage } from '@/lib/errors';
import { checkCookieMutation, checkMutationTransport, csrfFailure } from '@/lib/csrf';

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
    // Reject a cross-site/simple-form request before auth or database work.
    const transport = checkMutationTransport(req);
    if (!transport.ok) return csrfFailure(transport);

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

    // The cookie is ambient authority, so authentication alone is not enough.
    // Require the server-issued token that cross-site JavaScript cannot read.
    const csrf = checkCookieMutation(req, user);
    if (!csrf.ok) return csrfFailure(csrf);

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

      /* ------------------------------------------------------------ budget --
       * The block above talks to the payment provider from inside a normal HTTP
       * request, so it must fit inside the host's function limit. Netlify allows
       * 10 s on the free plan and 26 s on Pro; this route sets no maxDuration.
       *
       * The provider call alone waits 35 s (NaJiki gives itself 30 s and we wait
       * a little longer so a slow success is not mistaken for a failure), which
       * is LONGER than either limit. Without a bound, the platform kills the
       * request mid-send: the row is left 'sending' with no failure_reason, no
       * SMS goes out, and the member sees a network error while their money is
       * in limbo.
       *
       * So every provider call made from a request thread is given a deadline
       * that resolves BEFORE the platform's. Reconciliation's statusFetcher
       * takes no timeout of its own, hence the race here.
       *
       * Resolving to "unknown / ambiguous" is the safe direction: the dispatcher
       * parks the row for reconciliation and never reverses on ambiguity. A
       * request that is simply killed is not safe — nothing gets recorded at all.
       */
      try {
        const { dispatchPendingPayouts, reconcileUnconfirmedPayouts } = await import(
          '@/lib/payments/payout-dispatcher'
        );
        const payoutId = (result as any)?.payout_id ? String((result as any).payout_id) : undefined;
        const ORG = member.organization_id;

        // ONE budget for the whole inline block, not one per call. Two 8 s races
        // in sequence would add up to 16 s and blow the same limit this exists to
        // stay under. Every call draws from the same shrinking remainder.
        const INLINE_BUDGET_MS = 8000;
        const budgetEndsAt = Date.now() + INLINE_BUDGET_MS;
        const deadline = <T,>(work: Promise<T>, fallback: () => T): Promise<T> => {
          const remaining = Math.max(250, budgetEndsAt - Date.now());
          return Promise.race([
            work,
            new Promise<T>((resolve) => {
              const timer = setTimeout(() => resolve(fallback()), remaining);
              // Do not hold the process open on a promise we have stopped waiting for.
              if (typeof (timer as any)?.unref === 'function') (timer as any).unref();
            }),
          ]);
        };

        // Re-check status only if the request has budget left. This is a cheap
        // read and keeps the common case (nothing else touched the row) exact.
        let needsSend = true;
        // The row's real status, when something else already moved it. Never
        // guess 'sent' here: the row could equally be failed (debit reversed) or
        // sending (ambiguous). The member is told what the row actually says.
        let observedByOtherWriter: string | null = null;
        try {
          if (payoutId) {
            const { data: own } = await supabaseAdminLocal
              .schema('kunity')
              .from('withdrawal_payouts')
              .select('id, status')
              .eq('id', payoutId)
              .maybeSingle();
            const current = (own as any)?.status;
            if (current && current !== 'pending') {
              console.info(
                `[member/transactions] payout ${payoutId} is already '${current}'; not sending again`
              );
              needsSend = false;
              // 'cancelled' is not a settlement state; report it as pending so the
              // client does not claim money moved.
              observedByOtherWriter = current === 'sent' || current === 'failed' ? current : 'pending';
            }
          }
        } catch {
          // A failed read must not skip a send that is probably still owed.
        }

        if (needsSend) {
          const outcomes = await deadline(
            dispatchPendingPayouts({ db: supabaseAdminLocal }, ORG, 1, payoutId),
            () => []
          );

          const mine = outcomes.find((o: any) => o.payoutId === (result as any)?.payout_id);
          if (mine) {
            // Reflect what actually happened, not what the RPC predicted. The
            // RPC commits before any send, so it can only ever say 'pending'.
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

            // One bounded reconciliation nudge for an ambiguous send, so a parked
            // row is not invisible until someone wires a scheduler.
            if (mine.outcome === 'retry') {
              await deadline(
                reconcileUnconfirmedPayouts({ db: supabaseAdminLocal }, ORG, 1),
                () => []
              ).catch(() => []);
            }
          } else {
            // Deadline expired, or nothing was claimed. The row is still
            // 'pending' (the claim either did not happen or will be retried by
            // the scheduler); report it as not yet sent rather than as sent.
            result = { ...(result as any), payout_status: 'pending' };
          }
        } else {
          result = { ...(result as any), payout_status: observedByOtherWriter ?? 'pending' };
        }
      } catch (budgetErr) {
        console.error(
          '[member/transactions] payout step failed (payout left for the scheduler):',
          errorMessage(budgetErr, '')
        );
        result = { ...(result as any), payout_status: 'pending' };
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
