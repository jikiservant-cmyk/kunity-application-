import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { verifyAdminAndTenant } from '@/lib/admin-auth';
import { hasAdminPermission, isFullAdminRole, permissionsForRole } from '@/lib/admin-roles';
import { apiLimiter } from '@/lib/rate-limit';
import { LOW_SMS_BALANCE_CREDITS } from '@/lib/sms-alerts';
import { internalApiError } from '@/lib/api-error';
import { parseSmsRate } from '@/lib/sms-bundles';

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
    const { token, selectedOrgId } = body;

    if (!token) {
      return NextResponse.json({ error: 'Unauthorized: Missing token' }, { status: 401 });
    }

    // 1. Cryptographically verify the session token AND the admin role.
    // verifyAdminAndTenant reads the caller's role strictly from the
    // server-side public.admin_profiles table.
    const authResult = await verifyAdminAndTenant(supabaseAdmin, token, {
      permission: 'console:view',
    });
    if (authResult.error || !authResult.auth) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status });
    }
    const adminAuth = authResult.auth;
    const fullAdmin = isFullAdminRole(adminAuth.adminProfile.role);

    // Rate limit admin console data requests per administrator
    try {
      await apiLimiter.check(60, `admin:data:${adminAuth.user.id}`);
    } catch {
      return NextResponse.json({ error: 'Too many requests. Please slow down.' }, { status: 429 });
    }

    // 2. SECURITY: Resolve the administrator's tenant from SERVER-AUTHORITATIVE
    // sources only. user_metadata is client-writable (any authenticated user can
    // call supabase.auth.updateUser) and must NEVER be trusted for tenant binding.
    // Resolution order:
    //   a) Global admins (super_admin/system_admin) may explicitly scope to any
    //      active organization via selectedOrgId.
    //   b) The caller's authoritative public.admin_profiles.tenant_id.
    //   c) First-time onboarding fallback (only when tenant_id is NULL): the
    //      caller's own kunity.members row, or an organization they created.
    let orgId: string | undefined = undefined;

    if (adminAuth.isGlobalAdmin && selectedOrgId) {
      const { data: targetOrg, error: targetOrgErr } = await supabaseAdmin
        .schema('kunity')
        .from('organizations')
        .select('id, is_active')
        .eq('id', selectedOrgId)
        .maybeSingle();

      if (targetOrgErr || !targetOrg) {
        return NextResponse.json({ error: 'Target organization not found' }, { status: 404 });
      }
      if (targetOrg.is_active === false) {
        return NextResponse.json({ error: 'Target organization is inactive' }, { status: 403 });
      }
      orgId = selectedOrgId;
    }

    if (!orgId && adminAuth.tenantId) {
      orgId = adminAuth.tenantId;
    }

    // Onboarding fallback for full administrators only: a staff profile is
    // always bound by the inviting admin. Never let a tenant-less staff session
    // bind itself to an organization through membership/ownership side effects.
    // Also, only fill a missing binding from server-side records, never from
    // client-writable auth metadata.
    if (!orgId && fullAdmin) {
      // a) An organization this administrator founded/created. This is a
      //    SERVER-ASSIGNED signal (org creation is restricted to platform
      //    operators), so it takes priority over self-service records.
      const { data: ownedOrg } = await supabaseAdmin
        .schema('kunity')
        .from('organizations')
        .select('id')
        .eq('created_by', adminAuth.user.id)
        .maybeSingle();
      if (ownedOrg?.id) {
        orgId = ownedOrg.id;
      }

      // b) The caller's own APPROVED member record. Self-service signup lets a
      //    user register into any active SACCO, so a pending/rejected member
      //    row must never be trusted to bind an administrator's tenant — only
      //    a membership the target organization actually approved counts.
      if (!orgId) {
        const { data: adminMember } = await supabaseAdmin
          .schema('kunity')
          .from('members')
          .select('organization_id, status')
          .eq('id', adminAuth.user.id)
          .maybeSingle();

        if (adminMember?.organization_id && adminMember.status === 'active') {
          orgId = adminMember.organization_id;
        }
      }

      // Persist the resolved tenant binding ONLY if it was previously unset.
      // Never overwrite an existing binding from this route.
      if (orgId) {
        await supabaseAdmin
          .from('admin_profiles')
          .update({ tenant_id: orgId })
          .eq('id', adminAuth.user.id)
          .is('tenant_id', null);
      }
    }

    // Tenant admins may not probe foreign organizations via selectedOrgId.
    if (!adminAuth.isGlobalAdmin && selectedOrgId && selectedOrgId !== orgId) {
      return NextResponse.json(
        { error: 'Forbidden: Cross-tenant organization access is prohibited' },
        { status: 403 }
      );
    }

    // Fail closed if no tenant could be resolved from authoritative sources.
    if (!orgId) {
      return NextResponse.json({ error: 'No organization mapped for this administrator' }, { status: 403 });
    }

    // Fetch admin profile (full row) for the response payload
    const { data: adminProfile } = await supabaseAdmin
      .from('admin_profiles')
      .select('*')
      .eq('id', adminAuth.user.id)
      .maybeSingle();

    // Keep the display/contact copy in sync AFTER Supabase Auth has completed
    // its confirmed email-change flow. This updates email only — never role or
    // tenant — and uses the Auth user returned by the verified token.
    const authEmail = adminAuth.user.email?.trim();
    if (
      adminProfile &&
      authEmail &&
      String(adminProfile.email || '').toLowerCase() !== authEmail.toLowerCase()
    ) {
      const { error: emailSyncError } = await supabaseAdmin
        .from('admin_profiles')
        .update({ email: authEmail, updated_at: new Date().toISOString() })
        .eq('id', adminAuth.user.id);
      if (emailSyncError) {
        console.warn('[admin/data] could not sync confirmed Auth email:', emailSyncError.message);
      } else {
        adminProfile.email = authEmail;
      }
    }

    // 1. Fetch Organization Details from kunity.organizations & public.tenants
    const { data: kunityOrg } = await supabaseAdmin
      .schema('kunity')
      .from('organizations')
      .select('*')
      .eq('id', orgId)
      .maybeSingle();

    const { data: tenantData } = await supabaseAdmin
      .from('tenants')
      .select('name, code')
      .eq('id', orgId)
      .maybeSingle();

    const saccoName = kunityOrg?.name || tenantData?.name || 'SaccoOs';
    const tenantCode = kunityOrg?.code || tenantData?.code || saccoName.toLowerCase().replace(/[^a-z0-9_]/g, '_');
    
    // SECURITY: the tenant application API key is developer-only. It is never
    // returned to an admin (not the key, not even whether one is set), and admins
    // can no longer rotate it. Provisioning/rotation is out of band — see
    // scripts/rotate-api-key.mjs, run by a developer with the service-role key.

    // 2. Fetch SMS Wallet Balance from Sacco Wallets (public.wallets)
    let walletBalance = 0;
    let smsRate = 50;
    const { data: walletData, error: walletErr } = await supabaseAdmin
      .schema('public')
      .from('wallets')
      .select('*')
      .eq('tenant_id', orgId)
      .maybeSingle();

    const canManageSettings = hasAdminPermission(adminAuth.adminProfile.role, 'settings:manage');
    const canManageMembers = hasAdminPermission(adminAuth.adminProfile.role, 'members:manage');
    const canViewLoanBook =
      hasAdminPermission(adminAuth.adminProfile.role, 'loans:review') ||
      hasAdminPermission(adminAuth.adminProfile.role, 'loans:disburse');
    const canViewReports = hasAdminPermission(adminAuth.adminProfile.role, 'reports:export');
    const canManageSms = hasAdminPermission(adminAuth.adminProfile.role, 'sms:manage');
    const smsFlags = {
      smsLowBalance: walletBalance < smsRate * LOW_SMS_BALANCE_CREDITS,
    };

    if (!walletData && !walletErr && canManageSettings) {
      const { data: newWallet } = await supabaseAdmin
        .schema('public').from('wallets')
        .insert({
          tenant_id: orgId,
          balance: 0.00,
          sms_rate: 50.00
        })
        .select('*')
        .maybeSingle();
      
      if (newWallet) {
        walletBalance = parseFloat(newWallet.balance);
        smsRate = parseSmsRate(newWallet.sms_rate) ?? 50;
      }
    } else if (walletData) {
      walletBalance = parseFloat(walletData.balance);
      smsRate = parseSmsRate(walletData.sms_rate) ?? 50;
    }

    // 3. Fetch SMS History Logs from DB for this tenant
    const { data: smsLogs } = await supabaseAdmin
      .schema('kunity')
      .from('sms_dispatch_log')
      .select('*')
      .eq('tenant_id', orgId)
      .order('created_at', { ascending: false })
      .limit(50);

    const smsHistory = (smsLogs || []).map((log: any) => ({
      id: log.id,
      text: log.compiled_message || log.message,
      recipients: log.phone_number || log.recipient_phone,
      count: 1,
      cost: Math.ceil(parseFloat(log.cost || '50') / smsRate),
      date: log.created_at,
      status: log.status
    }));

    // 4. Fetch Members & Wallet Balances STRICTLY SCOPED to this organization
    const { data: membersData, error: membersErr } = await supabaseAdmin
      .schema('kunity')
      .from('members')
      .select('*, accounts(id, cached_balance, is_active, code, name)')
      .eq('organization_id', orgId)
      .order('created_at', { ascending: false });

    if (membersErr) {
      console.error('Error fetching tenant-scoped members:', membersErr);
    }

    const membersList = membersData || [];

    // Calculate tenant-scoped member statistics
    const totalMembers = membersList.length;
    const activeMembers = membersList.filter(m => m.status === 'active').length;
    const pendingMembers = membersList.filter(m => m.status === 'pending' || m.status === 'pending_approval' || !m.status).length;
    const suspendedMembers = membersList.filter(m => m.status === 'suspended').length;
    const rejectedMembers = membersList.filter(m => m.status === 'rejected').length;

    // Calculate total liquidity from members' accounts inside this tenant
    const totalLiquidity = membersList.reduce((acc: number, m: any) => 
      acc + (m.accounts ? m.accounts.reduce((sum: number, a: any) => sum + parseFloat(a.cached_balance || '0'), 0) : 0), 0
    );

    // 5. Fetch All Loans (pending, active, approved, completed, defaulted) for this tenant
    const { data: allTenantLoans } = await supabaseAdmin
      .schema('kunity')
      .from('loans')
      .select('*, members!inner(first_name, last_name, phone, organization_id)')
      .eq('members.organization_id', orgId)
      .eq('organization_id', orgId)
      .is('deleted_at', null)
      .order('created_at', { ascending: false });

    const tenantLoans = allTenantLoans || [];
    const pendingLoans = tenantLoans.filter(l => l.status === 'pending');
    const activeLoans = tenantLoans.filter(l => l.status === 'active' || l.status === 'approved' || l.status === 'disbursed');
    const completedLoans = tenantLoans.filter(l => l.status === 'completed');

    const totalLoansRequestedAmount = tenantLoans.reduce((sum, l) => sum + parseFloat(l.principal || '0'), 0);
    const totalLoansDisbursedAmount = activeLoans.concat(completedLoans).reduce((sum, l) => sum + parseFloat(l.principal || '0'), 0);
    const pendingLoansAmount = pendingLoans.reduce((sum, l) => sum + parseFloat(l.principal || '0'), 0);

    // 6. Fetch Savings Products for this tenant
    const { data: savingsProducts } = await supabaseAdmin
      .schema('kunity')
      .from('savings_products')
      .select('*')
      .eq('organization_id', orgId)
      .eq('is_active', true);

    // 7. Fetch Sacco Institutional Wallet from kunity.sacco_wallets
    let saccoWalletBalance = 0;
    const { data: kunityWalletData } = await supabaseAdmin
      .schema('kunity')
      .from('sacco_wallets')
      .select('balance')
      .eq('organization_id', orgId)
      .maybeSingle();
      
    if (kunityWalletData) {
      saccoWalletBalance = parseFloat(kunityWalletData.balance || '0');
    }

    // 8. Fetch Recent Transactions / Journal Lines for this tenant
    const { data: recentJournalLines } = await supabaseAdmin
      .schema('kunity')
      .from('journal_lines')
      .select('*, journal_entries!inner(description, organization_id), members(first_name, last_name)')
      .eq('journal_entries.organization_id', orgId)
      .order('created_at', { ascending: false })
      .limit(30);

    const transactions = (recentJournalLines || []).map((jl: any) => ({
      id: jl.id,
      description: jl.journal_entries?.description || jl.line_type || 'Transaction',
      type: jl.line_type,
      amount: parseFloat(jl.debit || jl.credit || '0'),
      memberName: jl.members ? `${jl.members.first_name} ${jl.members.last_name || ''}`.trim() : 'Cooperative Vault',
      createdAt: jl.created_at
    }));

    // Calculate total deposits and withdrawal volumes
    const totalDepositsVolume = (recentJournalLines || [])
      .filter((jl: any) => jl.line_type === 'deposit')
      .reduce((sum: number, jl: any) => sum + parseFloat(jl.credit || jl.debit || '0'), 0);

    // SECURITY: The full organization directory is only exposed to global
    // administrators (super_admin/system_admin). Tenant admins are locked to
    // their own organization and must not be able to enumerate other SACCOs.
    let allOrgs: any[] = [];
    if (adminAuth.isGlobalAdmin) {
      const { data: allOrgsData } = await supabaseAdmin
        .schema('kunity')
        .from('organizations')
        .select('id, name, code, primary_color, currency, is_active')
        .order('name', { ascending: true });
      allOrgs = allOrgsData || [];
    }

    return NextResponse.json({
      success: true,
      orgId,
      saccoName,
      tenantCode,
      allOrganizations: allOrgs,
      // Staff only need the display/tenant identity fields. The full
      // organization row remains available to the existing administrator UI.
      currentOrganization: fullAdmin
        ? (kunityOrg || { id: orgId, name: saccoName, code: tenantCode })
        : {
            id: orgId,
            name: saccoName,
            code: tenantCode,
            primary_color: kunityOrg?.primary_color ?? null,
            currency: kunityOrg?.currency ?? null,
            is_active: kunityOrg?.is_active ?? true,
          },
      stats: {
        totalMembers,
        activeMembers,
        pendingMembers,
        suspendedMembers,
        rejectedMembers,
        totalLiquidity,
        avgSavingsPerMember: totalMembers > 0 ? Math.round(totalLiquidity / totalMembers) : 0,
        totalLoansRequestedAmount,
        totalLoansDisbursedAmount,
        pendingLoansAmount,
        pendingLoansCount: pendingLoans.length,
        activeLoansCount: activeLoans.length,
        completedLoansCount: completedLoans.length,
        totalLoansCount: tenantLoans.length,
        saccoWalletBalance,
        totalDepositsVolume
      },
      // The console bootstrap must not become a back door around the per-route
      // permissions. Every staff member gets the shell and summary, while
      // member PII, loan books, SMS data, and reports are only included for
      // the capabilities that role actually holds.
      members: canManageMembers ? membersList : [],
      pendingLoans: canViewLoanBook ? pendingLoans : [],
      allLoans: canViewLoanBook ? tenantLoans : [],
      savingsProducts: canManageSettings ? (savingsProducts || []) : [],
      recentTransactions: canViewReports ? transactions : [],
      smsBalance: canManageSms ? Math.floor(walletBalance / smsRate) : 0,
      // SMS WORKFLOW FIX: automatic member SMS silently fail when the balance is too low.
      // The dashboard warns the admin before that happens.
      smsLowBalance: canManageSms && smsFlags.smsLowBalance,
      smsRate: canManageSms ? smsRate : 0,
      smsHistory: canManageSms ? smsHistory : [],
      adminProfile: adminProfile || {
        full_name: adminAuth.user.email?.split('@')[0] || 'Administrator',
        role: adminAuth.adminProfile.role,
      },
      permissions: permissionsForRole(adminAuth.adminProfile.role)
    });

  } catch (err: unknown) {
    return internalApiError('admin/data', err);
  }
}
