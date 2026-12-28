import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { verifyAdminAndTenant } from '@/lib/admin-auth';
import { profileUpdateLimiter } from '@/lib/rate-limit';
import { logAudit } from '@/lib/audit-logger';
import { internalApiError } from '@/lib/api-error';
import { validateNewPassword } from '@/lib/app-origin';
import { INVITATION_SESSION_WARNING } from '@/lib/invitation-session';

// First-password setup for an invited staff member.
//
// This route is intentionally narrower than the normal account-security route.
// It requires:
//   1. a valid Supabase session for the invited person;
//   2. a staff profile created by /api/admin/staff (invited_at + invited_by);
//   3. password_initialized_at IS NULL — the one-time setup is still unused.
//
// Without this gate, a generic "set a password" page would let anyone with an
// existing session bypass the current-password check on the normal change
// form. After the first setup, all password changes require the current one.

function json(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

/**
 * Perform the password update AS the invited user, not as service role.
 *
 * The browser supplies its short-lived access token; a throwaway server client
 * loads that session in memory and calls the normal Auth `updateUser()` API.
 * The dummy refresh token is never used: the access token was just verified,
 * and auto-refresh is disabled. Nothing is persisted or logged.
 *
 * Current GoTrue password updates preserve the session used for the update.
 * A global logout afterwards is therefore required: a copied implicit link can
 * give two browsers the SAME invitation session, which an `others` logout would
 * preserve. The browser must create a fresh password-backed session afterwards.
 */
async function updateUserPassword(url: string, anonKey: string, accessToken: string, password: string) {
  const userClient = createClient(url, anonKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
  });
  const { error: sessionError } = await userClient.auth.setSession({
    access_token: accessToken,
    refresh_token: 'server-side-session-no-refresh',
  });
  if (sessionError) return { passwordUpdated: false, error: sessionError, revocationError: null };

  const { error: updateError } = await userClient.auth.updateUser({ password });
  if (updateError) {
    return { passwordUpdated: false, error: updateError, revocationError: null };
  }

  // Use the lower-level Auth method here: GoTrueClient.signOut in this SDK
  // version suppresses some 401/403 responses as "already signed out". The
  // lower-level method returns those errors so we do not claim confirmation
  // when the server did not actually accept the global logout.
  const { error: revocationError } = await userClient.auth.admin.signOut(
    accessToken,
    'global'
  );
  return { passwordUpdated: true, error: null, revocationError };
}

export async function POST(req: NextRequest) {
  try {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || '';
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
    if (!url || !serviceKey) {
      return json({ error: 'Server database configuration missing' }, 500);
    }

    const supabaseAdmin = createClient(url, serviceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const body = await req.json().catch(() => ({}));
    const { token, newPassword, action = 'complete' } = body as {
      token?: string;
      newPassword?: string;
      action?: string;
    };
    if (!token) return json({ error: 'Unauthorized' }, 401);

    const authResult = await verifyAdminAndTenant(supabaseAdmin, token, {
      permission: 'account:security',
      allowPendingPasswordSetup: true,
    });
    if (authResult.error || !authResult.auth) {
      return json({ error: authResult.error }, authResult.status);
    }
    const auth = authResult.auth;

    try {
      await profileUpdateLimiter.check(5, `complete-invite:${auth.user.id}`);
    } catch {
      return json({ error: 'Too many attempts. Please wait a minute.' }, 429);
    }

    const { data: profile, error: profileError } = await supabaseAdmin
      .from('admin_profiles')
      .select('id, invited_by, invited_at, password_initialized_at')
      .eq('id', auth.user.id)
      .maybeSingle();

    if (profileError) {
      if ((profileError as { code?: string }).code === '42703') {
        return json(
          { error: 'Staff invitations are not enabled yet. Apply migration 51 first.' },
          503
        );
      }
      return internalApiError('admin/account complete-invite profile', profileError);
    }

    if (!profile?.invited_at || !profile?.invited_by) {
      return json(
        { error: 'This account does not have a pending staff invitation.' },
        403
      );
    }

    // The browser cannot read admin_profiles under the production RLS
    // lockdown. It asks this authenticated route instead of us granting the
    // anon/authenticated roles direct table access.
    if (action === 'status') {
      return json({
        success: true,
        email: auth.user.email || '',
        pending: !profile.password_initialized_at,
      });
    }
    if (action !== 'complete') {
      return json({ error: 'Unsupported invitation action' }, 400);
    }

    if (profile.password_initialized_at) {
      return json(
        {
          error:
            'The first password was already set. Sign in and use Account Security to change it.',
        },
        409
      );
    }

    if (typeof newPassword !== 'string') {
      return json({ error: 'Enter a new password.' }, 400);
    }
    const passwordCheck = validateNewPassword(newPassword);
    if (!passwordCheck.ok) return json({ error: passwordCheck.error }, 400);

    const anonKey =
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || '';
    if (!anonKey) {
      return json({ error: 'Server authentication configuration missing' }, 500);
    }
    const {
      passwordUpdated,
      error: updateError,
      revocationError,
    } = await updateUserPassword(url, anonKey, token, newPassword);
    if (!passwordUpdated) {
      console.warn('[complete-invite] Auth password update failed:', updateError?.message);
      return json({ error: 'Could not set the password. Please try again.' }, 400);
    }

    // The password is already changed at this point. Report revocation
    // separately instead of hiding a failed logout behind a generic 400.
    const sessionRevocationConfirmed = !revocationError;
    const sessionRevocationWarning = sessionRevocationConfirmed
      ? undefined
      : INVITATION_SESSION_WARNING;
    if (revocationError) {
      console.error('[complete-invite] global session revocation failed:', revocationError);
    }

    const { error: markError } = await supabaseAdmin
      .from('admin_profiles')
      .update({
        password_initialized_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', auth.user.id)
      .is('password_initialized_at', null);

    if (markError) {
      // The password is set but the marker write failed. Do not pretend the
      // invitation state is clean; support can reconcile it. The user can sign
      // in, and the normal current-password-protected form is available.
      console.error('[complete-invite] password-initialized marker failed:', markError);
      return json(
        {
          error:
            'Your password was set, but setup could not be finalized. Sign in and contact your administrator if this repeats.',
          passwordSet: true,
          sessionRevocationConfirmed,
          warning: sessionRevocationWarning,
        },
        500
      );
    }

    await logAudit(supabaseAdmin, {
      adminId: auth.user.id,
      tenantId: auth.tenantId,
      action: 'staff_invitation_accepted',
      entityType: 'admin_profile',
      entityId: auth.user.id,
      ipAddress: req.headers.get('x-forwarded-for')?.split(',')[0]?.trim(),
      userAgent: req.headers.get('user-agent') || undefined,
    });

    return json({
      success: true,
      passwordSet: true,
      sessionRevocationConfirmed,
      warning: sessionRevocationWarning,
    });
  } catch (err) {
    return internalApiError('admin/account complete-invite', err);
  }
}