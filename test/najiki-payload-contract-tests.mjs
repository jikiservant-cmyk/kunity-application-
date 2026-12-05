// Contract tests: Kunity's outbound payloads vs najiki-finance2's Zod schemas.
// Run: node test/najiki-payload-contract-tests.mjs
//
// WHY THIS FILE EXISTS
//
// Round 17 found that "it works" and "it matches their schema" were different
// claims. Three defects survived every earlier suite because nothing ever
// compared what we SEND against what NaJiki VALIDATES:
//
//   1. The deposit tenant code fell back to the Kunity organization uuid, so a
//      caller who omitted tenantCode sent a uuid their lookup cannot resolve.
//      Live: organization k-unity-sac (486ef96a-…) is NaJiki tenant kun-sac.
//   2. A deposit with no paymentTypeCode defaulted to 'account_activation', so
//      plain savings deposits posted as activation-fee income.
//   3. There was no payout client at all.
//
// These tests re-derive the field rules from najiki-finance2/src/lib/schemas.ts
// and assert that our validators enforce them, so a drift is caught here rather
// than as a 400 in production.

// Register the extensionless-TS resolve hook BEFORE importing the application
// modules: static imports are resolved before any file body runs. See
// test/lib/ts-resolve.mjs.
import { register } from 'node:module';
register(new URL('./lib/ts-resolve-hooks.mjs', import.meta.url));

const {
  buildPayoutPayload,
  validatePayoutRequest,
  normalizePayoutPhone,
  normalizeUgandanPhone,
  mapPayoutStatus,
} = await import('../lib/payments/najiki-payout.ts');
const { resolveNajikiTenantCode } = await import('../lib/payments/tenant-code.ts');

