import crypto from 'node:crypto';
import { decryptSecret, DecryptError, SecretsKeyError } from './tenant-credentials.ts';

/**
 * Tenant-aware NaJiki webhook verification.
 *
 * WHY THIS EXISTS
 *
 *   Until now the webhook was verified with exactly ONE secret: the application
 *   wide NAJIKI_WEBHOOK_SECRET (falling back to NAJIKI_API_KEY). That single
 *   secret is shared by every SACCO, so a signer holding it could produce a
 *   notification naming ANY SACCO's payout, and `settle_payout_from_notification`
 *   resolves by a GLOBAL payout id with no organization filter. One leaked
 *   application secret therefore let an attacker mark any SACCO's payout paid.
 *
 *   NaJiki sends `tenantId` and `tenantCode` on BOTH notification shapes
 *   (collections and payouts), and when a tenant has its own secret NaJiki signs
 *   with ONLY that one (`signing.source === 'tenant'`, `fallbacks: []`). So the
 *   body names the tenant, and the correct check is: try that tenant's secret
 *   first, then the application secret.
 *
 * THE RULE THAT MUST NOT BREAK
 *
 *   Today every tenant has `webhook_secret_encrypted = NULL` and NaJiki signs
 *   with the application secret. The application-secret candidate is therefore
 *   LOAD-BEARING and must keep working exactly as before — if it stopped, every
 *   SACCO would go to 401 and, because NaJiki's payout fallback list is empty
 *   for a tenant-signed delivery, that SACCO would silently stop receiving
 *   payout notifications (`failed_exhausted`).
 *
 *   That is also why a tenant secret that cannot be DECRYPTED is skipped with a
 *   warning rather than failing the request: a rotated KUNITY_SECRETS_KEY must
 *   not be able to take the whole webhook down. We degrade to the application
 *   secret, which is exactly the pre-existing behaviour.
 */

/** NaJiki rejects signatures older than this; so do we. */
export const NAJIKI_MAX_SKEW_MS = 5 * 60 * 1000;

export type VerifiedWith = 'tenant' | 'application' | 'none';

export interface WebhookVerificationResult {
  ok: boolean;
  verifiedWith: VerifiedWith;
  /** The tenant the body claimed, when it carried one. */
  tenantCode: string | null;
  detail: string;
  warnings: string[];
}

export interface VerifyOptions {
  rawBody: string;
  signatureHeader: string | null;
  timestampHeader: string | null;
  /** Parsed JSON body. Only used to read the claimed tenant. */
  body?: unknown;
  /**
   * A Supabase client used to read `public.tenants.webhook_secret_encrypted`.
   * When omitted the tenant candidate is simply not attempted, which reduces to
   * the previous application-secret-only behaviour.
   */
  db?: any;
  /** Injected for tests. Defaults to Date.now(). */
  now?: number;
  /** Injected for tests. Defaults to the environment. */
  applicationSecret?: string | null;
  /** Injected for tests. Defaults to process.env.KUNITY_SECRETS_KEY. */
  secretsKey?: string | null;
}

/**
 * Pull the tenant identity out of a NaJiki notification.
 *
 * Both shapes carry it:
 *   collection: tenantId, tenantCode
 *   payout:     tenantId, tenantCode  (via enqueuePayoutNotificationUnsafe)
 * NaJiki sometimes nests the payload under `data`, so both levels are checked.
 */
export function extractClaimedTenant(body: unknown): { tenantCode: string | null; tenantId: string | null } {
  const read = (v: unknown): string | null => {
    if (typeof v !== 'string') return null;
    const t = v.trim();
    return t ? t : null;
  };

  const root = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const nested = (root.data && typeof root.data === 'object' ? root.data : {}) as Record<string, unknown>;

  return {
    tenantCode: read(nested.tenantCode) ?? read(root.tenantCode),
    tenantId: read(nested.tenantId) ?? read(root.tenantId),
  };
}

/** Parse `t=<ms>,v=<hex>`. Returns null when the header is not that exact shape. */
function parseSignatureHeader(header: string | null): { signedAt: number; hex: string } | null {
  if (!header) return null;
  const match = /^t=(\d+),v=([0-9a-f]+)$/i.exec(header.trim());
  if (!match) return null;
  const signedAt = Number(match[1]);
  if (!Number.isFinite(signedAt)) return null;
  return { signedAt, hex: match[2].toLowerCase() };
}

/**
 * Constant-time compare of a candidate secret against the received signature.
 *
 * The hex is validated to exactly 64 lowercase hex chars BEFORE decoding:
 * `Buffer.from(x, 'hex')` silently truncates at the first invalid character, so
 * 'deadbeefzzzz' would decode to the same bytes as 'deadbeef'.
 */
