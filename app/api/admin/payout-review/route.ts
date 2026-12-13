import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { verifyAdminAndTenant } from '@/lib/admin-auth';
import { apiLimiter } from '@/lib/rate-limit';

/**
 * Payout review queue — payouts that no amount of waiting will fix.
 *
 * WHY THIS ROUTE EXISTS
 *
 *   The detection already worked. `kunity.payout_queue_health()` correctly
 *   reports `unreconcilable`, `kunity.v_payouts_needing_review` lists the rows,
 *   and `checkMoneyHealth` raises a critical alert for them.
 *
 *   What was missing was a way to LOOK at them. In production a member's payout
 *   sat in `unreconcilable:no_provider_reference` for 18 hours: the scheduler
 *   that would have raised the alert was never wired, and even when it is, an
 *   alert says "something is wrong", not "here is the payout, the member, the
 *   amount and what to check". An operator had no screen to open.
 *
 *   So this exposes the view. That is all it does.
 *
 * DELIBERATELY READ-ONLY
 *
 *   There is no POST, no "resolve" and no "reverse" action here, on purpose.
 *
 *   A payout in this state has an UNKNOWN provider outcome. Kunity debited the
 *   member and never got a provider reference back. The money may have left or
 *   it may not have. Reversing it automatically when it was actually paid pays
 *   the member twice; marking it sent when it was not paid hides a loss; and
 *   re-sending it is how a mobile-money send becomes a duplicate with no
 *   chargeback path.
 *
 *   The correct resolution is a human comparing NaJiki's record with the
 *   member's phone, then either `reverse_failed_payout` (deliberate) or marking
 *   it sent with the provider reference. Both are decision-and-audit actions,
 *   not a button that guesses. This route gives the operator the facts to make
 *   that decision and nothing else.
 *
 * SCOPING
 *
 *   Same rule as every other admin route: a SACCO admin always sees their own
 *   tenant, whatever the query string says. Only a global admin may scope to
 *   another organization.
 */

export const dynamic = 'force-dynamic';

function getSupabaseAdmin() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL || 'http://localhost:54321',
    process.env.SUPABASE_SERVICE_ROLE_KEY || 'dummy-key'
  );
}

export async function GET(req: NextRequest) {
  try {
    const supabaseAdmin = getSupabaseAdmin();
    const token = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') || '';

    if (!token) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const authResult = await verifyAdminAndTenant(supabaseAdmin, token);
    if (authResult.error || !authResult.auth) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status });
    }
    const adminAuth = authResult.auth;

    try {
      await apiLimiter.check(30, `admin:payout-review:${adminAuth.user.id}`);
    } catch {
      return NextResponse.json({ error: 'Too many requests. Please wait a moment.' }, { status: 429 });
    }

    // A SACCO admin is always their own tenant, whatever the query says.
    const requestedOrg = req.nextUrl.searchParams.get('organizationId');
    const targetOrgId = adminAuth.isGlobalAdmin
      ? requestedOrg || adminAuth.tenantId
      : adminAuth.tenantId;

    if (!targetOrgId) {
      return NextResponse.json({ error: 'Organization is required' }, { status: 400 });
    }

    // The view is the single source of truth for "needs a human". It already
    // encodes why each row is there, including that a no-reference payout can
    // never be reconciled automatically.
    const { data: rows, error } = await supabaseAdmin
      .schema('kunity')
      .from('v_payouts_needing_review')
      .select('*')
      .eq('organization_id', targetOrgId)
      .order('created_at', { ascending: true });

    if (error) {
      console.error('[payout-review] Could not read v_payouts_needing_review:', error);
      return NextResponse.json({ error: 'Could not read the payout review queue' }, { status: 500 });
    }

    // Queue health is a scalar summary; surface it so the console can show a
    // badge without a second round trip. Not fatal if it fails.
    let health: unknown = null;
    try {
      const { data: h } = await supabaseAdmin.schema('kunity').rpc('payout_queue_health');
      health = typeof h === 'string' ? JSON.parse(h) : h;
    } catch {
      /* health is decoration; the rows above are the substance */
    }

    const now = Date.now();
    const payouts = (rows ?? []).map((row: any) => {
      const createdMs = row.created_at ? Date.parse(row.created_at) : NaN;
      const ageHours = Number.isFinite(createdMs) ? Math.round(((now - createdMs) / 3_600_000) * 10) / 10 : null;
      return {
        payoutId: row.payout_id,
        memberId: row.member_id,
        amount: row.amount,
        currency: row.currency,
        status: row.status,
        failureReason: row.failure_reason,
        reviewReason: row.review_reason,
        providerRef: row.provider_ref,
        reversed: row.reversal_entry_id !== null && row.reversal_entry_id !== undefined,
        attempts: row.attempts,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        ageHours,
        // A standing unresolved payout is money missing for that long. Say it
        // plainly instead of leaving the operator to do arithmetic.
        overdue: ageHours !== null && ageHours >= 24,
      };
    });

    return NextResponse.json({
      organizationId: targetOrgId,
      count: payouts.length,
      payouts,
      health,
      // Stated in the payload so the guidance travels with the data, not only
      // in this file's comments.
      guidance:
        'These payouts have an UNKNOWN provider outcome. Do not re-send, and do not reverse ' +
        'without checking. Confirm with NaJiki and the member whether the money arrived, then ' +
        'either mark the payout sent with its provider reference or reverse it deliberately.',
    });
  } catch (e) {
    console.error('[payout-review] Unhandled error:', e);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
