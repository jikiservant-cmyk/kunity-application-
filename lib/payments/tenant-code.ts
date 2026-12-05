// ============================================================================
// Resolving a Kunity organization to its NaJiki tenant code.
//
// NaJiki's `sacco` application requires `tenantCode` on every deposit, payout
// and status lookup. The authoritative value is `public.tenants.code` on the
// tenant row whose id is the Kunity organization id (for example `kun-sac`).
//
// There is deliberately NO fallback to kunity.org_settings or
// kunity.organizations.code. Those values are not guaranteed to be NaJiki
// tenant codes: the organization code is `k-unity-sac`, while its NaJiki tenant
// code is `kun-sac`. An override or a guess can reject the payment or, worse,
// address another tenant's wallet. If the tenant row/code is missing or the
// tenant is inactive, the caller must refuse the operation.
// ============================================================================

export interface TenantResolution {
  ok: boolean;
  tenantCode?: string;
  source?: 'tenants';
  error?: string;
}

/**
 * Resolve `public.tenants.code` for this organization.
 *
 * `db` is a service-role client. Callers pass the SERVER-resolved organization
 * id; a client-supplied tenant code is never accepted.
 */
export async function resolveNajikiTenantCode(db: any, organizationId: string): Promise<TenantResolution> {
  if (!organizationId) {
    return { ok: false, error: 'An organization is required to resolve a NaJiki tenant code' };
  }

  const { data: tenant, error } = await db
    .schema('public')
    .from('tenants')
    .select('code, is_active')
    .eq('id', organizationId)
    .maybeSingle();

  if (error) {
    return {
      ok: false,
      error: `Could not read public.tenants.code for organization ${organizationId}: ${error.message || 'database error'}`,
    };
  }

  const tenantCode = String(tenant?.code ?? '').trim();
  if (!tenantCode) {
    return {
      ok: false,
      error:
        `No NaJiki tenant code is configured in public.tenants.code for organization ${organizationId}. ` +
        'NaJiki requires tenantCode on every tenant-scoped payment; refusing rather than guessing.',
    };
  }

  if (tenant?.is_active === false) {
    return {
      ok: false,
      error: 'This SACCO\'s NaJiki tenant is inactive, so it cannot collect or send money. No money was moved.',
    };
  }

  return { ok: true, tenantCode, source: 'tenants' };
}
