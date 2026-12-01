// ============================================================================
// Resolving a Kunity organization to a NaJiki tenantCode.
//
// WHY THIS IS ITS OWN MODULE
//
// NaJiki's `sacco` application requires a tenantCode on every deposit AND every
// payout (TENANT_CREDENTIALS_REQUIRED_APP_CODES in their constants.ts). The
// code decides which tenant wallet is credited or debited, so getting it wrong
// is not a cosmetic bug: a deposit lands on the wrong balance sheet, and a
// withdrawal takes money out of the wrong one.
//
// Three sources of confusion, all of which were live bugs:
//
//   * Kunity's organization id is a uuid. NaJiki's tenant id is also that uuid,
//     but the field NaJiki wants is `.code` — the SHORT code.
//   * Kunity's organization code is "k-unity-sac"; NaJiki's tenant code is
//     "kun-sac". They are NOT the same string, so the organization code is only
//     a fallback for installations where they were deliberately aligned.
//   * A single global env var cannot express this: two SACCOs have two tenants.
//
// Order of resolution:
//   1. kunity.org_settings key 'najiki.tenant_code' for THIS organization.
//   2. public.tenants.code where id = organization uuid (the authoritative
//      mapping, and what /api/payments/intent uses).
//   3. kunity.organizations.code.
// Nothing is guessed. If none exist, the caller must refuse the payment.
// ============================================================================

export interface TenantResolution {
  ok: boolean;
  tenantCode?: string;
  source?: 'org_settings' | 'tenants' | 'organizations';
  error?: string;
}

/** service-role client bound to no schema (callers pass `.schema(...)` themselves). */
export async function resolveNajikiTenantCode(db: any, organizationId: string): Promise<TenantResolution> {
  if (!organizationId) {
    return { ok: false, error: 'An organization is required to resolve a NaJiki tenant code' };
  }

  // 1. Explicit per-organization override.
  const { data: setting } = await db
    .schema('kunity')
    .from('org_settings')
    .select('value')
    .eq('organization_id', organizationId)
    .eq('key', 'najiki.tenant_code')
    .maybeSingle();

  const fromSetting = String(setting?.value ?? '').trim();
  if (fromSetting) return { ok: true, tenantCode: fromSetting, source: 'org_settings' };

  // 2. The mapping NaJiki itself holds.
  const { data: tenant } = await db
    .schema('public')
    .from('tenants')
    .select('code, is_active')
    .eq('id', organizationId)
    .maybeSingle();

  const fromTenant = String(tenant?.code ?? '').trim();
  if (fromTenant) {
    if (tenant?.is_active === false) {
      return {
        ok: false,
        error: 'This SACCO\'s NaJiki tenant is inactive, so it cannot collect or send money. No money was moved.',
      };
    }
    return { ok: true, tenantCode: fromTenant, source: 'tenants' };
  }

  // 3. Last resort: the organization's own code, for installs where the two
  //    were deliberately kept identical.
  const { data: org } = await db
    .schema('kunity')
    .from('organizations')
    .select('code, name')
    .eq('id', organizationId)
    .maybeSingle();

  const fromOrg = String(org?.code ?? '').trim();
  if (fromOrg) return { ok: true, tenantCode: fromOrg, source: 'organizations' };

  return {
    ok: false,
    error:
      `No NaJiki tenant code is configured for organization ${organizationId}. ` +
      'NaJiki requires one for every deposit and withdrawal because it decides whose wallet ' +
      "moves. Set kunity.org_settings key 'najiki.tenant_code' to the tenant code from NaJiki Setup.",
  };
}
