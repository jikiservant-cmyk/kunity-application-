import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { dispatchPendingPayouts } from '@/lib/payments/payout-dispatcher';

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
 *        anything ambiguous -> back to 'pending' for reconciliation.
 *
 *   It NEVER retries an ambiguous payout. A mobile-money send has no chargeback,
 *   so "try again" is how a member gets paid twice. Ambiguity is left visible.
 *
 * AUTHORIZATION
 *
 *   Requires CRON_SECRET, constant-time compared, for the same reason as
 *   /api/cron/loan-reminders: it moves money, so it must not be publicly
 *   triggerable.
 *
 *   GET  -> drains and reports
 *   POST -> same (some schedulers only issue POST)
 *
 * DEPLOYMENT NOTE, STATED PLAINLY
 *
 *   A scheduler must call this, e.g. every minute:
 *
 *     curl -H "Authorization: Bearer $CRON_SECRET" \
 *       https://<host>/api/cron/payouts
 *
 *   Until one does, pending withdrawals stay pending. That is the safe failure
 *   (the member is debited but not paid, and the row is visible), not a silent
 *   double payment.
 */

export const dynamic = 'force-dynamic';

function authorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;

  const header = req.headers.get('authorization') || '';
  const provided = header.startsWith('Bearer ') ? header.slice(7) : '';

  const a = Buffer.from(provided);
  const b = Buffer.from(secret);
  if (a.length !== b.length) return false;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const crypto = require('crypto') as typeof import('crypto');
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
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
      const outcomes = await dispatchPendingPayouts({ db: supabaseAdmin }, orgId, perOrg);
      all.push(...outcomes);
    } catch (err: any) {
      // One bad organization must not stop the others.
      console.error(`[cron/payouts] organization ${orgId} failed:`, err);
      all.push({ payoutId: null, outcome: 'error', organizationId: orgId, message: err?.message });
    }
  }

  const sent = all.filter((o) => o.outcome === 'sent').length;
  const failed = all.filter((o) => o.outcome === 'failed').length;
  const retry = all.filter((o) => o.outcome === 'retry').length;

  return NextResponse.json({
    success: true,
    organizations: orgIds.length,
    processed: all.length,
    sent,
    failed,
    awaiting_reconciliation: retry,
    outcomes: all,
  });
}

export async function GET(req: NextRequest) {
  return run(req);
}

export async function POST(req: NextRequest) {
  return run(req);
}
