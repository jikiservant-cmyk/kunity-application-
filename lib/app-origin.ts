// Resolve the public origin used in Auth email links. Prefer explicit
// deployment configuration; fall back to the current request origin for local
// development and preview environments.
export function resolveAppOrigin(requestUrl: string): string {
  const configured =
    process.env.APP_URL?.trim() ||
    process.env.NEXT_PUBLIC_APP_URL?.trim() ||
    '';

  if (configured) {
    try {
      const url = new URL(configured);
      if (url.protocol === 'https:' || url.protocol === 'http:') {
        return url.origin;
      }
    } catch {
      // Fall through to the request origin. A placeholder such as
      // "MY_APP_URL" must not produce a broken invite link.
    }
  }

  return new URL(requestUrl).origin;
}

export function normalizeAccountEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (email.length < 3 || email.length > 254) return null;
  // Deliberately conservative: one @, no whitespace, a dotted/localhost-free
  // domain shape. Supabase remains the final validator.
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

export function validateNewPassword(value: unknown): { ok: true } | { ok: false; error: string } {
  if (typeof value !== 'string') {
    return { ok: false, error: 'Enter a new password.' };
  }
  if (value.length < 12) {
    return { ok: false, error: 'Use a password of at least 12 characters.' };
  }
  // GoTrue/bcrypt only uses the first 72 bytes. Reject rather than silently
  // accepting a password whose tail has no effect.
  if (new TextEncoder().encode(value).length > 72) {
    return { ok: false, error: 'Use a password of at most 72 bytes.' };
  }
  return { ok: true };
}