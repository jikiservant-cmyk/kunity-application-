'use client';

/**
 * Browser helper for cookie-authenticated mutations.
 *
 * The token is fetched from a same-origin, no-store endpoint. Cross-origin
 * JavaScript cannot read that response (SOP/CORS), and a custom request header
 * forces a preflight for any cross-origin caller.
 */

let cachedToken: string | null = null;
let inFlight: Promise<string> | null = null;

async function requestToken(): Promise<string> {
  const res = await fetch('/api/security/csrf', {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { Accept: 'application/json' },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.csrfToken || typeof body.csrfToken !== 'string') {
    throw new Error(body?.error || 'Could not start a secure request. Please refresh and try again.');
  }
  const token = body.csrfToken as string;
  cachedToken = token;
  return token;
}

export async function getCsrfToken(forceRefresh = false): Promise<string> {
  if (forceRefresh) {
    cachedToken = null;
    inFlight = null;
  }
  if (cachedToken) return cachedToken;
  if (!inFlight) {
    inFlight = requestToken().finally(() => { inFlight = null; });
  }
  return inFlight;
}

/**
 * Adds the CSRF header and retries once if the server rotated the token (for
 * example after a fresh sign-in in another tab). A 403 CSRF response happens
 * before the route touches money, so this retry cannot duplicate a movement.
 */
export async function csrfFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const send = async (token: string) => {
    const headers = new Headers(init.headers);
    headers.set('X-CSRF-Token', token);
    if (!headers.has('Accept')) headers.set('Accept', 'application/json');
    return fetch(input, { ...init, headers, credentials: 'same-origin' });
  };

  let res = await send(await getCsrfToken());
  if (res.status !== 403) return res;

  const body = await res.clone().json().catch(() => null);
  if (body?.code !== 'CSRF_TOKEN_INVALID') return res;

  res = await send(await getCsrfToken(true));
  return res;
}