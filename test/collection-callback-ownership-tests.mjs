import assert from 'node:assert/strict';
import { register } from 'node:module';

register(new URL('./lib/ts-resolve-hooks.mjs', import.meta.url));
const { verifyCollectionCallbackOwnership } = await import('../lib/payments/collection-callback-ownership.ts');

const ORG = '11111111-0000-0000-0000-00000000000a';
const MEMBER = '22222222-0000-0000-0000-0000000000e1';
const request = { organization_id: ORG, member_id: MEMBER };
const tenant = { id: ORG, code: 'sacco-a', is_active: true };
const body = { tenantId: ORG, tenantCode: 'sacco-a' };
const metadata = { organizationId: ORG, memberId: MEMBER };

function fakeDb({
  requestRow = request,
  tenantRow = tenant,
  requestError = null,
  tenantError = null,
  throwRequest = false,
  throwTenant = false,
} = {}) {
  return {
    schema(schema) {
      return {
        from(table) {
          const builder = {
            select() { return builder; },
            eq() { return builder; },
            async maybeSingle() {
              if (table === 'payment_requests') {
                if (throwRequest) throw new Error('local request lookup failure');
                return { data: requestRow, error: requestError };
              }
              if (table === 'tenants') {
                if (throwTenant) throw new Error('local tenant lookup failure');
                return { data: tenantRow, error: tenantError };
              }
              throw new Error(`unexpected table ${schema}.${table}`);
            },
          };
          return builder;
        },
      };
    },
  };
}

async function verify(overrides = {}, dbOverrides = {}) {
  return verifyCollectionCallbackOwnership({
    db: fakeDb(dbOverrides),
    reference: 'REF-1',
    externalEntityId: MEMBER,
    metadata,
    body,
    ...overrides,
  });
}

let passed = 0;
const failures = [];
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.error(`  FAIL  ${name}: ${error.message}`);
  }
}

await check('a fully matching collection callback is accepted', async () => {
  assert.deepEqual(await verify(), { ok: true });
});

await check('a matching tenant code and metadata member are sufficient for legacy payloads', async () => {
  assert.deepEqual(await verify({ body: { tenantCode: 'sacco-a' }, externalEntityId: null }), { ok: true });
});

await check('a different tenant id is refused', async () => {
  const result = await verify({ body: { ...body, tenantId: 'another-org' } });
  assert.equal(result.ok, false);
  assert.equal(result.status, 403);
  assert.equal(result.code, 'COLLECTION_TENANT_MISMATCH');
});

await check('a different tenant code is refused', async () => {
  const result = await verify({ body: { ...body, tenantCode: 'another-sacco' } });
  assert.equal(result.status, 403);
});

await check('different organization metadata is refused', async () => {
  const result = await verify({ metadata: { ...metadata, organizationId: 'another-org' } });
  assert.equal(result.status, 403);
  assert.equal(result.code, 'COLLECTION_TENANT_MISMATCH');
});

await check('a different external member is refused', async () => {
  const result = await verify({ externalEntityId: 'another-member' });
  assert.equal(result.status, 403);
  assert.equal(result.code, 'COLLECTION_MEMBER_MISMATCH');
});

await check('conflicting member metadata is refused even when externalEntityId matches', async () => {
  const result = await verify({ metadata: { ...metadata, memberId: 'another-member' } });
  assert.equal(result.status, 403);
  assert.equal(result.code, 'COLLECTION_MEMBER_MISMATCH');
});

await check('a missing tenant identity is refused', async () => {
  const result = await verify({ body: {} });
  assert.equal(result.status, 403);
});

await check('a member-owned row with no member identity is refused', async () => {
  const result = await verify({ externalEntityId: null, metadata: { organizationId: ORG } });
  assert.equal(result.status, 403);
  assert.equal(result.code, 'COLLECTION_MEMBER_MISMATCH');
});

await check('an unknown payment reference is retryable', async () => {
  const result = await verify({}, { requestRow: null });
  assert.equal(result.status, 503);
  assert.equal(result.code, 'UNKNOWN_PAYMENT_REFERENCE');
});

await check('a payment lookup error is retryable', async () => {
  const result = await verify({}, { requestError: { message: 'database unavailable' } });
  assert.equal(result.status, 503);
  assert.equal(result.code, 'COLLECTION_OWNER_LOOKUP_FAILED');
});

await check('a thrown payment lookup is retryable', async () => {
  const result = await verify({}, { throwRequest: true });
  assert.equal(result.status, 503);
});

await check('a missing tenant mapping is retryable', async () => {
  const result = await verify({}, { tenantRow: null });
  assert.equal(result.status, 503);
  assert.equal(result.code, 'COLLECTION_TENANT_LOOKUP_FAILED');
});

await check('a tenant lookup error is retryable', async () => {
  const result = await verify({}, { tenantError: { message: 'database unavailable' } });
  assert.equal(result.status, 503);
});

await check('a thrown tenant lookup is retryable', async () => {
  const result = await verify({}, { throwTenant: true });
  assert.equal(result.status, 503);
});

await check('an inconsistent tenant mapping fails closed', async () => {
  const result = await verify({}, { tenantRow: { ...tenant, id: 'another-org' } });
  assert.equal(result.status, 503);
});

await check('an inactive tenant cannot settle a collection', async () => {
  const result = await verify({}, { tenantRow: { ...tenant, is_active: false } });
  assert.equal(result.status, 503);
  assert.equal(result.code, 'COLLECTION_TENANT_INACTIVE');
});

await check('an organization-level row still requires only its tenant binding', async () => {
  const result = await verify(
    { externalEntityId: null, metadata: { organizationId: ORG } },
    { requestRow: { organization_id: ORG, member_id: null } },
  );
  assert.deepEqual(result, { ok: true });
});

console.log(`\n${passed}/${passed + failures.length} collection ownership checks passed`);
if (failures.length) process.exit(1);
