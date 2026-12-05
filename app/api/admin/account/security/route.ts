import { NextRequest, NextResponse } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { verifyAdminAndTenant } from '@/lib/admin-auth';
import { profileUpdateLimiter } from '@/lib/rate-limit';
import { logAudit } from '@/lib/audit-logger';
import { internalApiError } from '@/lib/api-error';
import {
  normalizeAccountEmail,
  resolveAppOrigin,
  validateNewPassword,
} from '@/lib/app-origin';

// Self-service account security for every staff role.
//
// Passwords and email changes go to Supabase Auth as the signed-in user. The
// service-role key is used only to verify the session, write audit events, and
// sync the confirmed contact email. It is never used to bypass the Auth email
// confirmation flow.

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

/**
 * Re-authenticate with the current password before a sensitive change. The
 * returned user-scoped client is then used for the Auth update, so the operation
 * is genuinely performed as that user rather than as service role.
 */
async function reauthenticate(
  email: string,
  currentPassword: unknown
): Promise<{ client?: SupabaseClient; error?: string; status?: number }> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || '';
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || '';
  if (!url || !anon) {
    return { error: 'Server authentication configuration missing', status: 500 };
  }
  if (typeof currentPassword !== 'string' || currentPassword.length === 0) {
    return { error: 'Enter your current password.', status: 400 };
  }

  const client = createClient(url, anon, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { error } = await client.auth.signInWithPassword({
    email,
    password: currentPassword,
  });
  if (error) {
    // Do not reveal whether the email or the password was the failing part.
    return { error: 'Current password is incorrect.', status: 403 };
  }
  return { client };
}

export async function POST(req: NextRequest) {
  try {
    const supabaseAdmin = serviceClient();
    if (!supabaseAdmin) return json({ error: 'Server database configuration missing' }, 500);

    const body = await req.json().catch(() => ({}));
    const { token, action } = body as { token?: string; action?: string };
    if (!token) return json({ error: 'Unauthorized' }, 401);

    const authResult = await verifyAdminAndTenant(supabaseAdmin, token, {
      permission: 'account:security',
    });
    if (authResult.error || !authResult.auth) {
      return json({ error: authResult.error }, authResult.status);
    }
    const auth = authResult.auth;
    const email = auth.user.email?.trim();
    if (!email) return json({ error: 'This account has no email address.' }, 400);

    try {
      await profileUpdateLimiter.check(5, `account:security:${auth.user.id}`);
    } catch {
      return json({ error: 'Too many account-security attempts. Please wait a minute.' }, 429);
    }

    const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
    const userAgent = req.headers.get('user-agent') || undefined;

    if (action === 'sync_email') {
      // Called after returning from Supabase's confirmation link. Auth is
      // authoritative; this only mirrors the already-confirmed contact value.
      const { error } = await supabaseAdmin
        .from('admin_profiles')
        .update({ email, updated_at: new Date().toISOString() })
        .eq('id', auth.user.id);
      if (error) return internalApiError('admin/account sync_email', error);
      return json({ success: true, email });
    }

    if (action === 'change_password') {
      const passwordCheck = validateNewPassword(body.newPassword);
      if (!passwordCheck.ok) return json({ error: passwordCheck.error }, 400);
      if (body.newPassword === body.currentPassword) {
        return json({ error: 'Choose a new password that is different from the current one.' }, 400);
      }

      const reauth = await reauthenticate(email, body.currentPassword);
      if (!reauth.client) return json({ error: reauth.error }, reauth.status || 403);

      const { error } = await reauth.client.auth.updateUser({
        password: body.newPassword,
      });
      if (error) {
        console.warn('[admin/account] password update refused:', error.message);
        return json({ error: 'Could not change the password. Please try again.' }, 400);
      }

      await logAudit(supabaseAdmin, {
        adminId: auth.user.id,
        tenantId: auth.tenantId,
        action: 'account_password_changed',
        entityType: 'admin_profile',
        entityId: auth.user.id,
        ipAddress: ip,
        userAgent,
      });

      return json({
        success: true,
        message: 'Password changed. Other sessions may remain signed in until they are revoked.',
      });
    }

    if (action === 'change_email') {
      const newEmail = normalizeAccountEmail(body.newEmail);
      if (!newEmail) return json({ error: 'Enter a valid email address.' }, 400);
      if (newEmail.toLowerCase() === email.toLowerCase()) {
        return json({ error: 'That is already your sign-in email.' }, 400);
      }

      const reauth = await reauthenticate(email, body.currentPassword);
      if (!reauth.client) return json({ error: reauth.error }, reauth.status || 403);

      const redirectTo = `${resolveAppOrigin(req.url)}/auth/accept-invite?flow=email-change`;
      const { error } = await reauth.client.auth.updateUser(
        { email: newEmail },
        { emailRedirectTo: redirectTo }
      );
      if (error) {
        console.warn('[admin/account] email change refused:', error.message);
        return json({ error: 'Could not start the email change. Please try again.' }, 400);
      }

      await logAudit(supabaseAdmin, {
        adminId: auth.user.id,
        tenantId: auth.tenantId,
        action: 'account_email_change_requested',
        entityType: 'admin_profile',
        entityId: auth.user.id,
        oldData: { email },
        newData: { email: newEmail },
        ipAddress: ip,
        userAgent,
      });

      return json({
        success: true,
        message:
          'Confirmation sent. Follow the link in the email to finish changing your sign-in address.',
      });
    }

    return json({ error: 'Unsupported account action' }, 400);
  } catch (err) {
    return internalApiError('admin/account', err);
  }
}