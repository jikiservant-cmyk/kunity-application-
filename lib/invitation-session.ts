export const INVITATION_SESSION_WARNING =
  'Your password was set, but we could not confirm that every existing session was revoked. Contact your administrator before using another device.';

export const INVITATION_SIGN_IN_WARNING =
  'Your password was set, but signing in with it failed. Use Go to sign in and contact your administrator if this repeats.';

export type InvitationSessionAuth = {
  signInWithPassword(credentials: {
    email: string;
    password: string;
  }): Promise<{
    data: { session: { access_token?: string } | null };
    error: unknown;
  }>;
  signOut(options: { scope: 'local' }): Promise<{ error: unknown }>;
  admin: {
    signOut(jwt: string, scope: 'others'): Promise<{ error: unknown }>;
  };
};

export type FreshInvitationSessionResult = {
  signedIn: boolean;
  previousSessionsRevoked: boolean;
  error: string | null;
};

async function clearLocalInvitationSession(auth: InvitationSessionAuth) {
  try {
    // Local sign-out removes this browser's stored session even if the network
    // request fails. It does not claim to revoke sessions in other browsers.
    await auth.signOut({ scope: 'local' });
  } catch {
    // The original sign-in/revocation error is more useful to the user.
  }
}

/**
 * Replace an invitation session with a fresh password-backed session.
 *
 * The completion API normally performs a global logout. If that cleanup failed,
 * `previousSessionsRevoked` is false and we also revoke every session other
 * than the newly signed-in one. This catches a copied implicit link whose two
 * browsers shared the same original Auth session.
 *
 * A successful `others` logout revokes Auth sessions/refresh tokens; it does
 * NOT instantly invalidate already-issued JWTs at APIs that only verify their
 * signature and expiry. Callers must not describe it as immediate JWT revocation.
 */
export async function establishFreshInvitationSession(
  auth: InvitationSessionAuth,
  email: string,
  password: string,
  options: { previousSessionsRevoked?: boolean } = {}
): Promise<FreshInvitationSessionResult> {
  let signInError: unknown = null;
  let accessToken = '';
  try {
    const result = await auth.signInWithPassword({ email, password });
    signInError = result.error;
    accessToken = result.data?.session?.access_token || '';
  } catch (error) {
    signInError = error;
  }

  if (signInError || !accessToken) {
    await clearLocalInvitationSession(auth);
    return {
      signedIn: false,
      previousSessionsRevoked: false,
      error: INVITATION_SIGN_IN_WARNING,
    };
  }

  if (options.previousSessionsRevoked) {
    return { signedIn: true, previousSessionsRevoked: true, error: null };
  }

  let revocationError: unknown = null;
  try {
    // Unlike GoTrueClient.signOut(), this lower-level method does not suppress
    // 401/403 responses. A null error therefore means Auth accepted the logout.
    const result = await auth.admin.signOut(accessToken, 'others');
    revocationError = result.error;
  } catch (error) {
    revocationError = error;
  }

  if (revocationError) {
    await clearLocalInvitationSession(auth);
    return {
      signedIn: true,
      previousSessionsRevoked: false,
      error: INVITATION_SESSION_WARNING,
    };
  }

  return { signedIn: true, previousSessionsRevoked: true, error: null };
}
