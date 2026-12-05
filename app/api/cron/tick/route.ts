import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { dispatchPendingPayouts, reconcileUnconfirmedPayouts, recoverOrphanedPayouts } from '@/lib/payments/payout-dispatcher';
import { verifyCronRequest, cronAuthMode, CRON_UNAUTHORIZED } from '@/lib/cron-auth';
import { checkMoneyHealth, raiseAlert } from '@/lib/ops-alerts';
import {
  reconcilePendingDeposits,
  DEPOSIT_RECONCILE_AFTER_MS,
  DEPOSIT_TOUCHED_RECENTLY_MS,
} from '@/lib/payments/deposit-reconciler';

/**
 * The single scheduled entry point.
 *
 * WHY THIS EXISTS
 *
 *   /api/cron/payouts and /api/cron/loan-reminders each work, but nothing ever
 *   called them. Two routes means an operator has to wire two schedules, and in
 *   practice that means one of them is forgotten — for withdrawals that is the
 *   difference between "member debited and paid" and "member debited forever".
 *
 *   This route runs everything a minute-by-minute scheduler must do, so there is
 *   exactly one URL to point a scheduler at:
 *
 *     curl -H "Authorization: Bearer $CRON_SECRET" https://<host>/api/cron/tick
 *
 * WHAT IT DOES, IN ORDER
 *
 *   1. payouts   — drain every SACCO's pending withdrawal queue and reconcile
 *                  anything left unconfirmed from a previous run.
 *   2. health    — read kunity.payout_queue_health() and alert on stuck money.
 *   3. reminders — the loan overdue sweep (unchanged logic, same as
 *                  /api/cron/loan-reminders; that route still exists for anyone
 *                  already pointing at it).
 *
 * ORDER MATTERS: dispatch first, then health. Health describes the queue *after*
 * this run has done its work, so "needs_review > 0" means "still stuck after we
 * tried", not "was stuck when we started".
 *
 * ISOLATION
 *
 *   Each stage is in its own try/catch. A failure in one must not stop the
 *   others: a NaJiki outage while paying out must not also stop loan reminders,
 *   and a reminder bug must not stop payouts. Every stage reports its own
 *   status in the response so a monitoring system can see partial failure
 *   instead of a single 500.
 *
 * AUTH
 *
 *   CRON_SECRET, constant-time compared (lib/cron-auth.ts), fail closed.
 *
 * GET and POST, because schedulers differ.
 */

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * A run at or above this is logged with its per-stage breakdown.
 *
 * Set well below the 60s budget so the log fires while there is still time to
 * act, and well above a healthy run (measured: the database side of all four
 * stages totals ~15ms) so a quiet minute stays quiet.
 */
const SLOW_TICK_MS = 5_000;

/**
 * Last failing-organisation signature alerted, for this worker instance only.
 * In-process on purpose: it exists to stop a warm instance re-alerting the same
 * unchanged failure every minute, not to be a durable audit log.
 */
const depositFailureSignatures = new Map<string, string>();

interface StageResult {
  ok: boolean;
  error?: string;
  [k: string]: unknown;
}