function matches(secret: string, signedAt: number, rawBody: string, hex: string): boolean {
  if (!freshHex(hex)) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${signedAt}.${rawBody}`).digest('hex');
  const received = Buffer.from(hex, 'hex');
  const want = Buffer.from(expected, 'hex');
  return received.length === want.length && crypto.timingSafeEqual(received, want);
}

function freshHex(hex: string): boolean {
  return /^[0-9a-f]{64}$/.test(hex);
}

/**
 * Resolve a tenant's own webhook secret, if it has one.
 *
 * Returns null on every failure — no db, no row, no column value, no
 * KUNITY_SECRETS_KEY, undecryptable. The caller then simply does not offer that
 * candidate, so behaviour falls back to the application secret.
 */
async function resolveTenantWebhookSecret(
  db: any,
  tenantCode: string | null,
  tenantId: string | null,
  secretsKey: string | null | undefined,
  warnings: string[]
): Promise<string | null> {
  if (!db) return null;
  if (!tenantCode && !tenantId) return null;

  // EVERYTHING that touches the client is inside the try, including building the
  // query. An earlier version built the chain outside it, so a client whose
  // builder lacks `.limit()` threw out of this function and took the whole
  // webhook down — a webhook that cannot parse its own tenant lookup must still
  // verify with the application secret, which is the pre-existing behaviour.
  //
  // `public.tenants.id` is TEXT in the live schema and holds both UUIDs and
  // human codes ("BHL hospital"), so neither value is ever cast to uuid here.
  let row: any = null;
  try {
    let query = db
      .schema('public')
      .from('tenants')
      .select('code, webhook_secret_encrypted');

    if (typeof query.limit === 'function') query = query.limit(1);
    query = tenantCode ? query.eq('code', tenantCode) : query.eq('id', tenantId);

    const { data, error } = await query.maybeSingle();
    if (error) {
      warnings.push(`webhook tenant lookup failed (${error.message}); using the application secret`);
      return null;
    }
    row = data;
  } catch (e) {
    warnings.push(
      `webhook tenant lookup threw (${e instanceof Error ? e.message : String(e)}); using the application secret`
    );
    return null;
  }

  if (!row) return null;
  const stored = row.webhook_secret_encrypted;
  if (!stored) return null;

  try {
    const secret = decryptSecret(stored, secretsKey ?? undefined).trim();
    if (!secret) {
      warnings.push(`tenant ${row.code} webhook secret decrypted to an empty string; using the application secret`);
      return null;
    }
    return secret;
  } catch (e) {
    // A rotated KUNITY_SECRETS_KEY must not disable the webhook entirely.
    const kind = e instanceof SecretsKeyError ? 'KUNITY_SECRETS_KEY unusable' : e instanceof DecryptError ? 'decrypt failed' : 'error';
    warnings.push(
      `tenant ${row.code} webhook secret could not be read (${kind}: ${e instanceof Error ? e.message : String(e)}); ` +
        'using the application secret'
    );
    return null;
  }
}

/**
 * Verify one NaJiki notification.
 *
 * Order of candidates is fixed and deliberate:
 *   1. the claimed tenant's own secret (when the tenant has one)
 *   2. the application secret
 *
 * Trying both is the whole verification, because NaJiki signs with exactly one.
 * We never accept a signature that verifies against nothing, and we never
 * accept a body that carries no tenant at all as "tenant-verified".
 */
export async function verifyNajikiWebhook(options: VerifyOptions): Promise<WebhookVerificationResult> {
  const warnings: string[] = [];
  const now = options.now ?? Date.now();

  const fail = (detail: string, tenantCode: string | null = null): WebhookVerificationResult => ({
    ok: false,
    verifiedWith: 'none',
    tenantCode,
    detail,
    warnings,
  });

  const parsed = parseSignatureHeader(options.signatureHeader);
  if (!parsed) return fail('Signature header is not t=<digits>,v=<hex>');

  if (!options.timestampHeader) return fail('Missing X-Najiki-Timestamp header');
  if (String(parsed.signedAt) !== options.timestampHeader.trim()) {
    return fail('Signature timestamp does not match the timestamp header');
  }
  if (Math.abs(now - parsed.signedAt) > NAJIKI_MAX_SKEW_MS) {
    return fail('Stale or future timestamp');
  }
  if (!freshHex(parsed.hex)) {
    return fail('Signature is not a 64-character hex HMAC-SHA256');
  }

  const { tenantCode, tenantId } = extractClaimedTenant(options.body);

  // A documented placeholder that was copied out of .env.example is not a
  // secret: accepting it would make every deployment that forgot to set the
  // real one trivially forgeable.
  const PLACEHOLDERS = new Set(['your-najiki-webhook-secret-here', 'your-najiki-api-key-here', 'changeme']);

  const rawApplicationSecret = String(
    (options.applicationSecret ?? process.env.NAJIKI_WEBHOOK_SECRET ?? process.env.NAJIKI_API_KEY ?? '') || ''
  ).trim();

  if (rawApplicationSecret && PLACEHOLDERS.has(rawApplicationSecret.toLowerCase())) {
    warnings.push('The configured webhook secret is a documented placeholder and will not be used.');
  }

  const applicationSecret = PLACEHOLDERS.has(rawApplicationSecret.toLowerCase()) ? '' : rawApplicationSecret;

  // 1. The tenant's own secret.
  if (tenantCode || tenantId) {
    const tenantSecret = await resolveTenantWebhookSecret(
      options.db,
      tenantCode,
      tenantId,
      options.secretsKey,
      warnings
    );
    if (tenantSecret && matches(tenantSecret, parsed.signedAt, options.rawBody, parsed.hex)) {
      return { ok: true, verifiedWith: 'tenant', tenantCode, detail: 'verified with the tenant secret', warnings };
    }
  }

  // 2. The application secret — load-bearing today, see the header comment.
  if (applicationSecret && matches(applicationSecret, parsed.signedAt, options.rawBody, parsed.hex)) {
    return {
      ok: true,
      verifiedWith: 'application',
      tenantCode,
      detail: 'verified with the application secret',
      warnings,
    };
  }

  return fail(
    applicationSecret
      ? 'Signature did not verify against the tenant secret or the application secret'
      : 'No webhook secret is configured; refusing to accept an unverified notification'
  );
}
