import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { apiLimiter } from '@/lib/rate-limit';
import { internalApiError } from '@/lib/api-error';
import { isStaffRole, landingPathForRole } from '@/lib/admin-roles';

// Lightweight post-login destination lookup.
//
// The browser must not read public.admin_profiles directly: the production
// lockdown grants it no table privileges. It sends its verified Auth token here
// instead, and this route returns only the caller's own routing/access state.
// Authorization is still re-checked by middleware and every admin API.

function json(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

export async function POST(req: NextRequest) {
  try {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || '';
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
    if (!url || !serviceKey) {
      return json({ error: 'Server database configuration missing' }, 500);
    }

    const body = await req.json().catch(() => ({}));
    const token = typeof body.token === 'string' ? body.token : '';
    if (!token) return json({ error: 'Unauthorized' }, 401);

    const supabaseAdmin = createClient(url, serviceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
    if (authError || !user) {
      return json({ error: 'Unauthorized: Invalid or expired session token' }, 401);
    }

    try {
      await apiLimiter.check(60, `auth:workspace:${user.id}`);
    } catch {
      return json({ error: 'Too many requests. Please wait a moment.' }, 429);
    }

    type Profile = {
      role: string | null;
      is_active?: boolean | null;
      invited_by?: string | null;
      invited_at?: string | null;
      password_initialized_at?: string | null;
    };
    const activeQuery = await supabaseAdmin
      .from('admin_profiles')
      .select('role, is_active, invited_by, invited_at, password_initialized_at')
      .eq('id', user.id)
      .maybeSingle();

    let profile = activeQuery.data as Profile | null;
    let profileError = activeQuery.error;

    // Rolling-deploy compatibility with the pre-migration-51 schema.
    if (profileError?.code === '42703') {
      const legacy = await supabaseAdmin
        .from('admin_profiles')
        .select('role')
        .eq('id', user.id)
        .maybeSingle();
      profile = legacy.data as Profile | null;
      profileError = legacy.error;
    }

    if (profileError) {
      return internalApiError('auth/workspace profile', profileError);
    }

    const role = profile?.role || 'member';
    const isActive = profile?.is_active !== false;
    const passwordSetupPending =
      !!profile?.invited_at &&
      !profile?.password_initialized_at;

    return json({
      success: true,
      role,
      isActive,
      passwordSetupPending,
      isStaff: isStaffRole(role),
      landingPath: !isActive
        ? '/auth'
        : passwordSetupPending
          ? '/auth/accept-invite'
          : landingPathForRole(role),
    });
  } catch (err) {
    return internalApiError('auth/workspace', err);
  }
}