async function runPayouts(db: any): Promise<StageResult> {
  const { data: queued, error } = await db
    .schema('kunity')
    .from('withdrawal_payouts')
    .select('organization_id')
    .in('status', ['pending', 'sending']);
  if (error) throw new Error(`could not read the payout queue: ${error.message}`);

  const orgIds = [...new Set<string>((queued || []).map((r: any) => String(r.organization_id)))];
  if (orgIds.length === 0) {
    return {
      ok: true,
      organizations: 0,
      processed: 0,
      sent: 0,
      failed: 0,
      awaiting_reconciliation: 0,
      needs_review: 0,
    };
  }

  const outcomes: any[] = [];
  for (const orgId of orgIds) {
    try {
      outcomes.push(...(await dispatchPendingPayouts({ db }, orgId, 10)));
      // A claim whose worker died mid-send has no failure_reason, so the
      // reconciler below would never look at it. Mark those first, then poll.
      const recovered = await recoverOrphanedPayouts({ db }, orgId, 10);
      if (recovered > 0) outcomes.push({ organizationId: orgId, outcome: 'orphans_recovered', recovered });
      outcomes.push(...(await reconcileUnconfirmedPayouts({ db }, orgId, 10)));
    } catch (err: any) {
      // One bad SACCO must not stop the others, and must be loud.
      await raiseAlert({
        severity: 'critical',
        code: 'payout_stage_failed',
        message: `Payout dispatch threw for organization ${orgId}. Withdrawals for this SACCO may be stuck.`,
        details: { organizationId: orgId, error: err?.message ?? String(err) },
      });
      outcomes.push({ organizationId: orgId, outcome: 'error', message: err?.message });
    }
  }

  return {
    ok: true,
    organizations: orgIds.length,
    processed: outcomes.length,
    sent: outcomes.filter((o) => o.outcome === 'sent').length,
    failed: outcomes.filter((o) => o.outcome === 'failed').length,
    awaiting_reconciliation: outcomes.filter((o) => o.outcome === 'retry').length,
    // Reported apart from awaiting_reconciliation because these will NOT resolve
    // by waiting: a human has to check the member's phone and the provider.
    needs_review: outcomes.filter((o) => o.outcome === 'needs_review').length,
    errors: outcomes.filter((o) => o.outcome === 'error').length,
  };
}

/**
 * Reconcile stale pending deposits.
 *
 * Withdrawals had this and deposits did not, which is why 57 payment_requests
 * rows had been sitting at 'pending' since July. A deposit whose webhook is lost
 * is invisible money: the member paid and kunity never recorded it.
 *
 * Deliberately its own stage and its own try/catch: a NaJiki lookup that times
 * out for collections must never stop a member from being paid out.
 */
async function runDeposits(db: any): Promise<StageResult> {
  // Only organizations that actually have a stale pending deposit. Querying
  // every org every minute would be wasted work.
  //
  // The age filter is applied here rather than in SQL so the comparison uses one
  // clock (the worker's) instead of trusting that the database and the runtime
  // agree on timezone.
  // Must match the reconciler's own gate, or the tick re-reads rows the
  // reconciler will not look at — and the two disagree about what "stale" means.
  const cutoff = Date.now() - DEPOSIT_RECONCILE_AFTER_MS;
  const recentlyTouched = Date.now() - DEPOSIT_TOUCHED_RECENTLY_MS;
  const { data: open, error } = await db
    .schema('kunity')
    .from('payment_requests')
    .select('organization_id, created_at, updated_at')
    .eq('status', 'pending')
    .eq('direction', 'inbound');

  if (error) throw new Error(`could not read pending deposits: ${error.message}`);

  const orgIds = [
    ...new Set<string>(
      (open || [])
        .filter((r: any) => {
          const created = Date.parse(r.created_at);
          if (Number.isFinite(created) && created > cutoff) return false;
          const touched = Date.parse(r.updated_at);
          // Another worker or a webhook is on it right now.
          if (Number.isFinite(touched) && touched > recentlyTouched) return false;
          return true;
        })
        .map((r: any) => String(r.organization_id))
    ),
  ];

  const outcomes: any[] = [];
  const failures: string[] = [];
  for (const orgId of orgIds) {
    try {
      // Batch of 5 with a 6s provider timeout: 30s worst case, inside the route's
      // 60s budget alongside payouts and health.
      outcomes.push(...(await reconcilePendingDeposits({ db }, orgId, 5)));
    } catch (err: any) {
      failures.push(orgId);
      console.error(`[cron tick] deposit reconciliation threw for org=${orgId}: ${err?.message ?? err}`);
      outcomes.push({ organizationId: orgId, outcome: 'error', message: err?.message });
    }
  }

  // One alert per tick, and only when the set of failing orgs CHANGES.
  //
  // The previous version alerted once per org per tick: five failing orgs meant
  // five critical alerts every minute, forever. Alert fatigue is a safety
  // problem in a money system — the alert that matters arrives in a flood of
  // ones that never change.
  const failureSignature = failures.slice().sort().join(',');
  if (failureSignature && depositFailureSignatures.get('last') !== failureSignature) {
    depositFailureSignatures.set('last', failureSignature);
    await raiseAlert({
      severity: 'critical',
      code: 'deposit_stage_failed',
      message: 'Deposit reconciliation threw. Pending deposits for the affected organisations may stay unrecorded.',
      details: { organizations: failures },
    });
  } else if (!failureSignature) {
    depositFailureSignatures.delete('last');
  }

  // `skipped` and `stale` are reported, not swallowed.
  //
  // The first version counted only settled/still_pending/mismatch/abandoned, so
  // 19 deposits that could not be checked produced a response indistinguishable
  // from a quiet, healthy run. A stage that silently does nothing is worse than
  // one that fails loudly.
  const skipped = outcomes.filter((o) => o.outcome === 'skipped');
  const stale = outcomes.filter((o) => o.outcome === 'stale');
  if (skipped.length > 0) {
    console.warn(
      `[cron tick] ${skipped.length} pending deposit(s) could not be checked: ` +
        skipped.map((o) => `${o.requestId}: ${o.message}`).join(' | ').slice(0, 500)
    );
  }

  return {
    ok: true,
    organizations: orgIds.length,
    processed: outcomes.length,
    settled: outcomes.filter((o) => o.outcome === 'settled').length,
    still_pending: outcomes.filter((o) => o.outcome === 'still_pending').length,
    mismatched: outcomes.filter((o) => o.outcome === 'mismatch').length,
    abandoned: outcomes.filter((o) => o.outcome === 'abandoned').length,
    skipped: skipped.length,
    stale: stale.length,
    needs_attention: skipped.length + stale.length,
    errors: outcomes.filter((o) => o.outcome === 'error').length,
  };
}

