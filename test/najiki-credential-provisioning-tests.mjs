/**
 * The provisioning route: /api/admin/najiki-credential
 *
 * WHY THIS FILE EXISTS
 *   Storage (lib/payments/tenant-credentials.ts) is tested thoroughly. This tests
 *   the thing that can undo it: the endpoint an admin calls to install a key.
 *   Its failure modes are not crashes, they are a key ending up somewhere it can
 *   be read, a SACCO being pointed at another SACCO's key, or a working SACCO
 *   being taken down by a key that was never verified.
 *
 * The route imports next/server, so it is analysed as source rather than called:
 * every assertion below checks a rule that is visible in the file, and names the
 * rule so a future edit that drops it fails here.
 *
 * Run: node test/najiki-credential-provisioning-tests.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = readFileSync(join(ROOT, 'app/api/admin/najiki-credential/route.ts'), 'utf8');

let passed = 0;
let failed = 0;
const check = (name, fn) => {
  try {
    fn();
    console.log(`  ok - ${name}`);
    passed++;
  } catch (e) {
    console.log(`  FAIL - ${name}\n      ${e.message}`);
    failed++;
  }
};

console.log('najiki credential provisioning route');

// ---------------------------------------------------------------- disclosure --
check('the plaintext key is never returned in a response body', () => {
  // The only place `candidate` may appear in a response is a four-character hint.
  assert.ok(!/NextResponse\.json\(\s*\{[^}]*apiKey\s*:/s.test(SRC), 'a response included an apiKey field');
  assert.ok(!/NextResponse\.json\(\s*\{[^}]*ciphertext/s.test(SRC), 'a response included the ciphertext');
  // The hint must be sliced, never the whole value.
  assert.ok(/slice\(-4\)/.test(SRC), 'the hint is not truncated to 4 characters');
});

check('readState never selects a decrypted value into the response', () => {
  const fn = SRC.slice(SRC.indexOf('async function readState'), SRC.indexOf('/**', SRC.indexOf('async function readState')));
  assert.ok(!/return\s*\{[^}]*ciphertext/s.test(fn), 'readState leaked the ciphertext');
  assert.ok(!/return\s*\{[^}]*najiki_api_key_encrypted\s*:/s.test(fn), 'readState returned the column verbatim');
});

check('audit details never contain the key, only a hint', () => {
  const audits = SRC.match(/logAudit\([\s\S]*?\);/g) || [];
  assert.ok(audits.length >= 2, 'expected audit entries for set and clear');
  for (const a of audits) {
    assert.ok(!/apiKey\s*:/.test(a), 'an audit entry passed the raw apiKey');
    assert.ok(!/candidate\s*[,}]/.test(a), 'an audit entry passed the candidate unconditionally');
    assert.ok(/slice\(-4\)|reverted_to/.test(a), 'an audit entry recorded neither a hint nor the reverted state');
  }
});

// ------------------------------------------------------------- authorization --
check('requires an admin token before doing anything', () => {
  assert.ok(/if \(!token\)/.test(SRC), 'no token presence check');
  assert.ok(/verifyAdminAndTenant/.test(SRC), 'does not verify the admin');
});

check('a SACCO admin can only touch their OWN organization', () => {
  // The body's organizationId must only be honoured for a global admin.
  assert.ok(
    /const targetOrgId = adminAuth\.isGlobalAdmin\s*\?\s*organizationId \|\| adminAuth\.tenantId\s*:\s*adminAuth\.tenantId/.test(SRC),
    'targetOrgId no longer pins a SACCO admin to their own tenant'
  );
});

check('is rate limited', () => {
  assert.ok(/apiLimiter\.check/.test(SRC), 'no rate limit on a credential endpoint');
});

check('action is an explicit allowlist, not a passthrough', () => {
  assert.ok(/\['get', 'set', 'clear'\]\.includes\(action\)/.test(SRC), 'action is not allowlisted');
});

// ----------------------------------------------------------- no silent switch --
check('replacing an existing key requires explicit confirmation', () => {
  assert.ok(/confirmReplace/.test(SRC), 'no confirmation flag');
  assert.ok(/needsConfirmation: 'replace'/.test(SRC), 'replacement does not signal that it needs confirming');
  assert.ok(/status: 409/.test(SRC), 'replacement without confirmation is not refused with 409');
});

// The `set` branch only. `action === 'clear'` legitimately updates the column
// earlier in the file, so a naive indexOf('.update({') finds the wrong one.
const SET_BRANCH = SRC.slice(SRC.indexOf("// -------------------------------------------------------------------- set --"));

check('the key is verified with NaJiki BEFORE it is written', () => {
  const verifyAt = SET_BRANCH.indexOf('await verifyKeyForTenant(');
  const writeAt = SET_BRANCH.indexOf('najiki_api_key_encrypted: ciphertext');
  assert.ok(verifyAt > -1, 'no verification step in the set branch');
  assert.ok(writeAt > -1, 'no write step in the set branch');
  assert.ok(verifyAt < writeAt, 'the key is written before it is verified — a bad key would take a SACCO down');
});

check('a rejected key changes nothing', () => {
  const block = SET_BRANCH.slice(SET_BRANCH.indexOf('const verdict = await verifyKey'), SET_BRANCH.indexOf('const ciphertext'));
  assert.ok(/if \(!verdict\.ok\)/.test(block), 'a failed verification does not return early');
  assert.ok(/return NextResponse\.json/.test(block), 'a failed verification does not respond without writing');
});

check('refuses to store anything when custody is not configured', () => {
  assert.ok(/if \(!secretsKeyConfigured\(\)\)/.test(SRC), 'no custody guard before writing');
  const at = SET_BRANCH.indexOf('if (!secretsKeyConfigured())');
  const writeAt = SET_BRANCH.indexOf('najiki_api_key_encrypted: ciphertext');
  assert.ok(at > -1 && at < writeAt, 'the custody guard runs after the write');
});

check('reads back what it wrote, so a wrong custody key is caught immediately', () => {
  assert.ok(/round-trip failed/.test(SRC), 'no read-back verification after writing');
});

// --------------------------------------------------------------- input hygiene --
check('rejects a key with whitespace, which would be sent verbatim', () => {
  assert.ok(/\\s\/\.test\(candidate\)/.test(SRC) || /\/\\s\/\.test\(candidate\)/.test(SRC), 'no whitespace rejection');
});

check('bounds the key length', () => {
  assert.ok(/MIN_KEY_LENGTH/.test(SRC) && /MAX_KEY_LENGTH/.test(SRC), 'key length is unbounded');
  assert.ok(/candidate\.length < MIN_KEY_LENGTH/.test(SRC), 'no lower bound check');
});

check('encrypts before storing, never writes plaintext', () => {
  assert.ok(/const ciphertext = encryptSecret\(candidate\)/.test(SRC), 'the key is not encrypted before storage');
  const writeBlock = SET_BRANCH.slice(SET_BRANCH.indexOf('const ciphertext'));
  assert.ok(!/najiki_api_key_encrypted:\s*candidate/.test(writeBlock), 'the plaintext candidate is written to the column');
  assert.ok(/najiki_api_key_encrypted:\s*ciphertext/.test(writeBlock), 'the ciphertext is not what is written');
});

check('clearing writes NULL, not an empty string', () => {
  // An empty string would be treated as a broken credential (see the pentest
  // suite), so "remove" must set NULL or the SACCO stays refused.
  assert.ok(/najiki_api_key_encrypted:\s*null/.test(SRC), 'clear does not write NULL');
});

// ---------------------------------------------------------------- verification --
check('verification treats 401/403 as a rejected key', () => {
  const fn = SRC.slice(SRC.indexOf('async function probeReference'), SRC.indexOf('export async function POST'));
  assert.ok(/authProbe\.status === 401 \|\| authProbe\.status === 403/.test(fn), 'auth failures are not detected');
});

check('proof of OWNERSHIP is required, not just authenticity', () => {
  // The round-2 flaw: a 404 on a bogus reference means "key is valid", and that
  // was mistaken for "key belongs to this SACCO". A 404 on the SACCO's OWN
  // reference must now be a rejection, because a per-tenant key only sees its
  // own tenant's payments.
  const fn = SRC.slice(SRC.indexOf('async function verifyKeyForTenant'), SRC.indexOf('export async function POST'));
  assert.ok(/ownership\.status === 404[\s\S]{0,400}ok: false/.test(fn), 'a 404 on the SACCO own payment is not treated as a wrong-SACCO key');
  assert.ok(/proof: 'tenant'/.test(fn), 'ownership proof is not distinguished from authenticity-only');
});

check('a 5xx during verification does not save', () => {
  const fn = SRC.slice(SRC.indexOf('async function verifyKeyForTenant'), SRC.indexOf('export async function POST'));
  assert.ok(/authProbe\.status >= 500[\s\S]{0,200}ok: false/.test(fn), 'a provider outage could still save the key');
});

check('verification is bounded by a timeout', () => {
  assert.ok(/AbortSignal\.timeout/.test(SRC), 'verification can hang forever');
});

console.log(`\n${passed}/${passed + failed} checks passed`);
if (failed) {
  console.log(`\nFAILED: ${failed}`);
  process.exit(1);
}
console.log('PASS: credential provisioning');
