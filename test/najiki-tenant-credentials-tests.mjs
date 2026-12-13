// Unit tests for lib/secrets.ts and lib/payments/tenant-credentials.ts
// Run: node test/najiki-tenant-credentials-tests.mjs
//
// What these pin, in order of how much damage the failure would do:
//
//   1. BACKWARD COMPATIBILITY — a SACCO with no columns set gets exactly the
//      shared NAJIKI_API_KEY it gets today. Not "equivalent to", identical.
//   2. CUSTODY — a stored credential is ciphertext, and a wrong key, a tampered
//      blob or a plaintext value is refused, never silently used.
//   3. NO SHARED-KEY LEAK — a SACCO that has its own key never falls back to
//      the shared one, even when its own key is unreadable.

import assert from 'node:assert/strict';
import crypto from 'crypto';

// Both halves live in one dependency-free module: Node's bare ESM cannot follow
// an extensionless specifier and cannot import a `.ts` one, and every existing
// tested lib module in this repo is import-free for exactly that reason.
import {
  encryptSecret,
  decryptSecret,
  loadSecretsKey,
  secretsKeyConfigured,
  keyHint,
  SecretsKeyError,
  DecryptError,
  resolveNajikiCredential,
  resetTenantCredentialWarnings,
} from '../lib/payments/tenant-credentials.ts';

