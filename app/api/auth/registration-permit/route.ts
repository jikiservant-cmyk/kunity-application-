import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { checkMutationTransport, csrfFailure } from '@/lib/csrf';
import { resolveJoinCodeToOrg } from '@/lib/join-code-lookup';
import { registrationPermitLimiter } from '@/lib/rate-limit';

/**
 * Exchanges a valid SACCO join link for a short-lived, single-use signup permit
 * bound to the applicant's email address.
 *
 * The browser then passes the permit to Supabase Auth as metadata. The Auth
 * trigger (migration 49) derives the tenant from the permit and ignores the
 * client-writable tenant_id. Direct auth.signUp() calls without a permit cannot
 * create a Kunity membership.
 */
export async function POST(req: NextRequest) {
  const transport = checkMutationTransport(req);
  if (!transport.ok) return csrfFailure(transport);

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || '';
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!supabaseUrl || !serviceKey) {
    return NextResponse.json({ error: 'Server configuration missing' }, { status: 500 });
  }

  const clientIp = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
  try {
    await registrationPermitLimiter.check(10, `registration-permit:${clientIp}`);
  } catch {
    return NextResponse.json(
      { error: 'Too many registration attempts from this network. Please try again later.' },
      { status: 429 }
    );
  }

  const body = await req.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (email.length > 320 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return NextResponse.json({ error: 'Enter a valid email address.' }, { status: 400 });
  }

  const supabaseAdmin = createClient(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const resolution = await resolveJoinCodeToOrg(supabaseAdmin, body.joinCode);
  if (resolution.status === 'invalid') {
    return NextResponse.json({ error: 'This join link is not valid.' }, { status: 400 });
  }
  if (resolution.status === 'not_found') {
    return NextResponse.json({ error: 'This join link is invalid or no longer active.' }, { status: 404 });
  }
  if (resolution.status === 'error') {
    console.error('[registration-permit] join-code lookup failed:', resolution.message);
    return NextResponse.json({ error: 'Could not verify this join link. Please try again.' }, { status: 500 });
  }
  if (!resolution.org.is_active) {
    return NextResponse.json({ error: 'This SACCO is not accepting registrations.' }, { status: 403 });
  }

  const { data, error } = await supabaseAdmin
    .schema('kunity')
    .rpc('issue_registration_permit', {
      p_organization_id: resolution.org.id,
      p_email: email,
      p_ttl_seconds: 900,
    });

  if (error) {
    console.error('[registration-permit] could not issue permit:', error.message);
    return NextResponse.json({ error: 'Could not start registration. Please try again.' }, { status: 500 });
  }

  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.token || !row?.expires_at) {
    console.error('[registration-permit] issue RPC returned no permit');
    return NextResponse.json({ error: 'Could not start registration. Please try again.' }, { status: 500 });
  }

  return NextResponse.json(
    { registrationToken: row.token, expiresAt: row.expires_at },
    { headers: { 'Cache-Control': 'no-store, max-age=0' } }
  );
}