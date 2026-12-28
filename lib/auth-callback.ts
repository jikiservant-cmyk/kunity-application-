// New staff links carry Supabase's one-time token hash to our own acceptance
// page. Older admin-generated action links may instead return implicit tokens
// or a PKCE code. Read every form before the browser Auth client sees it, then
// redeem it explicitly on the invitation page.

export type AuthCallbackKind = 'none' | 'implicit' | 'pkce' | 'token_hash' | 'error';

export type AuthCallback = {
  kind: AuthCallbackKind;
  accessToken: string;
  refreshToken: string;
  code: string;
  flowId: string | null;
  tokenHash: string;
  type: string;
};

export type AuthCallbackSession = {
  access_token?: string;
  user?: unknown;
  [key: string]: unknown;
};

export type AuthCallbackAuth = {
  setSession(session: { access_token: string; refresh_token: string }): Promise<{
    data: { session: AuthCallbackSession | null };
    error: unknown;
  }>;
  exchangeCodeForSession(
    code: string,
    options?: { flowId?: string }
  ): Promise<{
    data: { session: AuthCallbackSession | null };
    error: unknown;
  }>;
  verifyOtp(params: { token_hash: string; type: string }): Promise<{
    data: { session: AuthCallbackSession | null };
    error: unknown;
  }>;
};

const AUTH_CALLBACK_QUERY_PARAMS = [
  'access_token',
  'refresh_token',
  'expires_in',
  'expires_at',
  'token_type',
  'provider_token',
  'provider_refresh_token',
  'token_hash',
  'type',
  'code',
  'sb_flow_id',
  'error',
  'error_description',
  'error_code',
];

/**
 * Parse the supported Supabase callback forms. Query parameters take precedence
 * over fragment parameters, matching Supabase's own URL parser. A callback is kept
 * distinct from an ordinary page visit so an old session cannot accidentally
 * be used when a new invitation link is malformed or expired.
 */
export function readAuthCallback(href: string): AuthCallback {
  const url = new URL(href);
  const params = new URLSearchParams(url.hash.replace(/^#/, ''));
  url.searchParams.forEach((value, key) => params.set(key, value));

  const accessToken = params.get('access_token') || '';
  const refreshToken = params.get('refresh_token') || '';
  const code = params.get('code') || '';
  const tokenHash = params.get('token_hash') || '';
  const type = params.get('type') || '';
  const hasError = Boolean(
    params.get('error') || params.get('error_description') || params.get('error_code')
  );
  const hasImplicitTokens = Boolean(
    accessToken ||
      refreshToken ||
      params.get('expires_in') ||
      params.get('token_type') ||
      params.get('provider_token') ||
      params.get('provider_refresh_token') ||
      (type && !code && !tokenHash)
  );

  return {
    kind: hasError
      ? 'error'
      : hasImplicitTokens
        ? 'implicit'
        : code
          ? 'pkce'
          : tokenHash
            ? 'token_hash'
            : 'none',
    accessToken,
    refreshToken,
    code,
    flowId: params.get('sb_flow_id'),
    tokenHash,
    type,
  };
}

/**
 * Return a URL without bearer tokens or a one-time auth code. The caller uses
 * replaceState, so the credentials do not remain in browser history either.
 */
export function withoutAuthCallback(href: string): string {
  const url = new URL(href);
  for (const key of AUTH_CALLBACK_QUERY_PARAMS) url.searchParams.delete(key);
  url.hash = '';
  return `${url.pathname}${url.search}`;
}

function asError(error: unknown, fallback: string): Error {
  if (error instanceof Error) return error;
  if (typeof error === 'object' && error && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message) return new Error(message);
  }
  return new Error(fallback);
}

/** Redeem a parsed callback and return the session saved by Supabase Auth. */
export async function redeemAuthCallback(
  auth: AuthCallbackAuth,
  callback: AuthCallback
): Promise<AuthCallbackSession> {
  const invalidLink = 'This secure link is invalid or has expired. Ask your administrator for a new one.';

  if (callback.kind === 'error') throw new Error(invalidLink);

  if (callback.kind === 'token_hash') {
    if (
      !callback.tokenHash ||
      (callback.type !== 'invite' && callback.type !== 'magiclink')
    ) {
      throw new Error(invalidLink);
    }
    const { data, error } = await auth.verifyOtp({
      token_hash: callback.tokenHash,
      type: callback.type,
    });
    if (error) throw asError(error, invalidLink);
    if (!data.session) throw new Error(invalidLink);
    return data.session;
  }

  if (callback.kind === 'implicit') {
    if (!callback.accessToken || !callback.refreshToken) {
      throw new Error(invalidLink);
    }
    const { data, error } = await auth.setSession({
      access_token: callback.accessToken,
      refresh_token: callback.refreshToken,
    });
    if (error) throw asError(error, invalidLink);
    if (!data.session) throw new Error(invalidLink);
    return data.session;
  }

  if (callback.kind === 'pkce') {
    if (!callback.code) throw new Error(invalidLink);
    const { data, error } = await auth.exchangeCodeForSession(
      callback.code,
      callback.flowId ? { flowId: callback.flowId } : undefined
    );
    if (error) throw asError(error, invalidLink);
    if (!data.session) throw new Error(invalidLink);
    return data.session;
  }

  throw new Error('No authentication callback was found.');
}
