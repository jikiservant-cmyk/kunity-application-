import { createHmac, timingSafeEqual } from 'crypto';
import { NextResponse, type NextRequest } from 'next/server';

/**
 * Cookie-authenticated mutations need more than CORS.
 *
 * A cross-site HTML form can send a CORS-safelisted `text/plain` body without a
 * preflight, and production auth cookies used to be SameSite=None. The member
 * money route also parsed `req.json()` without checking Content-Type, so a
 * form-shaped body could reach a service-role withdrawal.
 *
 * This module is the server-side gate for those routes. It combines:
 *
 *   1. Fetch Metadata + Origin validation (defence in depth),
 *   2. a strict JSON Content-Type (a cross-site form cannot produce it without
 *      a preflight, which Kunity does not grant), and
 *   3. a server-issued HMAC token bound to the authenticated user's current
 *      sign-in. The token is returned only to same-origin JavaScript.
 *
 * CORS response headers are deliberately NOT treated as CSRF protection.
 */

const CSRF_HEADER = 'x-csrf-token';
const TOKEN_VERSION = 'kunity-csrf-v1';

export type CsrfUser = {
  id: string;
  last_sign_in_at?: string | null;
};

export type CsrfCheckResult =
  | { ok: true }
  | { ok: false; status: number; code: string; error: string };

function deny(code: string, error: string, status = 403): CsrfCheckResult {
  return { ok: false, status, code, error };
}

function secretMaterial(): string | null {
  const explicit = process.env.CSRF_SECRET?.trim();
  if (explicit && explicit.length >= 32) return explicit;

  // Key separation: never use the service-role key directly as an HMAC key.
  // A deployment without CSRF_SECRET still gets a stable, server-only key.
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!serviceKey) return null;
  return createHmac('sha256', 'kunity/csrf-secret/v1').update(serviceKey).digest('base64url');
}

/**
 * Stable for one sign-in, so an ordinary access-token refresh does not force a
 * new CSRF token. A new sign-in changes `last_sign_in_at` and rotates it.
 */
export function csrfTokenForUser(user: CsrfUser): string | null {
  const secret = secretMaterial();
  if (!secret || !user?.id) return null;
  const signIn = user.last_sign_in_at || 'unknown-sign-in';
  return createHmac('sha256', secret)
    .update(`${TOKEN_VERSION}|${user.id}|${signIn}`)
    .digest('base64url');
}

export function verifyCsrfToken(token: string | null, user: CsrfUser): boolean {
  const expected = csrfTokenForUser(user);
  if (!expected || !token) return false;
  const suppliedBuf = Buffer.from(token, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (suppliedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(suppliedBuf, expectedBuf);
}

function originOf(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/**
 * Explicit deployment origins plus the origin this request was actually served
 * from. The latter keeps local/preview deployments working when APP_URL is not
 * set; the CSRF token remains the primary control.
 */
export function allowedRequestOrigins(req: NextRequest): Set<string> {
  const allowed = new Set<string>();
  const add = (value: string | null | undefined) => {
    const origin = originOf(value);
    if (origin) allowed.add(origin);
  };

  add(process.env.APP_URL);
  add(process.env.APP_BASE_URL);
  add(process.env.NEXT_PUBLIC_APP_URL);
  add(process.env.NEXT_PUBLIC_SITE_URL);
  add(process.env.URL); // Netlify production URL
  add(process.env.DEPLOY_PRIME_URL); // Netlify deploy-preview URL
  add(req.nextUrl?.origin);

  const forwardedHost = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  const host = forwardedHost || req.headers.get('host');
  const proto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim()
    || req.nextUrl?.protocol?.replace(':', '')
    || 'https';
  if (host) add(`${proto}://${host}`);

  return allowed;
}

/**
 * Checks that do not need the authenticated user. Call this before doing any
 * auth/database work so a cross-site form is rejected immediately.
 */
export function checkMutationTransport(req: NextRequest): CsrfCheckResult {
  const fetchSite = (req.headers.get('sec-fetch-site') || '').toLowerCase();
  if (fetchSite === 'cross-site' || fetchSite === 'same-site') {
    return deny('CSRF_CROSS_SITE', 'Cross-site request refused');
  }
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return deny('CSRF_FETCH_METADATA', 'Unrecognised request provenance');
  }

  const origin = req.headers.get('origin');
  if (origin) {
    const normalised = originOf(origin);
    if (!normalised || !allowedRequestOrigins(req).has(normalised)) {
      return deny('CSRF_ORIGIN', 'Request origin is not allowed');
    }
  }

  const contentType = (req.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    return deny('CSRF_CONTENT_TYPE', 'Content-Type must be application/json');
  }

  return { ok: true };
}

/** Full check for a cookie-authenticated state-changing route. */
export function checkCookieMutation(req: NextRequest, user: CsrfUser): CsrfCheckResult {
  const transport = checkMutationTransport(req);
  if (!transport.ok) return transport;

  if (!secretMaterial()) {
    return deny('CSRF_NOT_CONFIGURED', 'Request protection is not configured', 500);
  }

  const token = req.headers.get(CSRF_HEADER);
  if (!verifyCsrfToken(token, user)) {
    return deny('CSRF_TOKEN_INVALID', 'A valid request token is required');
  }

  return { ok: true };
}

export function csrfFailure(result: Exclude<CsrfCheckResult, { ok: true }>): NextResponse {
  return NextResponse.json(
    { error: result.error, code: result.code },
    { status: result.status, headers: { 'Cache-Control': 'no-store' } }
  );
}

/** Fetch Metadata check for the token-issuing GET (no body to validate). */
export function checkSameOriginRead(req: NextRequest): CsrfCheckResult {
  const fetchSite = (req.headers.get('sec-fetch-site') || '').toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return deny('CSRF_CROSS_SITE', 'Cross-site request refused');
  }
  return { ok: true };
}