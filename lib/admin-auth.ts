import { SupabaseClient } from '@supabase/supabase-js';
import {
  hasAdminPermission,
  isFullAdminRole,
  isStaffRole,
  type AdminPermission,
} from './admin-roles';

export interface AdminAuthResult {
  user: {
    id: string;
    email?: string;
  };
  adminProfile: {
    id: string;
    role: string;
    tenant_id: string | null;
    is_active?: boolean;
  };
  tenantId: string | null;
  isGlobalAdmin: boolean;
}

export interface VerifyAdminOptions {
  /**
   * Require this specific capability. Omit it to preserve the original
   * full-admin-only behaviour (sacco_admin / super_admin / system_admin).
   */
  permission?: AdminPermission;
  /**
   * Invitation acceptance is the one flow that must remain reachable while a
   * newly invited staff member still has no password. Every other route keeps
   * this false so a redeemed setup link cannot be used as a passwordless
   * staff session.
   */
  allowPendingPasswordSetup?: boolean;
}

type AdminProfileRow = {
  id: string;
  role: string;
  tenant_id: string | null;
  is_active?: boolean | null;
  invited_by?: string | null;
  invited_at?: string | null;
  password_initialized_at?: string | null;
};

async function readAdminProfile(
  supabaseAdmin: SupabaseClient,
  userId: string
): Promise<{ profile: AdminProfileRow | null; error: unknown }> {
  // `is_active` was added by migration 51. During a rolling deploy the new
  // application code may briefly run against the previous schema; a missing
  // column must not lock every administrator out. Fall back to the old shape
  // and treat those existing profiles as active.
  const withActive = await supabaseAdmin
    .from('admin_profiles')
    .select('id, role, tenant_id, is_active, invited_by, invited_at, password_initialized_at')
    .eq('id', userId)
    .maybeSingle();

  if (!withActive.error) {
    return { profile: (withActive.data as AdminProfileRow | null) ?? null, error: null };
  }

  const code = (withActive.error as { code?: string }).code;
  if (code !== '42703') {
    return { profile: null, error: withActive.error };
  }

  const legacy = await supabaseAdmin
    .from('admin_profiles')
    .select('id, role, tenant_id')
    .eq('id', userId)
    .maybeSingle();
  return {
    profile: (legacy.data as AdminProfileRow | null) ?? null,
    error: legacy.error,
  };
}

export async function verifyAdminAndTenant(
  supabaseAdmin: SupabaseClient,
  token: string,
  options: VerifyAdminOptions = {}
): Promise<{ auth?: AdminAuthResult; error?: string; status: number }> {
  if (!token) {
    return { error: 'Unauthorized: Session token is required', status: 401 };
  }

  // 1. Cryptographically verify the session token with Supabase Auth
  const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
  if (authError || !user) {
    return { error: 'Unauthorized: Invalid or expired session token', status: 401 };
  }

  // 2. Fetch the caller's admin profile
  const { profile: adminProfile, error: profileError } = await readAdminProfile(
    supabaseAdmin,
    user.id
  );

  if (profileError) {
    console.error('[admin-auth] profile lookup failed:', profileError);
    return { error: 'Forbidden: Could not verify administrator profile', status: 403 };
  }
  if (!adminProfile) {
    return { error: 'Forbidden: Admin profile not found for caller', status: 403 };
  }

  if (adminProfile.is_active === false) {
    return { error: 'Forbidden: This staff account has been deactivated', status: 403 };
  }

  // A setup link is a bearer credential for starting password setup, not a
  // passwordless staff session. Until the invited person completes that
  // one-time step, only the invitation-completion route may use the session.
  const pendingPasswordSetup =
    !!adminProfile.invited_at &&
    !adminProfile.password_initialized_at;
  if (pendingPasswordSetup && !options.allowPendingPasswordSetup) {
    return {
      error: 'Forbidden: Complete your staff invitation password setup first',
      status: 403,
    };
  }

  // Default is deliberately the original full-admin set. Only explicitly
  // permissioned routes admit a narrower staff role.
  const authorized = options.permission
    ? isStaffRole(adminProfile.role) && hasAdminPermission(adminProfile.role, options.permission)
    : isFullAdminRole(adminProfile.role);

  if (!authorized) {
    return {
      error: options.permission
        ? 'Forbidden: Your staff role cannot perform this action'
        : 'Forbidden: Elevated administrator permissions required',
      status: 403,
    };
  }

  const isGlobalAdmin = ['super_admin', 'system_admin'].includes(adminProfile.role);

  return {
    auth: {
      user: {
        id: user.id,
        email: user.email,
      },
      adminProfile: {
        id: adminProfile.id,
        role: adminProfile.role,
        tenant_id: adminProfile.tenant_id,
        is_active: adminProfile.is_active ?? true,
      },
      tenantId: adminProfile.tenant_id,
      isGlobalAdmin,
    },
    status: 200,
  };
}

export function assertTenantMatch(
  auth: AdminAuthResult,
  targetTenantId: string | null | undefined
): { allowed: boolean; error?: string } {
  if (auth.isGlobalAdmin) {
    return { allowed: true };
  }

  if (!auth.tenantId) {
    return {
      allowed: false,
      error: 'Forbidden: Admin is not associated with any SACCO organization',
    };
  }

  if (!targetTenantId || auth.tenantId !== targetTenantId) {
    return {
      allowed: false,
      error: 'Forbidden: Access denied to foreign SACCO tenant. Cross-tenant modification is prohibited.',
    };
  }

  return { allowed: true };
}
