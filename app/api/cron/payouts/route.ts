import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { dispatchPendingPayouts, reconcileUnconfirmedPayouts, recoverOrphanedPayouts } from '@/lib/payments/payout-dispatcher';
import { verifyCronRequest, cronAuthMode, CRON_UNAUTHORIZED } from '@/lib/cron-auth';
import { checkMoneyHealth } from '@/lib/ops-alerts';

/**
 * Withdrawal payout worker.
 *
 * WHY THIS EXISTS
 *
 *   kunity.member_withdraw_atomic debits the member, decrements the SACCO float,
 *   writes the journal entry and inserts a kunity.withdrawal_payouts row with
 *   status 'pending' — all in one transaction, so the ledger and the queue can
 *   never disagree. Until this route, NOTHING drained that queue. A member could
 *   be debited and simply never paid, with no retry and no reversal.
 *
 * WHAT IT DOES, AND WHAT IT REFUSES TO DO
 *
 *   For each oldest pending payout of an organization it:
 *     1. claims the row (pending -> sending, conditional update so two workers
 *        cannot take the same one);
 *     2. POSTs /api/payouts to NaJiki with tenantCode = the SACCO's NaJiki tenant
 *        code and idempotencyKey derived from the payout id;
 *     3. settles: success -> 'sent'; a hard provider rejection -> 'failed' AND
 *        kunity.reverse_failed_payout puts the money back in the member's wallet;
 *        anything ambiguous -> stays 'sending' for reconciliation.
 *
 *   It NEVER retries an ambiguous payout. A mobile-money send has no chargeback,
 *   so "try again" is how a member gets paid twice. Ambiguity is left visible.
 *
 * AUTHORIZATION
 *
 *   Accepts a verified QStash signature or CRON_SECRET in transition mode.
 *   Strict QStash mode refuses bearer-only callers. It moves money, so an
 *   unverified request must never be able to trigger it.
 *
 *   GET  -> drains and reports
 *   POST -> same (QStash uses POST)
 *
 * DEPLOYMENT NOTE, STATED PLAINLY
 *
 *   Use scripts/configure-payout-qstash.mjs for the default payouts-only
 *   schedule. Set PAYOUT_QSTASH_PATH=/api/cron/tick only when the combined tick
 *   is intentionally the sole scheduler for payouts and the other money stages.
 *   Both modes use zero automatic retries and a single-consumer FIFO queue;
 *   never run both payout-capable schedules together. Until a scheduler calls
 *   this route, pending withdrawals stay pending. That is the safe failure (the
 *   member is debited but not paid, and the row is visible), not a silent double
 *   payment.
 */

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