const results = [];
const record = (name, pass, detail = '') => {
  results.push({ name, pass });
  console.log(`  ${pass ? '✅ PASS' : '❌ FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

// ============================================================================
// Mirrors of najiki-finance2 rules. Kept here as literals so a changed NaJiki
// contract shows up as a failing test, not a silent behaviour change.
// ============================================================================
const NAJIKI = {
  idempotencyKeyMin: 8,
  reasonCodeMax: 64,
  descriptionMax: 200,
  providerCodeMax: 32,
  phoneMin: 9,
  phoneMax: 15,
  currencyRegex: /^[A-Za-z]{3}$/,
  maxMajorAmount: 999_999_999_999.99,
};

console.log('== 1. payout phone normalisation (payout-security.checkPayoutPhone) ==');
{
  const cases = [
    ['0772123456', '256772123456'],
    ['+256772123456', '256772123456'],
    ['00256772123456', '256772123456'],
    ['772123456', '256772123456'],
    ['256772123456', '256772123456'],
    ['0772 123 456', '256772123456'],
  ];
  for (const [input, expected] of cases) {
    const out = normalizePayoutPhone(input);
    record(`"${input}" normalises to ${expected}`, out.ok && out.normalized === expected, out.normalized);
  }

  const kenyan = normalizePayoutPhone('+254712345678');
  record('a Kenyan number is refused, not silently sent', !kenyan.ok, kenyan.reason);
  const empty = normalizePayoutPhone('');
  record('an empty number is refused', !empty.ok);
  const short = normalizePayoutPhone('0721234');
  record('a truncated number is refused', !short.ok, short.reason);
}

console.log('\n== 2. deposit phone normalisation matches the payout one ==');
{
  for (const raw of ['0772123456', '+256772123456', '00256772123456', '772123456']) {
    const a = normalizeUgandanPhone(raw);
    const b = normalizePayoutPhone(raw);
    record(`both clients agree on "${raw}"`, a.normalized === b.normalized, `${a.normalized} vs ${b.normalized}`);
  }
}

console.log('\n== 3. CreatePayoutRequestSchema required fields ==');
{
  const base = {
    tenantCode: 'kun-sac',
    amount: 50000,
    currency: 'UGX',
    phoneNumber: '0772123456',
    idempotencyKey: 'kunity-payout-abc12345',
  };

  record('a complete request validates', validatePayoutRequest(base).ok);

  // tenantCode: z.string().min(1) — REQUIRED, never auto-resolved.
  for (const badTenant of [undefined, null, '', '   ']) {
    const v = validatePayoutRequest({ ...base, tenantCode: badTenant });
    record(`tenantCode ${JSON.stringify(badTenant)} is refused`, !v.ok, v.error);
  }

  // amount: finite, > 0, <= MAX_MAJOR_AMOUNT
  for (const badAmount of [0, -1, NaN, Infinity, -Infinity]) {
    const v = validatePayoutRequest({ ...base, amount: badAmount });
    record(`amount ${String(badAmount)} is refused`, !v.ok, v.error);
  }
  record('an amount above MAX_MAJOR_AMOUNT is refused',
    !validatePayoutRequest({ ...base, amount: NAJIKI.maxMajorAmount + 1 }).ok);

  // idempotencyKey: z.string().min(8)
  record('a 7-character idempotencyKey is refused',
    !validatePayoutRequest({ ...base, idempotencyKey: '1234567' }).ok);
  record('an 8-character idempotencyKey is accepted',
    validatePayoutRequest({ ...base, idempotencyKey: '12345678' }).ok);

  // currency: /^[A-Za-z]{3}$/ then upper-cased
  record('"ugx" is accepted and upper-cased',
    validatePayoutRequest({ ...base, currency: 'ugx' }).currency === 'UGX');
  record('"UG" is refused', !validatePayoutRequest({ ...base, currency: 'UG' }).ok);
  record('"UGXX" is refused', !validatePayoutRequest({ ...base, currency: 'UGXX' }).ok);
  record('"U1X" is refused', !validatePayoutRequest({ ...base, currency: 'U1X' }).ok);

  // reasonCode: max 64
  record('a 64-character reasonCode is accepted',
    validatePayoutRequest({ ...base, reasonCode: 'x'.repeat(64) }).ok);
  record('a 65-character reasonCode is refused',
    !validatePayoutRequest({ ...base, reasonCode: 'x'.repeat(65) }).ok);

  // description: max 200
  record('a 200-character description is accepted',
    validatePayoutRequest({ ...base, description: 'x'.repeat(200) }).ok);
  record('a 201-character description is refused',
    !validatePayoutRequest({ ...base, description: 'x'.repeat(201) }).ok);
}

console.log('\n== 4. the payout body is exactly the schema shape ==');
{
  process.env.NAJIKI_APPLICATION_CODE = 'sacco';
  const req = {
    tenantCode: 'kun-sac',
    amount: 25000,
    currency: 'ugx',
    phoneNumber: '0772123456',
    idempotencyKey: 'kunity-payout-xyz98765',
    externalEntityId: 'member-1',
    reasonCode: 'savings_withdrawal',
    description: 'SACCO withdrawal',
    metadata: { kunityPayoutId: 'p1' },
  };
  const check = validatePayoutRequest(req);
  const body = buildPayoutPayload(req, check);

  record('applicationCode is sent', body.applicationCode === 'sacco', String(body.applicationCode));
  record('tenantCode is the SHORT code, never the org uuid',
    body.tenantCode === 'kun-sac' && !/^[0-9a-f-]{36}$/.test(String(body.tenantCode)));
  record('currency is upper-cased before sending', body.currency === 'UGX', String(body.currency));
  record('phoneNumber is normalised before sending', body.phoneNumber === '256772123456', String(body.phoneNumber));
  record('amount is a number, not a string', typeof body.amount === 'number', typeof body.amount);
  record('metadata is always an object', typeof body.metadata === 'object' && body.metadata !== null);
  record('reasonCode is within 64 characters', String(body.reasonCode).length <= NAJIKI.reasonCodeMax);
  record('description is within 200 characters', String(body.description).length <= NAJIKI.descriptionMax);

  const expectedKeys = ['applicationCode', 'tenantCode', 'reasonCode', 'externalEntityId', 'amount',
    'currency', 'phoneNumber', 'idempotencyKey', 'description', 'metadata'];
  const actual = Object.keys(body).sort();
  record('no unexpected fields are sent', JSON.stringify(actual) === JSON.stringify(expectedKeys.sort()),
    actual.join(','));

  // Optional fields must be ABSENT, not null: z.string().optional() rejects null.
  const minimal = buildPayoutPayload(
    { tenantCode: 'kun-sac', amount: 100, phoneNumber: '0772123456', idempotencyKey: 'abcdefgh' },
    { phone: '256772123456', currency: 'UGX' }
  );
  record('optional reasonCode is omitted, not null', !('reasonCode' in minimal));
  record('optional externalEntityId is omitted, not null', !('externalEntityId' in minimal));
  record('optional description is omitted, not null', !('description' in minimal));
  record('optional providerCode is omitted, not null', !('providerCode' in minimal));
}

console.log('\n== 5. payout outcome mapping never invents a success ==');
{
  const cases = [
    [{ ok: true, ambiguous: false, status: 'success' }, 'sent', false],
    [{ ok: false, ambiguous: false, status: 'failed' }, 'failed', false],
    [{ ok: false, ambiguous: true, status: 'unknown' }, 'pending', true],
    [{ ok: false, ambiguous: false, status: 'unknown' }, 'pending', true],
    [{ ok: false, ambiguous: false, status: 'processing' }, 'pending', true],
    [{ ok: false, ambiguous: false, status: 'pending' }, 'pending', true],
  ];
  for (const [input, expectedStatus, expectedRecon] of cases) {
    const out = mapPayoutStatus({ ...input, raw: null });
    record(
      `status=${input.status} ambiguous=${input.ambiguous} -> ${expectedStatus}`,
      out.status === expectedStatus && out.needsReconciliation === expectedRecon,
      JSON.stringify(out)
    );
  }

  // The dangerous case: an ambiguous timeout must NEVER be reported as failed,
  // because 'failed' triggers a debit reversal for money that may have moved.
  const ambiguous = mapPayoutStatus({ ok: false, ambiguous: true, status: 'unknown', raw: null });
  record('an ambiguous timeout is never treated as a failure', ambiguous.status !== 'failed',
    JSON.stringify(ambiguous));
}

console.log('\n== 6. the deposit type is not silently an activation fee ==');
{
  // This is the regression guard for defect 2. It asserts on source, because the
  // default lives in the route and instantiated behaviour needs a live request.
  const fs = await import('node:fs');
  const route = fs.readFileSync(new URL('../app/api/payments/intent/route.ts', import.meta.url), 'utf8');

  record('the member default type is deposit, not account_activation',
    route.includes("const requestedType = (paymentTypeCode || 'deposit').trim()"));
  // Match an actual assignment, not the comment that explains why it is gone.
  record('the tenant code is never defaulted to the organization id',
    !/^\s*let tenantCode = finalOrganizationId\s*;/m.test(route));
  record('an unresolved tenant is refused rather than guessed',
    route.includes('This SACCO has no NaJiki tenant configured'));
  record('loan_repayment is an allowed member collection type',
    route.includes("'loan_repayment'"));
}

console.log('\n== 7. tenant resolution comes only from public.tenants.code ==');
{
  // A tiny stand-in for the supabase client. It also records every table read so
  // the test proves the resolver cannot silently fall back to a different code.
  const reads = [];
  const fakeDb = (rows) => ({
    schema: (sc) => ({
      from: (t) => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => {
              reads.push(`${sc}.${t}`);
              return { data: rows[`${sc}.${t}`] ?? null, error: null };
            },
          }),
        }),
      }),
    }),
  });

  const ORG = '486ef96a-7073-4d62-8183-1135b55ff072';

  // All three values deliberately disagree. NaJiki must receive the tenant
  // table's code, not the org_settings override or the organization code.
  const authoritative = await resolveNajikiTenantCode(
    fakeDb({
      'kunity.org_settings': { value: 'override-sac' },
      'public.tenants': { code: 'kun-sac', is_active: true },
      'kunity.organizations': { code: 'k-unity-sac', name: 'k-unity sacco' },
    }),
    ORG
  );
  record('public.tenants.code is the authoritative tenant code',
    authoritative.ok && authoritative.tenantCode === 'kun-sac' && authoritative.source === 'tenants',
    JSON.stringify(authoritative));
  record('the resolver reads only public.tenants',
    reads.length > 0 && reads.every((table) => table === 'public.tenants'), reads.join(','));

  // A row may exist in the old override location while the tenant table is
  // empty. It must not be used as a fallback.
  const noTenantButOverride = await resolveNajikiTenantCode(
    fakeDb({ 'kunity.org_settings': { value: 'kun-sac' } }),
    ORG
  );
  record('org_settings is never a fallback tenant-code source',
    !noTenantButOverride.ok, JSON.stringify(noTenantButOverride));

  // The live organization code is k-unity-sac; the NaJiki code is kun-sac.
  // With no tenant row, the organization code must not be sent.
  const noTenantButOrg = await resolveNajikiTenantCode(
    fakeDb({ 'kunity.organizations': { code: 'k-unity-sac', name: 'k-unity sacco' } }),
    ORG
  );
  record('organizations.code is never a fallback tenant-code source',
    !noTenantButOrg.ok, JSON.stringify(noTenantButOrg));

  for (const [label, rows] of [
    ['no tenant row', {}],
    ['blank tenant code', { 'public.tenants': { code: '   ', is_active: true } }],
  ]) {
    const out = await resolveNajikiTenantCode(fakeDb(rows), ORG);
    record(`${label} is a refusal, not a fallback`, !out.ok && !!out.error, out.error);
  }

  const inactive = await resolveNajikiTenantCode(
    fakeDb({ 'public.tenants': { code: 'kun-sac', is_active: false } }),
    ORG
  );
  record('an inactive tenant is refused', !inactive.ok, inactive.error);

  const noOrg = await resolveNajikiTenantCode(fakeDb({}), '');
  record('an empty organization id is refused', !noOrg.ok);
}

console.log(`\n${results.filter((r) => r.pass).length}/${results.length} passed`);
const failed = results.filter((r) => !r.pass);
if (failed.length) {
  console.log('\nFAILURES:');
  for (const f of failed) console.log(`  - ${f.name}`);
  process.exit(1);
}
