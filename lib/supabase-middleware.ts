import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { isStaffRole, landingPathForRole } from "./admin-roles";

export async function updateSession(request: NextRequest) {
  let supabaseResponse = NextResponse.next({
    request,
  });

  const isLocalhost = request.nextUrl.hostname === 'localhost' || request.nextUrl.hostname === '127.0.0.1';

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || 'https://demo-placeholder.supabase.co',
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || 'placeholder-key',
    {
      cookieOptions: {
        sameSite: 'lax',
        secure: !isLocalhost
      },
      cookies: {
        getAll() {
          const allCookies = request.cookies.getAll();
          const uniqueMap = new Map();
          allCookies.forEach(cookie => {
            uniqueMap.set(cookie.name, cookie);
          });
          return Array.from(uniqueMap.values());
        },
        setAll(cookiesToSet) {
          const uniqueMap = new Map();
          cookiesToSet.forEach(cookie => {
            uniqueMap.set(cookie.name, cookie);
          });
          const uniqueCookies = Array.from(uniqueMap.values()) as typeof cookiesToSet;

          uniqueCookies.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          );
          supabaseResponse = NextResponse.next({
            request,
          });
          uniqueCookies.forEach(({ name, value, options }) => {
            const cookieOpts: any = {
              ...options,
              sameSite: 'lax',
              secure: !isLocalhost,
              // Keep the login across browser restarts / PWA relaunches until
              // the member logs out — same 30-day life as the browser client.
              maxAge: 60 * 60 * 24 * 30,
            };
            // DO NOT SET `partitioned` HERE.
            //
            // This used to add Partitioned on every non-localhost response. A
            // partitioned cookie is stored by the browser in a PER-TOP-LEVEL-SITE
            // jar, and `document.cookie` cannot read it. The browser client in
            // lib/supabase.ts never sets Partitioned, so the two writers disagreed:
            //
            //   * the middleware wrote sb-* cookies into the partitioned jar;
            //   * the browser client could not see them, so
            //     supabase.auth.getSession() returned null on /member;
            //   * the dashboard showed "Your session has expired";
            //   * signing in again re-created the same unreadable cookie, so the
            //     error repeated forever, on every fresh login.
            //
            // A partitioned and an unpartitioned cookie of the same name are
            // distinct cookies, so they did not overwrite each other either.
            // Both writers must use identical attributes; lib/supabase.ts sets
            // sameSite/secure and nothing else, so neither do we.
            supabaseResponse.cookies.set(name, value, cookieOpts);
          });
        },
      },
    }
  );

  // refreshing the auth token
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError) {
    if (!authError.message?.includes('Auth session missing!')) {
      console.warn("[Middleware] Auth token check warning:", authError.message);
    }

    // SESSION PERSISTENCE (2026-10-22): wipe the login cookies ONLY when
    // Supabase definitively rejects the session — a refresh-token rejection,
    // or an access-token 401 (which only surfaces after a failed refresh
    // attempt). A transient 400 ("Auth session missing!" while cookies are
    // still settling, a mid-rotation race) must NEVER delete a live session:
    // together with the duplicate partitioned cookie copies the browser
    // client used to write, that was the logout-on-every-refresh bug.
    const refreshTokenRejected =
      /refresh token/i.test(authError.message || '') || authError.status === 401;
    if (refreshTokenRejected && !request.nextUrl.pathname.startsWith('/auth')) {
      if (!request.nextUrl.pathname.startsWith('/auth')) {
        const url = request.nextUrl.clone();
        url.pathname = '/auth';
        const redirectResponse = NextResponse.redirect(url);
        request.cookies.getAll().forEach(cookie => {
          if (cookie.name.startsWith('sb-')) {
            const cookieOpts: any = {
              path: '/',
              maxAge: 0,
              sameSite: 'lax',
              secure: !isLocalhost
            };
            redirectResponse.cookies.set(cookie.name, '', cookieOpts);
            // Also clear the partitioned duplicate left behind by the old
            // writer. Expiring needs the Partitioned attribute to match, or the
            // browser treats it as a different cookie and leaves the stale copy
            // in place — which is the jam an affected member is stuck in.
            if (!isLocalhost) {
              redirectResponse.cookies.set(cookie.name, '', {
                ...cookieOpts,
                partitioned: true,
              });
            }
          }
        });
        return redirectResponse;
      }
    }
  }

  // Route protection logic
  const isAuthPage = request.nextUrl.pathname.startsWith('/auth');
  const isAdminPage = request.nextUrl.pathname.startsWith('/admin');
  const isMemberPage = request.nextUrl.pathname.startsWith('/member');

  // If there's no user, redirect to login for protected routes
  if (!user && (isAdminPage || isMemberPage)) {
    const url = request.nextUrl.clone();
    url.pathname = '/auth';
    return NextResponse.redirect(url);
  }

  // If user exists, fetch their authoritative role strictly from public.admin_profiles table
  if (user) {
    let role: string | null = null;
    let isActive = true;
    let passwordSetupPending = false;
    const isInviteAcceptance = request.nextUrl.pathname.startsWith('/auth/accept-invite');

    // Authoritative check: Query database using service role key, never trust client-writable user_metadata
    try {
      const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
      const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;

      if (serviceKey && supabaseUrl) {
        const adminSupabase = createServerClient(
          supabaseUrl,
          serviceKey,
          {
            cookies: {
              getAll() {
                return [];
              },
              setAll() {
                // Do nothing
              }
            }
          }
        );
        type AuthoritativeProfile = {
          role: string | null;
          is_active?: boolean | null;
          invited_by?: string | null;
          invited_at?: string | null;
          password_initialized_at?: string | null;
        };
        const activeQuery = await adminSupabase
          .schema('public')
          .from('admin_profiles')
          .select('role, is_active, invited_by, invited_at, password_initialized_at')
          .eq('id', user.id)
          .maybeSingle();
        let profile = activeQuery.data as AuthoritativeProfile | null;
        let profileError = activeQuery.error;

        // Rolling-deploy compatibility with the pre-migration-51 schema.
        if (profileError?.code === '42703') {
          const legacy = await adminSupabase
            .schema('public')
            .from('admin_profiles')
            .select('role')
            .eq('id', user.id)
            .maybeSingle();
          profile = legacy.data as AuthoritativeProfile | null;
          profileError = legacy.error;
        }

        if (profileError) {
          console.warn('[Middleware] Authoritative profile lookup failed:', profileError.message);
        } else {
          role = profile?.role || null;
          isActive = profile?.is_active !== false;
          passwordSetupPending =
            !!profile?.invited_at &&
            !profile?.password_initialized_at;
        }
      }
    } catch (e) {
      console.warn("[Middleware] Could not fetch authoritative role:", e);
    }

    role = role || 'member';
    const isStaff = isStaffRole(role);
    const isMember = role === 'member' || !isStaff;

    // A deactivated staff member keeps a valid Auth session (so they can be
    // shown a useful message and sign out), but no workspace access.
    if (!isActive) {
      if (isAdminPage || isMemberPage) {
        const url = request.nextUrl.clone();
        url.pathname = '/auth';
        url.search = '?inactive=1';
        return NextResponse.redirect(url);
      }
      if (isAuthPage) {
        if (isInviteAcceptance || request.nextUrl.searchParams.get('inactive') === '1') {
          return supabaseResponse;
        }
        const url = request.nextUrl.clone();
        url.pathname = '/auth';
        url.search = '?inactive=1';
        return NextResponse.redirect(url);
      }
    }

    // A redeemed setup link must not become a passwordless staff session.
    // Keep the person on the one-time password page until it is completed.
    if (passwordSetupPending && !isInviteAcceptance && (isAuthPage || isAdminPage || isMemberPage)) {
      const url = request.nextUrl.clone();
      url.pathname = '/auth/accept-invite';
      url.search = '';
      return NextResponse.redirect(url);
    }

    if (isAuthPage) {
      // Invite acceptance must remain reachable with the temporary invited
      // session: that is where the person sets their first password.
      if (isInviteAcceptance) return supabaseResponse;

      // Don't let logged-in users see the auth page
      const url = request.nextUrl.clone();
      url.pathname = landingPathForRole(role);
      return NextResponse.redirect(url);
    }

    if (isAdminPage || isMemberPage) {
      // Every staff role may enter /admin; individual APIs enforce what the
      // role may read or do inside it.
      if (isAdminPage && !isStaff) {
        const url = request.nextUrl.clone();
        url.pathname = isMember ? '/member' : '/auth';
        return NextResponse.redirect(url);
      }

      // Staff do not also have a member workspace.
      if (isMemberPage && isStaff) {
        const url = request.nextUrl.clone();
        url.pathname = '/admin';
        return NextResponse.redirect(url);
      }
    }
  }

  return supabaseResponse;
}