async function runHealth(db: any): Promise<StageResult> {
  const health = await checkMoneyHealth(db);
  return {
    ok: true,
    needs_review: health.needsReview,
    stale_claimed: health.staleClaimed,
    oldest_pending_age_seconds: health.oldestPendingAgeSeconds,
    alerts: health.raised,
  };
}

async function runLoanReminders(db: any): Promise<StageResult> {
  // The sweep CLAIMS the rows it returns. Claiming and discarding them meant
  // the minute-by-minute scheduler marked installments as reminded without
  // sending anything, and the 24-hour cutoff then hid them from the dedicated
  // reminder route. Consume the claimed rows here, exactly as
  // /api/cron/loan-reminders does.
  //
  // Keep the batch bounded: notifications are awaited before the stage
  // returns, and an unbounded 500-row batch would put the tick over its 60s
  // budget. A normal scheduler drains the next batch on the following run.
  const { data, error } = await db.schema('kunity').rpc('run_loan_overdue_sweep', {
    p_organization_id: null,
    p_reminder_cutoff: null,
    p_default_grace_days: 30,
    p_limit: 25,
  });
  if (error) throw new Error(error.message);

  const rows = Array.isArray(data) ? data : [];
  if (rows.length === 0) {
    return { ok: true, swept: 0, sent: 0, failed: 0, skipped: 0 };
  }

  const { notifyOverdueInstallments } = await import('@/lib/money-notifications');
  const outcome = await notifyOverdueInstallments(db, rows);
  return {
    ok: true,
    swept: rows.length,
    sent: outcome.sent,
    failed: outcome.failed,
    skipped: outcome.skipped,
  };
}

