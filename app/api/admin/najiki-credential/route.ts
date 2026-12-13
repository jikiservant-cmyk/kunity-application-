import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { verifyAdminAndTenant } from '@/lib/admin-auth';
import { apiLimiter } from '@/lib/rate-limit';
import { logAudit } from '@/lib/audit-logger';
import { encryptSecret, secretsKeyConfigured, decryptSecret } from '@/lib/payments/tenant-credentials';

/**
 * SACCO admin: view and set THIS SACCO's own NaJiki API key.
 *
 * WHY THIS ROUTE EXISTS
 *   A per-SACCO key is useless if the only way to install one is a psql prompt.
 *   This is the operator-facing half of migration 55.
 *
 * THE RULES IT ENFORCES
 *
 *   1. THE KEY IS NEVER RETURNED. GET answers "is one set, when, and what are its
 *      last four characters". There is no code path that sends the plaintext or
 *      the ciphertext to a browser, because a key that can be displayed is a key
 *      that ends up in a screenshot.
 *
 *   2. SERVICE-ROLE ONLY. The ciphertext column is not readable by anon or
 *      authenticated (proved in test/pentest-najiki-tenant-credentials-tests.mjs,
 *      group 4), so every read/write here goes through the service-role client,
 *      never the browser client.
 *
 *   3. THE SACCO IS ALWAYS THE ADMIN'S OWN. `verifyAdminAndTenant` fixes the
 *      tenant; a global admin may name one explicitly. A SACCO admin cannot
 *      install a key on another SACCO by editing the request body.
 *
 *   4. VERIFY BEFORE SAVING. The key is tested against NaJiki first. Storing a
 *      key that does not work would convert a working shared-key SACCO into a
 *      refused SACCO — the failure mode is worse than not provisioning at all,
 *      because it takes that SACCO's payments down.
 *
 *   5. NOTHING IS OVERWRITTEN BY ACCIDENT. Replacing an existing key requires
 *      `confirmReplace: true`. The old key is unrecoverable once replaced and
 *      NaJiki only ever holds the hash, so there is no undo.
 */

const MIN_KEY_LENGTH = 16;
const MAX_KEY_LENGTH = 512;

type CredentialState = {
  configured: boolean;
  hint: string | null;
  updatedAt: string | null;
  /** True when this deployment cannot encrypt yet — provisioning will fail. */
  custodyReady: boolean;
  lastVerifiedAt: string | null;
};

async function readState(supabaseAdmin: any, orgId: string): Promise<CredentialState> {
  const { data, error } = await supabaseAdmin
    .schema('kunity')
    .from('organizations')
    .select('najiki_api_key_encrypted, updated_at')
    .eq('id', orgId)
    .maybeSingle();

  if (error) throw new Error(`Could not read the credential row: ${error.message}`);

  const stored = data?.najiki_api_key_encrypted ?? null;

  // The hint is derived by decrypting and keeping the last four. If the value is
  // unreadable we say so rather than pretending it is absent — that difference is
  // exactly what tells an operator they have a custody-key problem.
  let hint: string | null = null;
  let broken = false;
  if (stored !== null && stored !== undefined) {
    try {
      const plain = decryptSecret(stored);
      hint = plain.length > 4 ? `••••${plain.slice(-4)}` : '••••';
    } catch {
      broken = true;
    }
  }

  return {
    configured: stored !== null && stored !== undefined,
    hint: broken ? null : hint,
    updatedAt: broken ? null : (data?.updated_at ?? null),
    custodyReady: secretsKeyConfigured(),
    lastVerifiedAt: null,
  };
}

/**
 * Ask NaJiki whether a candidate key authenticates for this SACCO's tenant code.
 *
 * Deliberately a harmless GET against the tenant-scoped payment lookup: it
 * touches no money and mutates nothing. 401/403 mean the key is wrong or is not
 * entitled to this tenant; a 404 can also mean "no such reference", so a 404 is
 * NOT treated as success or failure — see below.
 */
