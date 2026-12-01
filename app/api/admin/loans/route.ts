import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { verifyAdminAndTenant, assertTenantMatch } from '@/lib/admin-auth';
import { loanActionLimiter } from '@/lib/rate-limit';
import { logAudit } from '@/lib/audit-logger';

export async function POST(req: NextRequest) {
  try {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

    if (!supabaseUrl || !supabaseServiceKey) {
      return NextResponse.json({ error: 'Server database configuration missing' }, { status: 500 });
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const body = await req.json();
    const { loanId, status, memberId } = body;

    const authHeader = req.headers.get('authorization');
    let token = body.token;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.split(' ')[1];
    }


    if (!token || !loanId || !status) {
      return NextResponse.json({ error: 'Missing required parameters (token, loanId, status)' }, { status: 400 });
    }

    // Only the three implemented transitions are accepted. Without this, an
    // arbitrary string reached the else-branch below, and any future addition
    // to the chain silently widened the surface.
    if (!['approved', 'disbursed', 'rejected'].includes(String(status))) {
      return NextResponse.json({ error: 'Unsupported loan status transition' }, { status: 400 });
    }

    // 1. Verify Admin Authentication & Tenant
    const authResult = await verifyAdminAndTenant(supabaseAdmin, token);
    if (authResult.error || !authResult.auth) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status });
    }
    const adminAuth = authResult.auth;

    // Rate limit admin loan operations
    try {
      await loanActionLimiter.check(30, `admin:loan:${adminAuth.user.id}`);
    } catch {
      return NextResponse.json({ error: 'Rate limit exceeded for admin loan operations' }, { status: 429 });
    }

    // 2. Fetch authoritative loan record from database
    const { data: loan, error: loanFetchErr } = await supabaseAdmin
      .schema('kunity')
      .from('loans')
      .select('id, organization_id, member_id, principal, status')
      .eq('id', loanId)
      .maybeSingle();

    if (loanFetchErr || !loan) {
      return NextResponse.json({ error: 'Loan record not found' }, { status: 404 });
    }

    // 3. Strict Tenant Isolation Assertion
    // Admin can ONLY manage loans belonging to their assigned SACCO organization
    const matchCheck = assertTenantMatch(adminAuth, loan.organization_id);
    if (!matchCheck.allowed) {
      return NextResponse.json({ error: matchCheck.error }, { status: 403 });
    }

    // Ensure memberId matches the borrower
    if (memberId && memberId !== loan.member_id) {
      return NextResponse.json({ error: 'Forbidden: memberId does not match loan borrower' }, { status: 403 });
    }

    // 4. Status transitions.
    //
    // ROUND 10: approval and disbursement are now two separate steps, and both
    // are done in SQL so the audit row and the money commit together.
    //
    //   status: 'approved'   -> pending -> approved  (no money moves)
    //   status: 'disbursed'  -> approved -> disbursed (credits the member wallet)
    //   status: 'rejected'   -> pending -> rejected
    //
    // The old route collapsed "approved" into "approved AND disbursed", which
    // meant the loan row could not answer "has the member been paid?" and one
    // admin could not be separated from the other.
    //
    // The amount is ALWAYS the database principal, never a client value.
    const ipAddress = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || null;
    const userAgent = req.headers.get('user-agent') || null;

    if (status === 'approved') {
      const { data: rpcResult, error: rpcError } = await supabaseAdmin
        .schema('kunity')
        .rpc('admin_approve_loan', {
          p_loan_id: loan.id,
          p_organization_id: loan.organization_id,
          p_actor_id: adminAuth.user.id,
          p_ip_address: ipAddress,
          p_user_agent: userAgent,
        });

      if (rpcError) {
        return NextResponse.json({ error: 'Failed to approve loan: ' + rpcError.message }, { status: 409 });
      }

      // Notify AFTER the commit, and never let it change the response.
      try {
        const { notifyLoanDecision } = await import('@/lib/money-notifications');
        await notifyLoanDecision({
          decision: 'approved',
          organizationId: loan.organization_id,
          memberId: loan.member_id,
          loanId: loan.id,
          principal: Number(loan.principal),
        });
      } catch (smsErr) {
        console.warn('[admin/loans] approval SMS suppressed:', smsErr);
      }

      return NextResponse.json({
        success: true,
        message: 'Loan approved. It must be disbursed separately to move funds.',
        result: rpcResult,
      });

    } else if (status === 'disbursed') {
      const disbursementAmount = parseFloat(loan.principal);
      if (isNaN(disbursementAmount) || disbursementAmount <= 0) {
        return NextResponse.json({ error: 'Invalid loan principal amount in database' }, { status: 400 });
      }

      // Idempotency: an admin double-click must not pay out twice. The key is
      // derived from the loan, so a retry of the same disbursement replays the
      // first outcome instead of crediting again.
      const { data: rpcResult, error: rpcError } = await supabaseAdmin
        .schema('kunity')
        .rpc('disburse_loan_atomic', {
          p_loan_id: loan.id,
          p_organization_id: loan.organization_id,
          p_member_id: loan.member_id,
          p_disbursement_amount: disbursementAmount,
          p_idempotency_key: `admin-disburse-${loan.id}`,
          p_actor_id: adminAuth.user.id,
          p_ip_address: ipAddress,
          p_user_agent: userAgent,
        });

      if (rpcError) {
        console.error('Failed to disburse loan via RPC:', rpcError);
        return NextResponse.json({ error: 'Failed to disburse loan: ' + rpcError.message }, { status: 409 });
      }

      try {
        const { notifyLoanDecision } = await import('@/lib/money-notifications');
        await notifyLoanDecision({
          decision: 'disbursed',
          organizationId: loan.organization_id,
          memberId: loan.member_id,
          loanId: loan.id,
          principal: disbursementAmount,
        });
      } catch (smsErr) {
        console.warn('[admin/loans] disbursement SMS suppressed:', smsErr);
      }

      return NextResponse.json({
        success: true,
        message: 'Loan disbursed and funds credited to the member account',
        result: rpcResult,
      });

    } else if (status === 'rejected') {
      if (loan.status !== 'pending') {
        return NextResponse.json({ error: `Cannot reject loan in status: ${loan.status}` }, { status: 400 });
      }

      const { error: loanErr } = await supabaseAdmin
        .schema('kunity')
        .from('loans')
        .update({
          status: 'rejected',
          updated_at: new Date().toISOString()
        })
        .eq('id', loan.id)
        .eq('organization_id', loan.organization_id)
        .eq('status', 'pending');

      if (loanErr) {
        return NextResponse.json({ error: 'Failed to reject loan' }, { status: 500 });
      }

      await logAudit(supabaseAdmin, {
        adminId: adminAuth.user.id,
        tenantId: adminAuth.tenantId,
        action: 'reject_loan',
        entityType: 'loan',
        entityId: loan.id,
        newData: { status: 'rejected' }
      });

      try {
        const { notifyLoanDecision } = await import('@/lib/money-notifications');
        await notifyLoanDecision({
          decision: 'rejected',
          organizationId: loan.organization_id,
          memberId: loan.member_id,
          loanId: loan.id,
          principal: Number(loan.principal),
          reason: typeof body.reason === 'string' ? body.reason.slice(0, 200) : undefined,
        });
      } catch (smsErr) {
        console.warn('[admin/loans] rejection SMS suppressed:', smsErr);
      }

      return NextResponse.json({
        success: true,
        message: 'Loan has been rejected'
      });

    } else {
      return NextResponse.json({ error: 'Unsupported loan status transition' }, { status: 400 });
    }

  } catch (err: unknown) {
    const message =
      err instanceof Error
        ? err.message
        : typeof err === 'object' && err !== null && 'message' in err
        ? String((err as any).message)
        : 'Internal server error';

    console.error('Error processing loan action on server:', message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
