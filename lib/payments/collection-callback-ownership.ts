import { extractClaimedTenant } from './webhook-tenant-verifier.ts';

/**
 * Bind an ordinary NaJiki collection callback to the payment row it claims to
 * complete.
 *
 * Signature verification answers "who signed this request?" but does not answer
 * "which Kunity payment may this request settle?".  The collection RPC looks up
 * a payment by reference alone.  Before calling it, read the stored owner and
 * compare every identity the callback supplies with that row.
 *
 * This is deliberately separate from the payout guard in the webhook route:
 * payouts and collections have different identifiers and different legacy fast
 * paths.  The specialized BUY_SMS path also has its own wallet-tenant check and
 * is not routed through this guard.
 */

export interface CollectionCallbackOwnershipInput {
  db: any;
  reference: string;
  externalEntityId?: unknown;
  metadata?: Record<string, unknown> | null;
  /** The complete signed JSON body, including an optional nested data object. */
  body?: unknown;
}

export type CollectionCallbackOwnershipResult =
  | { ok: true }
  | { ok: false; status: 403 | 503; code: string; error: string };

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function same(left: unknown, right: unknown): boolean {
  const a = text(left);
  const b = text(right);
  return a !== null && b !== null && a === b;
}

function mismatch(code: string, error: string): CollectionCallbackOwnershipResult {
  return { ok: false, status: 403, code, error };
}

function unavailable(code: string, error: string): CollectionCallbackOwnershipResult {
  return { ok: false, status: 503, code, error };
}

/**
 * Verify callback ownership without trusting client-supplied tenant metadata.
 *
 * A valid tenant id or code is required.  If both are present, both must match
 * the owner.  For a member-owned payment, either the provider's
 * externalEntityId or metadata.memberId must identify that exact member; any
 * conflicting value is rejected rather than choosing one silently.
 *
 * A missing payment row or an unreadable tenant mapping returns 503.  This is
 * the same retryable class used for the existing create-response race: NaJiki
 * can retry after Kunity finishes writing the local row.
 */
export async function verifyCollectionCallbackOwnership(
  input: CollectionCallbackOwnershipInput,
): Promise<CollectionCallbackOwnershipResult> {
  const reference = text(input.reference);
  if (!reference) {
    return unavailable('UNKNOWN_PAYMENT_REFERENCE', 'Unknown payment reference');
  }

  let requestResult: { data: any; error: any };
  try {
    requestResult = await input.db
      .schema('kunity')
      .from('payment_requests')
      .select('organization_id, member_id')
      .eq('internal_reference', reference)
      .maybeSingle();
  } catch {
    return unavailable(
      'COLLECTION_OWNER_LOOKUP_FAILED',
      'Could not verify the collection payment owner',
    );
  }
  const { data: request, error: requestError } = requestResult;

  if (requestError) {
    return unavailable(
      'COLLECTION_OWNER_LOOKUP_FAILED',
      'Could not verify the collection payment owner',
    );
  }
  if (!request?.organization_id) {
    return unavailable('UNKNOWN_PAYMENT_REFERENCE', 'Unknown payment reference');
  }

  // The Kunity organization id is also the public tenant id.  Read the tenant
  // by that server-owned id; never resolve the callback's claimed code and then
  // trust it without checking its id against the payment row.
  let tenantResult: { data: any; error: any };
  try {
    tenantResult = await input.db
      .schema('public')
      .from('tenants')
      .select('id, code, is_active')
      .eq('id', request.organization_id)
      .maybeSingle();
  } catch {
    return unavailable(
      'COLLECTION_TENANT_LOOKUP_FAILED',
      'Could not verify the collection payment tenant',
    );
  }
  const { data: tenant, error: tenantError } = tenantResult;

  if (tenantError || !tenant?.id) {
    return unavailable(
      'COLLECTION_TENANT_LOOKUP_FAILED',
      'Could not verify the collection payment tenant',
    );
  }
  if (!same(tenant.id, request.organization_id)) {
    return unavailable(
      'COLLECTION_TENANT_LOOKUP_FAILED',
      'The collection payment tenant mapping is inconsistent',
    );
  }
  if (tenant.is_active === false) {
    return unavailable(
      'COLLECTION_TENANT_INACTIVE',
      'The collection payment tenant is inactive',
    );
  }

  const claimed = extractClaimedTenant(input.body);
  const metadata = input.metadata && typeof input.metadata === 'object'
    ? input.metadata
    : {};
  const metadataOrganizationId = text(metadata.organizationId);
  const metadataMemberId = text(metadata.memberId);
  const externalEntityId = text(input.externalEntityId);

  if (!claimed.tenantId && !claimed.tenantCode) {
    return mismatch(
      'COLLECTION_TENANT_MISMATCH',
      'Collection callback has no verifiable tenant identity',
    );
  }
  if (claimed.tenantId && !same(claimed.tenantId, request.organization_id)) {
    return mismatch(
      'COLLECTION_TENANT_MISMATCH',
      'Collection callback tenant does not own the payment',
    );
  }
  if (claimed.tenantCode && !same(claimed.tenantCode, tenant.code)) {
    return mismatch(
      'COLLECTION_TENANT_MISMATCH',
      'Collection callback tenant code does not own the payment',
    );
  }
  if (metadata.organizationId != null && !same(metadataOrganizationId, request.organization_id)) {
    return mismatch(
      'COLLECTION_TENANT_MISMATCH',
      'Collection callback metadata tenant does not own the payment',
    );
  }

  if (request.member_id) {
    const externalProvided = input.externalEntityId !== undefined && input.externalEntityId !== null;
    const metadataMemberProvided = metadata.memberId !== undefined && metadata.memberId !== null;

    if (externalProvided && !same(externalEntityId, request.member_id)) {
      return mismatch(
        'COLLECTION_MEMBER_MISMATCH',
        'Collection callback member does not own the payment',
      );
    }
    if (metadataMemberProvided && !same(metadataMemberId, request.member_id)) {
      return mismatch(
        'COLLECTION_MEMBER_MISMATCH',
        'Collection callback metadata member does not own the payment',
      );
    }
    if (!externalProvided && !metadataMemberProvided) {
      return mismatch(
        'COLLECTION_MEMBER_MISMATCH',
        'Collection callback has no verifiable member identity',
      );
    }
  }

  return { ok: true };
}