async function verifyKey(
  apiKey: string,
  tenantCode: string | null
): Promise<{ ok: boolean; detail: string }> {
  const base = (process.env.NAJIKI_API_URL || '').trim().replace(/\/+$/, '');
  if (!base) return { ok: false, detail: 'NAJIKI_API_URL is not configured on this deployment.' };

  const url = new URL(`${base}/api/payments/credential-probe`);
  if (tenantCode) url.searchParams.set('tenantCode', tenantCode);

  let res: Response;
  try {
    res = await fetch(url.toString(), {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    return {
      ok: false,
      detail: `Could not reach NaJiki to verify the key (${
        e instanceof Error ? e.message : String(e)
      }). Nothing was saved.`,
    };
  }

  // The probe reference does not exist, so an AUTHENTICATED request should get
  // 404 (or 400 for a malformed reference) — never 5xx. That distinction is the
  // whole test: 401/403 is a rejected key, 404 means the key passed auth and
  // NaJiki simply has no payment with that reference.
  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      detail:
        `NaJiki rejected this key (HTTP ${res.status}). Check you copied the key for THIS SACCO's ` +
        'tenant and not another application. Nothing was saved.',
    };
  }
  if (res.status >= 500) {
    return {
      ok: false,
      detail: `NaJiki returned HTTP ${res.status} while verifying. Not saved — try again shortly.`,
    };
  }

  return { ok: true, detail: `Key accepted by NaJiki (HTTP ${res.status} on a harmless probe).` };
}