async function run(req: NextRequest) {
  // QStash signs the raw body. Read it before any other body consumer and use
  // the same transition/bearer verifier as /api/cron/tick. This lets one
  // schedule call the payout worker directly while old curl schedulers keep
  // working during migration.
  const rawBody = await req.text().catch(() => '');
  const auth = await verifyCronRequest(req, rawBody);
  if (auth.ok && auth.reason?.startsWith('qstash_unverified:')) {
    console.warn(
      `[cron/payouts] accepted via bearer, but QStash did not verify (${auth.reason.slice('qstash_unverified:'.length)}); ` +
        `verify mode=${cronAuthMode()}. Check APP_BASE_URL and the signing keys.`
    );
  }
  if (!auth.ok) {
    console.error(`[cron/payouts] rejected (${auth.reason}); verify mode=${cronAuthMode()}`);
    return NextResponse.json(CRON_UNAUTHORIZED, { status: 401 });
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!supabaseUrl || !serviceKey) {
    return NextResponse.json({ error: 'Server configuration missing' }, { status: 500 });
  }

  const supabaseAdmin = createClient<any, any, any>(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const organizationId = req.nextUrl.searchParams.get('organizationId');
  const perOrg = Math.min(
    Math.max(parseInt(req.nextUrl.searchParams.get('limit') || '10', 10) || 10, 1),
    50
  );

  // Which SACCOs have work. Scoping per organization keeps the NaJiki tenant
  // lookup per organization, which is the whole point: each SACCO's payouts come
  // out of that SACCO's tenant wallet, never a shared one.
  let orgIds: string[];
  if (organizationId) {
    orgIds = [organizationId];
  } else {
    const { data: pendingOrgs, error: queueErr } = await supabaseAdmin
      .schema('kunity')
      .from('withdrawal_payouts')
      .select('organization_id')
      .in('status', ['pending', 'sending']);

    if (queueErr) {
      console.error('[cron/payouts] could not read the queue:', queueErr);
      return NextResponse.json({ error: 'Could not read the payout queue' }, { status: 500 });
    }
    orgIds = [...new Set((pendingOrgs || []).map((r: any) => r.organization_id))];
  }

  const all: any[] = [];
  for (const orgId of orgIds) {
    try {
      // Drain the sendable queue first, then resolve anything left unconfirmed.
      // Order matters: a row parked by THIS run's ambiguous send is too recent
      // to poll, so it is not immediately re-read in the same pass.
      const outcomes = await dispatchPendingPayouts({ db: supabaseAdmin }, orgId, perOrg);
      all.push(...outcomes);

      // A claim whose worker died mid-send has no failure_reason, so the
      // reconciler would never look at it. Mark those first, then poll.
      const recovered = await recoverOrphanedPayouts({ db: supabaseAdmin }, orgId, perOrg);
      if (recovered > 0) {
        all.push({ payoutId: null, outcome: 'orphans_recovered', organizationId: orgId, message: `${recovered} interrupted claim(s) marked for reconciliation` });
      }

      const reconciled = await reconcileUnconfirmedPayouts({ db: supabaseAdmin }, orgId, perOrg);
      all.push(...reconciled);
    } catch (err: any) {
      // One bad organization must not stop the others.
      console.error(`[cron/payouts] organization ${orgId} failed:`, err);
      all.push({ payoutId: null, outcome: 'error', organizationId: orgId, message: err?.message });
    }
  }

  const sent = all.filter((o) => o.outcome === 'sent').length;
  const failed = all.filter((o) => o.outcome === 'failed').length;
  const retry = all.filter((o) => o.outcome === 'retry').length;
  const needsReview = all.filter((o) => o.outcome === 'needs_review').length;

  // Queue health after this run. Without this the route reports only what it did,
  // not what is left behind: a payout parked in 'sending' or one that needs a
  // human is invisible in `outcomes` once the run ends. `oldest_pending_age_seconds`
  // is the number that answers "is anything actually stuck?".
  //
  // Best-effort: a health read must never fail the cron run that just moved money.
  // Alerts fire from here too, not only from /api/cron/tick: this route predates
  // the combined one and someone may still be pointing a scheduler at it. A
  // stuck payout must page regardless of which entry point noticed.
  let health: unknown = null;
  let alerts: string[] = [];
  try {
    const watch = await checkMoneyHealth(supabaseAdmin as any);
    alerts = watch.raised;
    health = {
      needs_review: watch.needsReview,
      unreconcilable: watch.unreconcilable,
      unrecorded: watch.unrecorded,
      stale_claimed: watch.staleClaimed,
      oldest_pending_age_seconds: watch.oldestPendingAgeSeconds,
      oldest_unreconcilable_age_seconds: watch.oldestUnreconcilableAgeSeconds,
    };
  } catch (err) {
    health = { error: (err as Error)?.message ?? 'health unavailable' };
  }

  return NextResponse.json({
    success: true,
    authenticated_via: auth.via,
    organizations: orgIds.length,
    processed: all.length,
    sent,
    failed,
    awaiting_reconciliation: retry,
    needs_review: needsReview,
    queue_health: health,
    alerts,
    outcomes: all,
  });
}

export async function GET(req: NextRequest) {
  return run(req);
}

export async function POST(req: NextRequest) {
  return run(req);
}
