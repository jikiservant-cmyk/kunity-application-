import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { dispatchPendingPayouts, reconcileUnconfirmedPayouts, recoverOrphanedPayouts } from '@/lib/payments/payout-dispatcher';
import { verifyCronRequest, cronAuthMode, CRON_UNAUTHORIZED } from '@/lib/cron-auth';
import { checkMoneyHealth, raiseAlert } from '@/lib/ops-alerts';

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
  // The sweep itself is idempotent and sends at most once per member per day,
  // so calling it every minute is safe (see app/api/cron/loan-reminders).
  const { data, error } = await db.schema('kunity').rpc('run_loan_overdue_sweep');
  if (error) throw new Error(error.message);
  return { ok: true, sweep: data ?? null };
}

async function run(req: NextRequest) {
  // QStash signs a hash of the raw body, so it must be read before anything
  // parses it. Reading it twice on a NextRequest requires the text() promise to
  // be the only body consumer, which it is here.
  const rawBody = await req.text().catch(() => '');
  const auth = await verifyCronRequest(req, rawBody);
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

  for (const [name, fn] of [
    ['payouts', runPayouts],
    ['health', runHealth],
    ['loan_reminders', runLoanReminders],
  ] as const) {
    try {
      stages[name] = await fn(db);
    } catch (err: any) {
      stages[name] = { ok: false, error: err?.message ?? String(err) };
    }
  }

  const allOk = Object.values(stages).every((s) => s.ok);
  return NextResponse.json(
    {
      success: allOk,
      checked_at: new Date().toISOString(),
      authenticated_via: auth.via,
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