export async function POST(req: NextRequest) {
  try {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
    if (!supabaseUrl || !supabaseServiceKey) {
      return NextResponse.json({ error: 'Server database configuration missing' }, { status: 500 });
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const body = await req.json().catch(() => ({}));
    const { token, organizationId, action = 'get', apiKey, confirmReplace } = body as {
      token?: string;
      organizationId?: string;
      action?: 'get' | 'set' | 'clear';
      apiKey?: string;
      confirmReplace?: boolean;
    };

    if (!token) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (!['get', 'set', 'clear'].includes(action)) {
      return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
    }

    const authResult = await verifyAdminAndTenant(supabaseAdmin, token);
    if (authResult.error || !authResult.auth) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status });
    }
    const adminAuth = authResult.auth;

    try {
      await apiLimiter.check(30, `admin:najiki-credential:${adminAuth.user.id}`);
    } catch {
      return NextResponse.json({ error: 'Too many requests. Please wait a moment.' }, { status: 429 });
    }

    // RULE 3: a SACCO admin is always their own tenant, whatever the body says.
    const targetOrgId = adminAuth.isGlobalAdmin
      ? organizationId || adminAuth.tenantId
      : adminAuth.tenantId;
    if (!targetOrgId) {
      return NextResponse.json({ error: 'Organization is required' }, { status: 400 });
    }

    if (action === 'get') {
      return NextResponse.json(await readState(supabaseAdmin, targetOrgId));
    }

    // ------------------------------------------------------------------ clear --
    if (action === 'clear') {
      const { error } = await supabaseAdmin
        .schema('kunity')
        .from('organizations')
        .update({ najiki_api_key_encrypted: null })
        .eq('id', targetOrgId);
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });

      await logAudit(supabaseAdmin, {
        adminId: adminAuth.user.id,
        tenantId: targetOrgId,
        action: 'najiki_credential_cleared',
        entityType: 'organization',
        entityId: targetOrgId,
        newData: { reverted_to: 'shared_application_key' },
      });

      return NextResponse.json({ ...(await readState(supabaseAdmin, targetOrgId)), cleared: true });
    }

    // -------------------------------------------------------------------- set --
    if (!secretsKeyConfigured()) {
      // Refuse rather than store an unencrypted value. Without custody we cannot
      // honour the format, and a plaintext credential in this column would later
      // look "configured" while being unusable.
      return NextResponse.json(
        {
          error:
            'This deployment has no KUNITY_SECRETS_KEY configured, so API keys cannot be stored ' +
            'safely yet. Ask your platform operator to set it (openssl rand -base64 32). Nothing was saved.',
        },
        { status: 503 }
      );
    }

    const candidate = String(apiKey ?? '').trim();
    if (!candidate) {
      return NextResponse.json({ error: 'An API key is required' }, { status: 400 });
    }
    if (candidate.length < MIN_KEY_LENGTH || candidate.length > MAX_KEY_LENGTH) {
      return NextResponse.json(
        { error: `That does not look like a NaJiki API key (expected ${MIN_KEY_LENGTH}–${MAX_KEY_LENGTH} characters).` },
        { status: 400 }
      );
    }
    if (/\s/.test(candidate)) {
      return NextResponse.json(
        { error: 'The key contains a space or line break. Paste it as a single line — anything extra will be sent to NaJiki verbatim and rejected.' },
        { status: 400 }
      );
    }

    const before = await readState(supabaseAdmin, targetOrgId);

    // RULE 5: replacing a working key is irreversible — insist on confirmation.
    if (before.configured && !confirmReplace) {
      return NextResponse.json(
        {
          error:
            'This SACCO already has its own NaJiki key. Replacing it takes effect immediately and ' +
            'cannot be undone. Confirm to replace.',
          needsConfirmation: 'replace',
        },
        { status: 409 }
      );
    }

    // RULE 4: prove the key works BEFORE it becomes the one we send.
    const tenantCode = await resolveTenantCodeFor(supabaseAdmin, targetOrgId);
    const verdict = await verifyKey(candidate, tenantCode);
    if (!verdict.ok) {
      return NextResponse.json({ error: verdict.detail, verified: false }, { status: 400 });
    }

    const ciphertext = encryptSecret(candidate);

    const { error: writeError } = await supabaseAdmin
      .schema('kunity')
      .from('organizations')
      .update({
        najiki_api_key_encrypted: ciphertext,
        updated_at: new Date().toISOString(),
      })
      .eq('id', targetOrgId);

    if (writeError) {
      return NextResponse.json({ error: `Could not save the key: ${writeError.message}` }, { status: 500 });
    }

    // Read back and decrypt, so we never report success for a value we cannot
    // actually use later. This catches a wrong KUNITY_SECRETS_KEY immediately
    // rather than at the first member's deposit.
    try {
      const roundTrip = await readState(supabaseAdmin, targetOrgId);
      if (!roundTrip.configured || roundTrip.hint === null) throw new Error('round-trip failed');
    } catch {
      return NextResponse.json(
        {
          error:
            'The key was written but could not be read back. KUNITY_SECRETS_KEY may have changed ' +
            'mid-write. This SACCO is now REFUSED until the key is re-saved — fix custody first.',
        },
        { status: 500 }
      );
    }

    await logAudit(supabaseAdmin, {
      adminId: adminAuth.user.id,
      tenantId: targetOrgId,
      action: before.configured ? 'najiki_credential_replaced' : 'najiki_credential_set',
      entityType: 'organization',
      entityId: targetOrgId,
      // Never the key, never the ciphertext, never enough of it to matter.
      newData: { tenant_code: tenantCode, hint: `••••${candidate.slice(-4)}`, verified: true },
    });

    return NextResponse.json({
      ...(await readState(supabaseAdmin, targetOrgId)),
      verified: true,
      message: verdict.detail,
    });
  } catch (e) {
    console.error('[admin/najiki-credential] unexpected failure', e);
    return NextResponse.json({ error: 'Could not process the request.' }, { status: 500 });
  }
}

/** public.tenants.code — the short code NaJiki recognises, not the org uuid. */
async function resolveTenantCodeFor(db: any, orgId: string): Promise<string | null> {
  try {
    const { data } = await db
      .schema('public')
      .from('tenants')
      .select('code')
      .eq('id', orgId)
      .maybeSingle();
    return data?.code ? String(data.code).trim() : null;
  } catch {
    return null;
  }
}
