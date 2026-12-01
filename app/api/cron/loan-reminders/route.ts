import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';

/**
 * Loan due and overdue reminders. Round 10, Task 2.
 *
 * WHY THIS IS A ROUTE AND NOT PART OF A MONEY TRANSACTION
 *
 *   Reminders are not triggered by a member action. They are a scheduled job.
 *   Keeping them out of the RPCs means:
 *     * a Najiki outage cannot roll back an accounting change (the sweep's
 *       UPDATE commits whether or not any SMS is sent);
 *     * a member cannot trigger a reminder to themselves;
 *     * the whole job is retryable — a re-run sends nothing new, because the
 *       sweep claims each installment before returning it.
 *
 * HOW SPAM IS PREVENTED (the task's explicit requirement)
 *
 *   Three independent mechanisms, all in SQL (see
 *   kunity.run_loan_overdue_sweep in migration 47):
 *
 *     1. The sweep only returns installments it managed to CLAIM, via
 *        UPDATE ... SET last_reminded_at = now() ... RETURNING. Two concurrent
 *        sweeps cannot both claim the same row.
 *     2. An installment is not claimable again until `p_reminder_cutoff`
 *        (24h by default) has passed. So at most one reminder per installment
 *        per day, no matter how often the scheduler fires.
 *     3. `reminder_count` is capped at 10. A loan that is 400 days overdue gets
 *        10 reminders and then silence, rather than 400 messages.
 *
 *   On top of that, each SMS carries a deterministic idempotency key derived
 *   from (installment id, due date), so the SMS wallet is debited once per
 *   installment even if this route is somehow invoked twice with the same
 *   claimed rows.
 *
 * AUTHORIZATION
 *
 *   Requires `CRON_SECRET` in the Authorization header, compared in constant
 *   time. This route moves no money, but it does spend the SACCO's SMS credit
 *   and can message every borrower, so it must not be publicly triggerable.
 *
 *   GET  -> sweeps and reports
 *   POST -> same (some schedulers only issue POST)
 *
 * DEPLOYMENT NOTE, STATED PLAINLY
 *
 *   Nothing calls this route yet. A scheduler (Vercel Cron, GitHub Actions, or
 *   an external cron) must be configured to hit it, e.g. hourly:
 *
 *     curl -H "Authorization: Bearer $CRON_SECRET" https://<host>/api/cron/loan-reminders
 *
 *   Until that is configured, reminders do not happen. The readiness report
 *   lists this as a required operational step, not as delivered behaviour.
 */

export const dynamic = 'force-dynamic';

function authorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;

  const header = req.headers.get('authorization') || '';
  const provided = header.startsWith('Bearer ') ? header.slice(7) : '';

  // Constant-time comparison: length is fixed by hashing both sides first, so
  // the comparison cannot leak the secret one character at a time.
  // Constant-time comparison over fixed-length digests. Comparing the raw
  // buffers would leak the secret's length, and would also require equal-length
  // buffers; hashing both first makes every comparison the same length.
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(secret).digest();
  return crypto.timingSafeEqual(a, b);
}

async function run(req: NextRequest) {
  if (!authorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!supabaseUrl || !serviceKey) {
    return NextResponse.json({ error: 'Server configuration missing' }, { status: 500 });
  }

  const supabaseAdmin = createClient<any, any, any>(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  // `?organizationId=` restricts the sweep to one SACCO; omitting it sweeps all.
  const organizationId = req.nextUrl.searchParams.get('organizationId');
  const limit = Math.min(
    Math.max(parseInt(req.nextUrl.searchParams.get('limit') || '250', 10) || 250, 1),
    1000
  );

  const { data: claimed, error: sweepErr } = await supabaseAdmin
    .schema('kunity')
    .rpc('run_loan_overdue_sweep', {
      p_organization_id: organizationId || null,
      p_reminder_cutoff: null,          // SQL default: now() - 1 day
      p_default_grace_days: 30,
      p_limit: limit,
    });

  if (sweepErr) {
    console.error('[cron/loan-reminders] sweep failed:', sweepErr);
    return NextResponse.json({ error: 'Sweep failed' }, { status: 500 });
  }

  const rows = Array.isArray(claimed) ? claimed : [];
  if (rows.length === 0) {
    return NextResponse.json({ success: true, swept: 0, sent: 0, failed: 0 });
  }

  const { notifyOverdueInstallments } = await import('@/lib/money-notifications');
  const outcome = await notifyOverdueInstallments(supabaseAdmin, rows);

  return NextResponse.json({
    success: true,
    swept: rows.length,
    sent: outcome.sent,
    failed: outcome.failed,
    skipped: outcome.skipped,
  });
}

export async function GET(req: NextRequest) {
  return run(req);
}

export async function POST(req: NextRequest) {
  return run(req);
}
