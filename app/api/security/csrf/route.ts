import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { checkSameOriginRead, csrfFailure, csrfTokenForUser } from '@/lib/csrf';

/**
 * Issues the synchronizer token used by cookie-authenticated mutations.
 *
 * The response is same-origin and no-store. A cross-site page cannot read it:
 * there is no CORS grant, and `checkSameOriginRead` rejects Fetch Metadata that
 * says the request came from another site.
 */
export async function GET(req: NextRequest) {
  const transport = checkSameOriginRead(req);
  if (!transport.ok) return csrfFailure(transport);

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || '';
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || '';
  if (!supabaseUrl || !anonKey) {
    return NextResponse.json({ error: 'Server configuration missing' }, { status: 500 });
  }

  const cookieStore = await cookies();
  const supabase = createServerClient(supabaseUrl, anonKey, {
    cookies: {
      get(name: string) { return cookieStore.get(name)?.value; },
    },
  });

  const { data: { user }, error } = await supabase.auth.getUser();
  if (error || !user) {
    return NextResponse.json(
      { error: 'Unauthorized', code: 'AUTH_REQUIRED' },
      { status: 401, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const csrfToken = csrfTokenForUser(user);
  if (!csrfToken) {
    return NextResponse.json(
      { error: 'Request protection is not configured', code: 'CSRF_NOT_CONFIGURED' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  return NextResponse.json(
    { csrfToken },
    { headers: { 'Cache-Control': 'no-store, max-age=0', Pragma: 'no-cache' } }
  );
}