async function run(req: NextRequest) {
  // QStash signs a hash of the raw body, so it must be read before anything
  // parses it. Reading it twice on a NextRequest requires the text() promise to
  // be the only body consumer, which it is here.
  const rawBody = await req.text().catch(() => '');
  const auth = await verifyCronRequest(req, rawBody);

  // Transition mode can succeed via the bearer secret while QStash verification
  // failed. That is a working payout (good) and a broken signing configuration
  // (must not be silent). Log it on every occurrence so the misconfiguration is
  // fixed instead of masked by a valid secret forever.
  if (auth.ok && auth.reason?.startsWith('qstash_unverified:')) {
    console.warn(
      `[cron tick] accepted via bearer, but QStash did not verify (${auth.reason.slice('qstash_unverified:'.length)}); ` +
        `verify mode=${cronAuthMode()}. Signature failing while the secret works usually means ` +
        `APP_BASE_URL does not match the signed destination, or the signing keys have rotated.`
    );
  }

  if (!auth.ok) {
    // Log the real reason (missing key vs forged signature) but never return it:
    // telling an attacker which check failed tells them what to fix.
    console.error(
      `[cron tick] rejected (${auth.reason}); verify mode=${cronAuthMode()}`
    );
    return NextResponse.json(CRON_UNAUTHORIZED, { status: 401 });
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!supabaseUrl || !serviceKey) {
    // Misconfiguration is not "nothing to do": say so loudly and fail, so a
    // monitoring check on this endpoint notices instead of seeing a 200.
    await raiseAlert({
      severity: 'critical',
      code: 'cron_not_configured',
      message: 'Cron tick ran with no Supabase URL/service key. No payouts were processed.',
    });
    return NextResponse.json({ error: 'Server configuration missing' }, { status: 500 });
  }

  const db = createClient<any, any, any>(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const stages: Record<string, StageResult> = {};

  // Every stage is timed, and the timing is RETURNED.
  //
  // This endpoint was observed taking 21s and then tripping its own 60s budget,
  // and the response said nothing about where the time went. Working it out
  // meant inferring from the source: the database accounts for ~15ms across all
  // four stages (measured: payout queue 0.1ms, pending deposits 0.2-5ms,
  // payout_queue_health 8.4ms), so ~20.9s of a 21s tick was five outbound NaJiki
  // lookups at up to 15s each.
  //
  // Guessing which stage is slow from source code is how a fix lands on the
  // wrong stage. A number in the response ends that.
  const timings: Record<string, number> = {};
  const tickStartedAt = Date.now();

  for (const [name, fn] of [
    ['payouts', runPayouts],
    // Deposits before health, so health reports the queue after this run has
    // already tried to settle anything stale.
    ['deposits', runDeposits],
    ['health', runHealth],
    ['loan_reminders', runLoanReminders],
  ] as const) {
    const stageStartedAt = Date.now();
    try {
      stages[name] = await fn(db);
    } catch (err: any) {
      stages[name] = { ok: false, error: err?.message ?? String(err) };
    } finally {
      // In `finally`, not after the catch: a throw raised INSIDE the catch
      // block would otherwise skip the timing entirely, and that is precisely
      // the run whose number you need.
      timings[name] = Date.now() - stageStartedAt;
    }
  }

  const durationMs = Date.now() - tickStartedAt;

  // Log the breakdown only when the run is slow enough to matter, so a healthy
  // minute stays quiet while a 21s tick explains itself in the log.
  if (durationMs >= SLOW_TICK_MS) {
    console.warn(
      `[cron tick] slow run: ${durationMs}ms total, ` +
        Object.entries(timings)
          .map(([k, v]) => `${k}=${v}ms`)
          .join(' ') +
        ` (budget ${maxDuration}s)`
    );
  }

  const allOk = Object.values(stages).every((s) => s.ok);
  return NextResponse.json(
    {
      success: allOk,
      checked_at: new Date().toISOString(),
      authenticated_via: auth.via,
      duration_ms: durationMs,
      timings_ms: timings,
      stages,
    },
    { status: allOk ? 200 : 207 }
  );
}

export async function GET(req: NextRequest) {
  return run(req);
}

export async function POST(req: NextRequest) {
  return run(req);
}