const results = [];
const record = (name, pass, detail = '') => {
  results.push({ name, pass });
  console.log(`  ${pass ? '✅ PASS' : '❌ FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const check = (name, fn) => {
  try {
    fn();
    record(name, true);
  } catch (e) {
    record(name, false, e.message.split('\n')[0]);
  }
};

const GOOD_KEY = crypto.randomBytes(32).toString('base64url');
const OTHER_KEY = crypto.randomBytes(32).toString('base64url');
const SHARED = 'shared-app-key-0000000000000000';
const TENANT_KEY = 'njk_live_PERTENANTabcdefghijklmnopqrstuvwx';

// ---------------------------------------------------------------------------
console.log('\n-- 1. key loading refuses anything that is not 32 bytes --');
// ---------------------------------------------------------------------------
check('a missing key is a SecretsKeyError naming the variable', () => {
  assert.throws(() => loadSecretsKey(''), (e) => e instanceof SecretsKeyError && /KUNITY_SECRETS_KEY/.test(e.message));
});
check('31 bytes is rejected (AES-256 has one valid size)', () => {
  const short = crypto.randomBytes(31).toString('base64url');
  assert.throws(() => loadSecretsKey(short), /exactly 32 bytes/);
});
check('33 bytes is rejected', () => {
  const long = crypto.randomBytes(33).toString('base64url');
  assert.throws(() => loadSecretsKey(long), /exactly 32 bytes/);
});
check('a valid base64url key loads and is 32 bytes', () => {
  assert.equal(loadSecretsKey(GOOD_KEY).length, 32);
});
check('a valid 64-char hex key still loads', () => {
  assert.equal(loadSecretsKey(crypto.randomBytes(32).toString('hex')).length, 32);
});
check('secretsKeyConfigured is false without a key and true with one', () => {
  assert.equal(secretsKeyConfigured(''), false);
  assert.equal(secretsKeyConfigured(GOOD_KEY), true);
});

// ---------------------------------------------------------------------------
console.log('\n-- 2. round trip, and the stored value is really ciphertext --');
// ---------------------------------------------------------------------------
check('encrypt -> decrypt returns the original', () => {
  assert.equal(decryptSecret(encryptSecret(TENANT_KEY, GOOD_KEY), GOOD_KEY), TENANT_KEY);
});
check('the ciphertext does not contain the plaintext', () => {
  const blob = encryptSecret(TENANT_KEY, GOOD_KEY);
  assert.ok(!blob.includes(TENANT_KEY));
  assert.ok(!blob.includes('njk'));
});
check('the stored format is v1.<iv>.<tag>.<ct>', () => {
  const parts = encryptSecret(TENANT_KEY, GOOD_KEY).split('.');
  assert.equal(parts.length, 4);
  assert.equal(parts[0], 'v1');
  assert.equal(Buffer.from(parts[1], 'base64url').length, 12);
  assert.equal(Buffer.from(parts[2], 'base64url').length, 16);
});
check('two encryptions of the same value differ (fresh IV)', () => {
  assert.notEqual(encryptSecret(TENANT_KEY, GOOD_KEY), encryptSecret(TENANT_KEY, GOOD_KEY));
});
check('an empty secret is refused at write time', () => {
  assert.throws(() => encryptSecret('', GOOD_KEY), /empty secret/);
});
check('a long key still round trips', () => {
  const long = 'x'.repeat(500);
  assert.equal(decryptSecret(encryptSecret(long, GOOD_KEY), GOOD_KEY), long);
});
check('unicode round trips byte-exactly', () => {
  const v = 'clé-🔑-ünïcode';
  assert.equal(decryptSecret(encryptSecret(v, GOOD_KEY), GOOD_KEY), v);
});

// ---------------------------------------------------------------------------
console.log('\n-- 3. custody: a wrong key, tampering or a plaintext row is refused --');
// ---------------------------------------------------------------------------
check('decrypting with a different key throws DecryptError', () => {
  const blob = encryptSecret(TENANT_KEY, GOOD_KEY);
  assert.throws(() => decryptSecret(blob, OTHER_KEY), (e) => e instanceof DecryptError);
});
check('tampering with the ciphertext throws (GCM authenticates)', () => {
  const parts = encryptSecret(TENANT_KEY, GOOD_KEY).split('.');
  const ct = Buffer.from(parts[3], 'base64url');
  ct[0] ^= 0xff;
  parts[3] = ct.toString('base64url');
  assert.throws(() => decryptSecret(parts.join('.'), GOOD_KEY), /could not be authenticated/);
});
check('tampering with the tag throws', () => {
  const parts = encryptSecret(TENANT_KEY, GOOD_KEY).split('.');
  const tag = Buffer.from(parts[2], 'base64url');
  tag[0] ^= 0xff;
  parts[2] = tag.toString('base64url');
  assert.throws(() => decryptSecret(parts.join('.'), GOOD_KEY), DecryptError);
});
check('a PLAINTEXT value in the column is refused, not used as a key', () => {
  assert.throws(() => decryptSecret(TENANT_KEY, GOOD_KEY), /not a v1 ciphertext/);
});
check('an unknown version prefix is refused', () => {
  const parts = encryptSecret(TENANT_KEY, GOOD_KEY).split('.');
  parts[0] = 'v2';
  assert.throws(() => decryptSecret(parts.join('.'), GOOD_KEY), /not a v1 ciphertext/);
});
check('null / empty stored value is refused', () => {
  assert.throws(() => decryptSecret(null, GOOD_KEY), DecryptError);
  assert.throws(() => decryptSecret('   ', GOOD_KEY), DecryptError);
});
check('a missing KUNITY_SECRETS_KEY surfaces as SecretsKeyError, not a silent pass', () => {
  const blob = encryptSecret(TENANT_KEY, GOOD_KEY);
  assert.throws(() => decryptSecret(blob, ''), SecretsKeyError);
});

// ---------------------------------------------------------------------------
console.log('\n-- 4. resolution: today\'s behaviour is preserved exactly --');
// ---------------------------------------------------------------------------
resetTenantCredentialWarnings();
check('NULL columns -> the shared key, source application (today)', () => {
  const r = resolveNajikiCredential(
    { id: 'org1', code: 'kun-sac', najiki_api_key_encrypted: null },
    { sharedApiKey: SHARED, secretsKey: GOOD_KEY }
  );
  assert.equal(r.source, 'application');
  assert.equal(r.apiKey, SHARED);
  assert.equal(r.refused, undefined);
});
check('a null organization row still resolves the shared key', () => {
  const r = resolveNajikiCredential(null, { sharedApiKey: SHARED, secretsKey: GOOD_KEY });
  assert.equal(r.source, 'application');
  assert.equal(r.apiKey, SHARED);
});
check('the shared-key notice is emitted once, then suppressed', () => {
  resetTenantCredentialWarnings();
  const first = resolveNajikiCredential({ code: 'kun-sac' }, { sharedApiKey: SHARED, secretsKey: GOOD_KEY });
  const second = resolveNajikiCredential({ code: 'kun-sac' }, { sharedApiKey: SHARED, secretsKey: GOOD_KEY });
  assert.ok(first.warnings.some((w) => /no NaJiki key of its own/.test(w)));
  assert.equal(second.warnings.length, 0);
});
check('two different SACCOs each warn once', () => {
  resetTenantCredentialWarnings();
  const a = resolveNajikiCredential({ code: 'kun-sac' }, { sharedApiKey: SHARED, secretsKey: GOOD_KEY });
  const b = resolveNajikiCredential({ code: 'lun-sac' }, { sharedApiKey: SHARED, secretsKey: GOOD_KEY });
  assert.ok(a.warnings.length === 1 && b.warnings.length === 1);
});

// ---------------------------------------------------------------------------
console.log('\n-- 5. resolution: a SACCO with its own key never uses the shared one --');
// ---------------------------------------------------------------------------
resetTenantCredentialWarnings();
check('own key wins, source tenant, hint is last 4', () => {
  const r = resolveNajikiCredential(
    { code: 'kun-sac', najiki_api_key_encrypted: encryptSecret(TENANT_KEY, GOOD_KEY) },
    { sharedApiKey: SHARED, secretsKey: GOOD_KEY }
  );
  assert.equal(r.source, 'tenant');
  assert.equal(r.apiKey, TENANT_KEY);
  assert.equal(r.hint, TENANT_KEY.slice(-4));
  assert.equal(r.warnings.length, 0);
});
check('an unreadable own key REFUSES (does not fall back to shared)', () => {
  const r = resolveNajikiCredential(
    { code: 'kun-sac', najiki_api_key_encrypted: encryptSecret(TENANT_KEY, GOOD_KEY) },
    { sharedApiKey: SHARED, secretsKey: OTHER_KEY }
  );
  assert.equal(r.refused, true);
  assert.equal(r.apiKey, null);
  assert.equal(r.source, 'none');
  assert.ok(r.warnings.some((w) => /Refusing rather than falling back/.test(w)));
});
check('a plaintext own key REFUSES rather than being used', () => {
  const r = resolveNajikiCredential(
    { code: 'kun-sac', najiki_api_key_encrypted: TENANT_KEY },
    { sharedApiKey: SHARED, secretsKey: GOOD_KEY }
  );
  assert.equal(r.refused, true);
  assert.equal(r.apiKey, null);
});
check('no "previous key" fallback exists — a rotation is write-new, old is already dead', () => {
  // NaJiki authenticates a tenant against ONE tenants.api_key_hash, so there is
  // no interval in which both keys work. Pinning the absence keeps someone from
  // reintroducing a dual-key window that could never be exercised: an earlier
  // draft had one, and its only possible test could not be made to pass honestly.
  const r = resolveNajikiCredential(
    {
      code: 'kun-sac',
      najiki_api_key_encrypted: encryptSecret(TENANT_KEY, GOOD_KEY),
      // A stale column left behind by that draft must be ignored, not honoured.
      najiki_api_key_previous_encrypted: encryptSecret('old-key-000000000000', GOOD_KEY),
    },
    { sharedApiKey: SHARED, secretsKey: GOOD_KEY }
  );
  assert.equal(r.apiKey, TENANT_KEY, 'the stale previous column must never be selected');
  assert.equal(r.source, 'tenant');
});
check('no own key and no shared key -> source application with an EMPTY key, NOT refused', () => {
  // Pins the contract: an absent shared key is the caller's problem, exactly as
  // it was before per-SACCO credentials existed. Folding it into `refused` made
  // payout-dispatcher-tests and payout-http-refusal-tests fail — a lookup must
  // not take over the invoker's decision about whether it is configured.
  const r = resolveNajikiCredential({ code: 'kun-sac' }, { sharedApiKey: '', secretsKey: GOOD_KEY });
  assert.equal(r.apiKey, '');
  assert.equal(r.source, 'application');
  assert.equal(r.refused, undefined);
});
check('only a per-SACCO key that cannot be read is a hard refusal', () => {
  const r = resolveNajikiCredential(
    { code: 'kun-sac', najiki_api_key_encrypted: encryptSecret(TENANT_KEY, GOOD_KEY) },
    { sharedApiKey: '', secretsKey: OTHER_KEY }
  );
  assert.equal(r.refused, true);
  assert.equal(r.apiKey, null);
  assert.equal(r.source, 'none');
});
check('the resolved key is never echoed into a warning', () => {
  const r = resolveNajikiCredential(
    { code: 'kun-sac', najiki_api_key_encrypted: encryptSecret(TENANT_KEY, GOOD_KEY) },
    { sharedApiKey: SHARED, secretsKey: OTHER_KEY }
  );
  assert.ok(!r.warnings.join(' ').includes(TENANT_KEY));
  assert.ok(!r.warnings.join(' ').includes(SHARED));
});

// ---------------------------------------------------------------------------
console.log('\n-- 6. keyHint --');
// ---------------------------------------------------------------------------
check('keyHint returns the last four', () => assert.equal(keyHint('abcdefgh1234'), '1234'));
check('keyHint is safe on short input', () => assert.equal(keyHint('ab'), 'ab'));
check('keyHint handles empty', () => assert.equal(keyHint(''), ''));

// ---------------------------------------------------------------------------
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.error(`\nFAILED:\n${failed.map((f) => `  - ${f.name}`).join('\n')}`);
  process.exit(1);
}
console.log('PASS: NaJiki per-SACCO credential custody');
