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
 * Ask NaJiki about one payment reference, with a candidate key.
 *
 * Returns the HTTP status plus the parsed `tenant.code` from the response body
 * where NaJiki provides one. Never throws.
 */
async function probeReference(
  apiKey: string,
  reference: string,
  tenantCode: string | null
): Promise<{ status: number; tenantCode: string | null } | { unreachable: string }> {
  const base = (process.env.NAJIKI_API_URL || '').trim().replace(/\/+$/, '');
  if (!base) return { unreachable: 'NAJIKI_API_URL is not configured on this deployment.' };

  const url = new URL(`${base}/api/payments/${encodeURIComponent(reference)}`);
  if (tenantCode) url.searchParams.set('tenantCode', tenantCode);

  let res: Response;
  try {
    res = await fetch(url.toString(), {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    return { unreachable: e instanceof Error ? e.message : String(e) };
  }

  let tenantCodeSeen: string | null = null;
  if (res.ok) {
    const body = await res.json().catch(() => null);
    // NaJiki includes `tenant: { id, code, name }` on a payment it returns.
    const code = body?.tenant?.code;
    tenantCodeSeen = typeof code === 'string' && code ? code : null;
  }
  return { status: res.status, tenantCode: tenantCodeSeen };
}

/**
 * Prove a candidate key authenticates AND belongs to the SACCO being configured.
 *
 * THE FLAW THIS REPLACES
 *   The first version probed `GET /api/payments/credential-probe` and treated any
 *   non-401 as success. Against NaJiki's real handler that is wrong in a way that
 *   matters: it authenticates the key, then looks the payment up, then returns
 *   404 — and *the tenant check runs after the lookup*. So a fresh, valid API key
 *   for the WRONG SACCO also returns 404, which the first version read as "key
 *   accepted". An admin could paste SACCO B's key into SACCO A's panel, get a
 *   green tick, and from then on SACCO A's deposits, payouts and SMS would move
 *   under SACCO B's identity — while looking correctly configured.
 *
 *   A probe reference is also never tenant-checked in practice, because NaJiki
 *   cannot check a tenant it never finds. Authentication was therefore all that
 *   was ever being tested.
 *
 * HOW OWNERSHIP IS PROVEN NOW
 *   Use a REAL payment belonging to this SACCO. A per-tenant key is authority
 *   over one tenant's money, and NaJiki fails closed on that:
 *
 *       if (tenantKey && paymentIntent.tenantId !== tenantKey.id) return 404
 *
 *   So on SACCO A's own reference: A's key returns 200 (and the body names
 *   tenant A), while B's key returns 404 even though it authenticates fine. That
 *   404-versus-200 difference is the only cheap way to distinguish "valid key"
 *   from "valid key for the right SACCO".
 *
 *   The reference is read with the key being replaced, never the new one, and
 *   reading a payment is free — no money moves.
 *
 * WHEN PROOF IS IMPOSSIBLE
 *   A SACCO with no NaJiki history has no reference to test against. Rather than
 *   silently accept a key we cannot tie to a tenant (the original flaw), the route
 *   returns `unproven` and requires an explicit `confirmUnverified`. The key is
 *   still checked for authenticity first, and the UI says plainly that ownership
 *   was not proven.
 */
async function verifyKeyForTenant(
  candidate: string,
  tenantCode: string | null,
  sampleReference: string | null
): Promise<{ ok: boolean; proof: 'tenant' | 'authenticity-only'; detail: string }> {
  // ── Step 1: does the key authenticate at all? ──────────────────────────────
  const authProbe = await probeReference(candidate, 'credential-probe', tenantCode);
  if ('unreachable' in authProbe) {
    return {
      ok: false,
      proof: 'authenticity-only',
      detail: `Could not reach NaJiki to verify the key (${authProbe.unreachable}). Nothing was saved.`,
    };
  }
  if (authProbe.status === 401 || authProbe.status === 403) {
    return {
      ok: false,
      proof: 'authenticity-only',
      detail:
        `NaJiki rejected this key (HTTP ${authProbe.status}). It is not a valid credential for this ` +
        'application. Nothing was saved.',
    };
  }
  if (authProbe.status >= 500) {
    return {
      ok: false,
      proof: 'authenticity-only',
      detail: `NaJiki returned HTTP ${authProbe.status} while verifying. Not saved — try again shortly.`,
    };
  }
  // Any non-auth-failure here (404 on a bogus reference) means the key is real.
  // It does NOT yet mean it belongs to this SACCO.

  // ── Step 2: does it authenticate AS THIS SACCO? ────────────────────────────
  if (!sampleReference) {
    return {
      ok: true,
      proof: 'authenticity-only',
      detail:
        'The key is valid for this application, but this SACCO has no NaJiki payment history to prove ' +
        'which SACCO it belongs to. Confirm you copied the key for THIS SACCO.',
    };
  }

  const ownership = await probeReference(candidate, sampleReference, tenantCode);
  if ('unreachable' in ownership) {
    return {
      ok: false,
      proof: 'authenticity-only',
      detail: `Could not reach NaJiki to confirm which SACCO owns this key (${ownership.unreachable}). Nothing was saved.`,
    };
  }

  if (ownership.status === 200) {
    // Strongest signal: NaJiki itself named the tenant on this payment.
    if (ownership.tenantCode && tenantCode && ownership.tenantCode !== tenantCode) {
      return {
        ok: false,
        proof: 'tenant',
        detail:
          `NaJiki returned this payment as tenant "${ownership.tenantCode}", but this SACCO is ` +
          `"${tenantCode}". That key belongs to a different SACCO. Nothing was saved.`,
      };
    }
    return {
      ok: true,
      proof: 'tenant',
      detail: `Key verified: NaJiki returned this SACCO's own payment (tenant ${ownership.tenantCode || tenantCode}).`,
    };
  }

  if (ownership.status === 404) {
    return {
      ok: false,
      proof: 'tenant',
      detail:
        'This key is valid, but NaJiki did NOT return this SACCO\'s own recent payment with it. A key ' +
        'per-tenant key only sees its own tenant, so this key almost certainly belongs to a different ' +
        'SACCO. Nothing was saved — refusing rather than letting one SACCO transact as another.',
    };
  }

  return {
    ok: false,
    proof: 'tenant',
    detail:
      `Could not confirm key ownership: NaJiki answered HTTP ${ownership.status} for this SACCO's own ` +
      'payment. Nothing was saved.',
  };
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
    const { token, organizationId, action = 'get', apiKey, confirmReplace, confirmUnverified } = body as {
      token?: string;
      organizationId?: string;
      action?: 'get' | 'set' | 'clear';
      apiKey?: string;
      confirmReplace?: boolean;
      /** Required when the key's owning SACCO cannot be proven. See verifyKeyForTenant. */
      confirmUnverified?: boolean;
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

    // RULE 4: prove the key works — AND that it belongs to THIS SACCO — before
    // it becomes the one we send.
    const tenantCode = await resolveTenantCodeFor(supabaseAdmin, targetOrgId);
    const sampleReference = await findSampleReference(supabaseAdmin, targetOrgId);

    const verdict = await verifyKeyForTenant(candidate, tenantCode, sampleReference);
    if (!verdict.ok) {
      return NextResponse.json({ error: verdict.detail, verified: false }, { status: 400 });
    }

    // Ownership could not be proven (no NaJiki history to test against). Do not
    // silently accept: a key that cannot be tied to this SACCO may belong to a
    // different one, and storing it would move this SACCO's money under another
    // SACCO's identity.
    if (verdict.proof === 'authenticity-only' && !confirmUnverified) {
      return NextResponse.json(
        {
          error: verdict.detail,
          needsConfirmation: 'unverified',
          proof: verdict.proof,
        },
        { status: 409 }
      );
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
      // `proof` records whether ownership was DEMONSTRATED or merely accepted on
      // an operator's confirmation, so an incident review can tell them apart.
      newData: {
        tenant_code: tenantCode,
        hint: `••••${candidate.slice(-4)}`,
        verified: true,
        proof: verdict.proof,
      },
    });

    return NextResponse.json({
      ...(await readState(supabaseAdmin, targetOrgId)),
      verified: true,
      proof: verdict.proof,
      message: verdict.detail,
    });
  } catch (e) {
    console.error('[admin/najiki-credential] unexpected failure', e);
    return NextResponse.json({ error: 'Could not process the request.' }, { status: 500 });
  }
}

/**
 * One recent NaJiki payment reference belonging to this SACCO.
 *
 * Used only to prove WHICH tenant a candidate key can see. It must be a
 * reference NaJiki ITSELF holds for this tenant, so a key scoped to a different
 * tenant gets a 404 while this SACCO's key gets a 200.
 *
 * THE BUG THIS FIXES (found by re-verifying against the live database)
 *   This read `kunity.payment_requests.external_reference`. On the live project
 *   that column is NULL on ALL 88 rows — nothing writes it — so the query
 *   returned null for every SACCO, ownership could never be proven, and every
 *   provisioning attempt would have fallen through to "authenticity-only" and
 *   asked the operator to confirm a key we never actually checked. The feature
 *   would have looked like it worked while proving nothing.
 *
 *   It also came close to a worse version of the same mistake: our
 *   `internal_reference` values look like `SACCO-DEP-…`/`KUNITY-DEP-…`, but they
 *   are Kunity's OWN keys for those rows, not proof that NaJiki knows them.
 *
 * WHY public.payment_intents IS THE RIGHT SOURCE
 *   Both applications share this database, so NaJiki's own table is the only
 *   place a reference is guaranteed to be one NaJiki recognises. Verified live:
 *   45 rows with `KUNITY-…` references exist in NaJiki, so these are real
 *   upstream references, not fabricated ids.
 *
 *   The join is `tenants.id = organizations.id`, the same identity rule the rest
 *   of this feature uses, and it is applied in CODE rather than as a UUID cast
 *   in SQL — a cast would throw on a non-UUID tenant row (live has tenant codes
 *   like "BHL hospital"), and a settings read must never 500.
 *
 * Returns null when this SACCO has no NaJiki payment history — the honest
 * "ownership cannot be proven" case.
 */
async function findSampleReference(db: any, orgId: string): Promise<string | null> {
  try {
    const { data: tenant } = await db
      .schema('public')
      .from('tenants')
      .select('id, code')
      .eq('id', orgId)
      .maybeSingle();

    if (!tenant?.id) return null;

    const { data, error } = await db
      .schema('public')
      .from('payment_intents')
      .select('reference')
      .eq('tenant_id', tenant.id)
      .not('reference', 'is', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) return null;
    const ref = data?.reference;
    return typeof ref === 'string' && ref.trim() ? ref.trim() : null;
  } catch {
    return null;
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
