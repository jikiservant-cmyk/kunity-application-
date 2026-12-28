import { NextRequest, NextResponse } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { verifyAdminAndTenant, assertTenantMatch } from '@/lib/admin-auth';
import {
  INVITABLE_STAFF_ROLES,
  STAFF_ROLE_LABELS,
  isInvitableStaffRole,
} from '@/lib/admin-roles';
import { apiLimiter } from '@/lib/rate-limit';
import { logAudit } from '@/lib/audit-logger';
import { internalApiError } from '@/lib/api-error';
import { normalizeAccountEmail, resolveAppOrigin } from '@/lib/app-origin';

// SACCO staff administration. Only full administrators may call this route.
// Staff are invited through Supabase Auth, then bound to the caller's tenant
// and role in public.admin_profiles. The browser never chooses the tenant.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// system_admin is a code-level alias used by some deployments but is not a
// live admin_role_enum label; passing it in a PostgREST `in` filter would make
// PostgreSQL reject the whole query with 22P02.
const STAFF_LIST_ROLES = ['sacco_admin', 'super_admin', 'loan_officer', 'cashier', 'auditor'];
const STAFF_PROFILE_COLUMNS =
  'id, email, full_name, role, tenant_id, is_active, invited_by, invited_at, password_initialized_at, created_at, updated_at';

function json(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

function serviceClient(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || '';
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!url || !key) return null;
  return createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

function cleanFullName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 120) return null;
  return name;
}

/**
 * Supabase returns an Auth verification URL for generated links. Only pass
 * HTTPS links back to the browser (HTTP is allowed for local development).
 * Never log the returned URL: possessing it is enough to start the invited
 * user's session.
 */
function secureActionLink(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol === 'https:' || (local && url.protocol === 'http:')) {
      return value;
    }
  } catch {
    // Fall through.
  }
  return null;
}

/**
 * Prefer an app-owned acceptance URL for new staff links. The token hash is
 * placed in the fragment so it is not sent to our server as a query parameter;
 * the acceptance page verifies it with Supabase directly. Keep the original
 * action link as a fallback for older Auth responses and existing links.
 */
function secureGeneratedStaffLink(
  properties: {
    action_link?: unknown;
    hashed_token?: unknown;
    verification_type?: unknown;
  } | null | undefined,
  redirectTo: string
): string | null {
  // Validate the Auth response even when we do not return its action link.
  // This preserves the existing fail-closed behavior for malformed links.
  const actionLink = secureActionLink(properties?.action_link);
  if (!actionLink) return null;

  const tokenHash = properties?.hashed_token;
  const type = properties?.verification_type;
  if (
    typeof tokenHash === 'string' &&
    tokenHash &&
    (type === 'invite' || type === 'magiclink')
  ) {
    try {
      const appLink = new URL('/auth/accept-invite', redirectTo);
      appLink.hash = new URLSearchParams({
        token_hash: tokenHash,
        type,
      }).toString();
      return secureActionLink(appLink.toString());
    } catch {
      return null;
    }
  }

  return actionLink;
}

function duplicateAccountResponse() {
  return json(
    {
      error:
        'An account with this email already exists. Use a different email or ask that user to sign in.',
    },
    409
  );
}

