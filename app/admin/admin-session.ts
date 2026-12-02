'use client';

import { supabase } from '@/lib/supabase';

/**
 * One place to read the admin's session access token.
 *
 * WHY THIS EXISTS
 *
 *   AdminConsole made the same three-line call eight times:
 *
 *       const { data: { session } } = await supabase.auth.getSession();
 *       if (!session) return;            // ...or one of four other behaviours
 *
 *   Each copy then had to remember `.access_token`. Those copies drifted: five
 *   used `if (!session) return;`, one redirected to /auth, two set a toast. The
 *   duplication itself was not harmful, but it was the reason the drift went
 *   unnoticed, and it meant every new endpoint copied whichever version the
 *   author happened to scroll past.
 *
 *   This helper returns the token or null. It deliberately does NOT decide what
 *   to do when there is no session: callers differ because the UX differs
 *   (a background refresh should be silent; a button press should tell the
 *   admin their session expired; the initial page load should redirect).
 *   Silently picking one behaviour here would have changed three flows.
 *
 *   Both auth styles still exist and both are supported: most admin routes take
 *   the token in the JSON body, and the CSV export takes a Bearer header
 *   because it is a GET download.
 */
export async function getAdminAccessToken(): Promise<string | null> {
  const { data: { session } } = await supabase.auth.getSession();
  return session?.access_token ?? null;
}