export async function POST(req: NextRequest) {
  try {
    const supabaseAdmin = serviceClient();
    if (!supabaseAdmin) return json({ error: 'Server database configuration missing' }, 500);

    const body = await req.json().catch(() => ({}));
    const { token, action, organizationId } = body as {
      token?: string;
      action?: string;
      organizationId?: string;
    };
    if (!token) return json({ error: 'Unauthorized' }, 401);

    const authResult = await verifyAdminAndTenant(supabaseAdmin, token, {
      permission: 'staff:manage',
    });
    if (authResult.error || !authResult.auth) {
      return json({ error: authResult.error }, authResult.status);
    }
    const auth = authResult.auth;

    try {
      await apiLimiter.check(30, `admin:staff:${auth.user.id}`);
    } catch {
      return json({ error: 'Too many staff-management requests. Please wait a moment.' }, 429);
    }

    // Tenant comes from the verified admin profile. A global administrator may
    // select an organization explicitly; a SACCO administrator cannot.
    const targetOrgId = auth.isGlobalAdmin
      ? (organizationId || auth.tenantId)
      : auth.tenantId;
    if (!targetOrgId) return json({ error: 'Organization is required' }, 400);
    if (!UUID_RE.test(targetOrgId)) return json({ error: 'Invalid organization id' }, 400);

    const tenantCheck = assertTenantMatch(auth, targetOrgId);
    if (!tenantCheck.allowed) return json({ error: tenantCheck.error }, 403);

    const { data: org, error: orgError } = await supabaseAdmin
      .schema('kunity')
      .from('organizations')
      .select('id, is_active')
      .eq('id', targetOrgId)
      .maybeSingle();
    if (orgError) return internalApiError('admin/staff organization', orgError);
    if (!org || org.is_active === false) {
      return json({ error: 'Organization not found or inactive' }, 404);
    }

    const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
    const userAgent = req.headers.get('user-agent') || undefined;

    if (action === 'list') {
      const { data, error } = await supabaseAdmin
        .from('admin_profiles')
        .select(STAFF_PROFILE_COLUMNS)
        .eq('tenant_id', targetOrgId)
        .in('role', STAFF_LIST_ROLES)
        .order('created_at', { ascending: true });

      if (error) {
        if ((error as { code?: string }).code === '42703') {
          return json(
            { error: 'Staff accounts are not enabled yet. Apply migration 51 first.' },
            503
          );
        }
        return internalApiError('admin/staff list', error);
      }

      return json({
        success: true,
        staff: data || [],
        invitableRoles: INVITABLE_STAFF_ROLES.map((role) => ({
          value: role,
          label: STAFF_ROLE_LABELS[role],
        })),
      });
    }

    if (action === 'invite') {
      const email = normalizeAccountEmail(body.email);
      const fullName = cleanFullName(body.fullName);
      const role = body.role;
      const delivery = body.delivery === undefined ? 'email' : body.delivery;

      if (!email) return json({ error: 'Enter a valid staff email address.' }, 400);
      if (!fullName) {
        return json({ error: 'Enter the staff member’s full name (2–120 characters).' }, 400);
      }
      if (!isInvitableStaffRole(role)) {
        return json({ error: 'Choose a valid staff position.' }, 400);
      }
      if (delivery !== 'email' && delivery !== 'link') {
        return json({ error: 'Choose email or link invitation delivery.' }, 400);
      }

      // Never re-bind an email that already belongs to another staff/app
      // profile. The Auth createUser call below is the authoritative guard
      // against an existing Auth identity, including one with no profile row.
      const { data: existingProfiles, error: existingError } = await supabaseAdmin
        .from('admin_profiles')
        .select('id')
        .eq('email', email)
        .limit(1);
      if (existingError) return internalApiError('admin/staff existing email', existingError);
      if (existingProfiles && existingProfiles.length > 0) {
        return duplicateAccountResponse();
      }

      // Create the Auth identity first. Unlike inviteUserByEmail/generateLink,
      // this fails closed if the email already exists in Auth (including an
      // unconfirmed user belonging to another application in this project).
      // It also does not send an email.
      const { data: created, error: createError } = await supabaseAdmin.auth.admin.createUser({
        email,
        email_confirm: false,
        user_metadata: { full_name: fullName },
      });
      if (createError || !created?.user?.id) {
        const message = createError?.message || '';
        const code = (createError as { code?: string } | null)?.code || '';
        if (
          (createError as { status?: number } | null)?.status === 422 ||
          code === 'email_exists' ||
          /already|registered|exists/i.test(message)
        ) {
          return duplicateAccountResponse();
        }
        console.warn('[admin/staff] Auth user creation failed:', message);
        return json({ error: 'Could not create the staff account. Please try again.' }, 400);
      }

      const userId = created.user.id;
      const redirectTo = `${resolveAppOrigin(req.url)}/auth/accept-invite`;
      let inviteLink: string | null = null;

      if (delivery === 'link') {
        // The user now exists, so this only issues a one-time link; it does
        // not send email. The returned user id must match the identity we just
        // created, otherwise no cross-account link is ever returned.
        const { data: generated, error: linkError } = await supabaseAdmin.auth.admin.generateLink({
          type: 'invite',
          email,
          options: {
            data: { full_name: fullName },
            redirectTo,
          },
        });

        if (linkError || !generated?.user?.id || generated.user.id !== userId) {
          try {
            await supabaseAdmin.auth.admin.deleteUser(userId);
          } catch (cleanupError) {
            console.error('[admin/staff] could not roll back link-invited Auth user:', cleanupError);
          }
          console.warn('[admin/staff] invite link generation failed:', linkError?.message || 'user mismatch');
          return json({ error: 'Could not create the staff invitation link. Please try again.' }, 400);
        }

        inviteLink = secureGeneratedStaffLink(generated.properties, redirectTo);
        if (!inviteLink) {
          try {
            await supabaseAdmin.auth.admin.deleteUser(userId);
          } catch (cleanupError) {
            console.error('[admin/staff] could not roll back link-invited Auth user:', cleanupError);
          }
          return json({ error: 'Could not create a secure invitation link. Please try again.' }, 500);
        }
      } else {
        const { data: invited, error: inviteError } = await supabaseAdmin.auth.admin.inviteUserByEmail(
          email,
          {
            // No app_type/role metadata: the SACCO signup trigger must not create
            // a member row, and role must never be derived from client metadata.
            data: { full_name: fullName },
            redirectTo,
          }
        );

        if (inviteError || !invited?.user?.id || invited.user.id !== userId) {
          try {
            await supabaseAdmin.auth.admin.deleteUser(userId);
          } catch (cleanupError) {
            console.error('[admin/staff] could not roll back email-invited Auth user:', cleanupError);
          }
          console.warn('[admin/staff] invite failed:', inviteError?.message || 'user mismatch');
          return json({ error: 'Could not send the staff invitation. Please try again.' }, 400);
        }
      }

      const now = new Date().toISOString();
      const { data: profile, error: profileError } = await supabaseAdmin
        .from('admin_profiles')
        .upsert(
          {
            id: userId,
            email,
            full_name: fullName,
            role,
            tenant_id: targetOrgId,
            app_type: 'sacco',
            is_active: true,
            invited_by: auth.user.id,
            invited_at: now,
            updated_at: now,
          },
          { onConflict: 'id' }
        )
        .select(STAFF_PROFILE_COLUMNS)
        .maybeSingle();

      if (profileError) {
        // Avoid leaving a usable orphan Auth identity that has no staff profile.
        // If deletion also fails, the account still has no admin_profiles row
        // and therefore cannot enter Kunity.
        try {
          await supabaseAdmin.auth.admin.deleteUser(userId);
        } catch (cleanupError) {
          console.error('[admin/staff] could not roll back invited Auth user:', cleanupError);
        }
        if ((profileError as { code?: string }).code === '42703') {
          return json(
            { error: 'Staff accounts are not enabled yet. Apply migration 51 first.' },
            503
          );
        }
        return internalApiError('admin/staff invite profile', profileError);
      }

      await logAudit(supabaseAdmin, {
        adminId: auth.user.id,
        tenantId: targetOrgId,
        action: 'staff_invited',
        entityType: 'admin_profile',
        entityId: userId,
        // The action link is a bearer credential. Never put it in audit data.
        newData: { email, full_name: fullName, role, is_active: true, delivery },
        ipAddress: ip,
        userAgent,
      });

      return json(
        {
          success: true,
          delivery,
          staff: profile,
          ...(inviteLink ? { inviteLink } : {}),
        },
        201
      );
    }

    if (action === 'setup_link') {
      // Re-issue a no-email setup link for a pending invited staff member.
      // This is intentionally limited to staff profiles in the caller's tenant
      // whose first password has not been initialized.
      const userId = typeof body.userId === 'string' ? body.userId : '';
      if (!UUID_RE.test(userId)) return json({ error: 'Invalid staff user id' }, 400);

      const { data: target, error: targetError } = await supabaseAdmin
        .from('admin_profiles')
        .select(STAFF_PROFILE_COLUMNS)
        .eq('id', userId)
        .maybeSingle();
      if (targetError) return internalApiError('admin/staff setup-link target', targetError);
      if (!target || target.tenant_id !== targetOrgId) {
        return json({ error: 'Staff account not found in your SACCO.' }, 404);
      }
      if (!isInvitableStaffRole(target.role)) {
        return json({ error: 'Only invited staff positions can receive a setup link.' }, 403);
      }
      if (target.is_active === false) {
        return json({ error: 'Restore this staff account before creating a setup link.' }, 409);
      }
      if (!target.invited_at || !target.invited_by || target.password_initialized_at) {
        return json(
          { error: 'This staff account does not have a pending invitation.' },
          409
        );
      }

      const redirectTo = `${resolveAppOrigin(req.url)}/auth/accept-invite`;
      // Re-issue the same `invite` token type when the person has not opened
      // the first link yet; this invalidates the previous invite link. If they
      // already confirmed their email but did not finish password setup, an
      // invite link is no longer valid for that Auth user, so fall back to a
      // magic link for the same account.
      let { data: generated, error: linkError } = await supabaseAdmin.auth.admin.generateLink({
        type: 'invite',
        email: target.email,
        options: { redirectTo },
      });
      if (
        linkError &&
        ((linkError as { status?: number }).status === 422 ||
          /already|registered|exists|confirmed/i.test(linkError.message || ''))
      ) {
        ({ data: generated, error: linkError } = await supabaseAdmin.auth.admin.generateLink({
          type: 'magiclink',
          email: target.email,
          options: { redirectTo },
        }));
      }

      const generatedUserId = generated?.user?.id || '';
      if (linkError || !generatedUserId) {
        console.warn('[admin/staff] setup link generation failed:', linkError?.message || 'no user');
        return json({ error: 'Could not create a setup link. Please try again.' }, 400);
      }
      if (generatedUserId !== userId) {
        // Never return a link for a different Auth identity than the profile
        // the administrator selected. This route did not create the returned
        // identity, so it must never delete it: a malformed/legacy Auth state
        // could otherwise turn a cross-tenant mismatch into destructive
        // cleanup of an unrelated user.
        console.warn('[admin/staff] setup link resolved to a different Auth identity');
        return json({ error: 'The staff Auth account is missing or out of sync.' }, 409);
      }

      const inviteLink = secureGeneratedStaffLink(generated.properties, redirectTo);
      if (!inviteLink) {
        return json({ error: 'Could not create a secure setup link. Please try again.' }, 500);
      }

      await logAudit(supabaseAdmin, {
        adminId: auth.user.id,
        tenantId: targetOrgId,
        action: 'staff_setup_link_generated',
        entityType: 'admin_profile',
        entityId: userId,
        // Never store the bearer link in audit history.
        newData: { delivery: 'link' },
        ipAddress: ip,
        userAgent,
      });

      return json({ success: true, delivery: 'link', staff: target, inviteLink });
    }

    if (action === 'update_role') {
      const userId = typeof body.userId === 'string' ? body.userId : '';
      const role = body.role;
      if (!UUID_RE.test(userId)) return json({ error: 'Invalid staff user id' }, 400);
      if (!isInvitableStaffRole(role)) {
        return json({ error: 'Choose a valid staff position.' }, 400);
      }
      if (userId === auth.user.id) {
        return json({ error: 'You cannot change your own role here.' }, 400);
      }

      const { data: target, error: targetError } = await supabaseAdmin
        .from('admin_profiles')
        .select('id, role, tenant_id')
        .eq('id', userId)
        .maybeSingle();
      if (targetError) return internalApiError('admin/staff role target', targetError);
      if (!target || target.tenant_id !== targetOrgId) {
        return json({ error: 'Staff account not found in your SACCO.' }, 404);
      }
      if (!isInvitableStaffRole(target.role)) {
        return json({ error: 'Only staff positions can be changed here.' }, 403);
      }

      const { data, error } = await supabaseAdmin
        .from('admin_profiles')
        .update({ role, updated_at: new Date().toISOString() })
        .eq('id', userId)
        .eq('tenant_id', targetOrgId)
        .in('role', INVITABLE_STAFF_ROLES)
        .select(STAFF_PROFILE_COLUMNS)
        .maybeSingle();
      if (error) return internalApiError('admin/staff update_role', error);
      if (!data) return json({ error: 'Staff account not found in your SACCO.' }, 404);

      await logAudit(supabaseAdmin, {
        adminId: auth.user.id,
        tenantId: targetOrgId,
        action: 'staff_role_changed',
        entityType: 'admin_profile',
        entityId: userId,
        oldData: { role: target.role },
        newData: { role },
        ipAddress: ip,
        userAgent,
      });

      return json({ success: true, staff: data });
    }

    if (action === 'set_active') {
      const userId = typeof body.userId === 'string' ? body.userId : '';
      if (!UUID_RE.test(userId)) return json({ error: 'Invalid staff user id' }, 400);
      if (typeof body.isActive !== 'boolean') {
        return json({ error: 'isActive must be true or false' }, 400);
      }
      if (userId === auth.user.id) {
        return json({ error: 'You cannot deactivate your own account.' }, 400);
      }

      const { data: target, error: targetError } = await supabaseAdmin
        .from('admin_profiles')
        .select('id, role, tenant_id, is_active')
        .eq('id', userId)
        .maybeSingle();
      if (targetError) return internalApiError('admin/staff active target', targetError);
      if (!target || target.tenant_id !== targetOrgId) {
        return json({ error: 'Staff account not found in your SACCO.' }, 404);
      }
      if (!isInvitableStaffRole(target.role)) {
        return json({ error: 'Only staff positions can be deactivated here.' }, 403);
      }

      const { data, error } = await supabaseAdmin
        .from('admin_profiles')
        .update({ is_active: body.isActive, updated_at: new Date().toISOString() })
        .eq('id', userId)
        .eq('tenant_id', targetOrgId)
        .in('role', INVITABLE_STAFF_ROLES)
        .select(STAFF_PROFILE_COLUMNS)
        .maybeSingle();
      if (error) return internalApiError('admin/staff set_active', error);
      if (!data) return json({ error: 'Staff account not found in your SACCO.' }, 404);

      await logAudit(supabaseAdmin, {
        adminId: auth.user.id,
        tenantId: targetOrgId,
        action: body.isActive ? 'staff_reactivated' : 'staff_deactivated',
        entityType: 'admin_profile',
        entityId: userId,
        oldData: { is_active: target.is_active !== false },
        newData: { is_active: body.isActive },
        ipAddress: ip,
        userAgent,
      });

      return json({ success: true, staff: data });
    }

    return json({ error: 'Unsupported staff action' }, 400);
  } catch (err) {
    return internalApiError('admin/staff', err);
  }
}