/**
 * Per-SACCO NaJiki credentials: encryption and resolution in one module.
 *
 * WHY ONE FILE, AND WHY ZERO IMPORTS
 * ----------------------------------
 * Every lib/ module this repo loads from `node test/*.mjs` has no sibling
 * imports (loan-form-policy.ts, najiki-url.ts, sms-segments.ts, validators.ts —
 * all zero). That is not a style preference: tsconfig uses
 * `moduleResolution: "bundler"`, so tsc and Next accept an extensionless
 * specifier, but Node's bare ESM loader does not, and Node also cannot import a
 * `.ts` specifier (TS5097) unless `allowImportingTsExtensions` is turned on for
 * the whole project. Rather than change the compiler settings of an entire
 * application to suit two files, this module stays self-contained and importable
 * exactly the way the existing tested modules are.
 *
 * WHAT IT DOES
 * ------------
 *   1. AES-256-GCM custody of the credential we must be able to replay.
 *   2. Deciding WHICH credential a request uses.
 *
 * WHY NOT HASH THE CREDENTIAL
 * ---------------------------
 * `lib/api-keys.ts` stores a one-way SHA-256 of Kunity's own outbound keys, and
 * that is right: we only ever *verify* those. A NaJiki API key is the opposite —
 * we must present it as `Authorization: Bearer <key>` on every deposit, payout,
 * SMS send and status lookup, so it has to be recoverable. A hash cannot be sent.
 *
 * NAJIKI'S OWN RULE, WHICH THE RESOLVER MIRRORS
 * ---------------------------------------------
 * `najiki-finance2/src/lib/outbound-signing.ts` sets the precedent for how a
 * tenant-scoped credential must behave:
 *
 *   1. A tenant's own credential wins outright. Nothing else is offered as an
 *      alternative — offering the shared one would leave the shared key valid,
 *      which is the whole thing being closed.
 *   2. A tenant with no credential uses the shared one, and *says so* in the
 *      log, because every existing tenant is in that state and silently changing
 *      what is on the wire would break working deployments.
 *   3. A credential that exists but cannot be read is NOT a fallback trigger.
 *      Resolution stops and the caller refuses. Falling back there would
 *      quietly re-share the key an operator was trying to scope.
 *
 * Rule 3 is the one worth arguing about, and it is the right call: a SACCO that
 * has been cut over to its own key and then hits a decryption problem should fail
 * loudly, not silently transact as if it were still on the shared key.
 *
 * THERE IS DELIBERATELY NO "PREVIOUS KEY"
 * ---------------------------------------
 * NaJiki authenticates a tenant against a single `tenants.api_key_hash`, so there
 * is never an interval in which both an old and a new key are accepted. A
 * dual-key rotation window would model a state that cannot occur upstream, and
 * its only possible test could not be made to pass honestly. Rotation is:
 * write the new key, confirm it works — the old one is already dead at NaJiki.
 *
 * BACKWARD COMPATIBILITY
 * ----------------------
 * With the column NULL — the state of every row today — this returns the shared
 * key with source `application`, byte-identical to the previous behaviour of
 * `process.env.NAJIKI_API_KEY`. No SACCO is reconfigured by deploying this file.
 */

import crypto from 'crypto';

// ===========================================================================
// 1. Custody: AES-256-GCM
// ===========================================================================
//
// WHY GCM AND NOT CBC: GCM authenticates. A ciphertext that has been tampered
// with fails to open rather than decrypting to garbage we would then send
// upstream as a credential. "Someone edited the row" becomes a loud error
// instead of a confusing 401 from NaJiki.
//
// KEY CUSTODY: `KUNITY_SECRETS_KEY` is ours. NaJiki encrypts its own copy under
// its own `APP_ENCRYPTION_KEY`, which we do not hold and must not: sharing a
// decryption key would re-couple the two services in exactly the way this work
// is un-coupling. There is no fallback secret — if the key is absent, both
// encryption and decryption throw, because silently storing or reading a
// credential under a guessed key is worse than refusing.
//
// FORMAT: v1.<iv-b64url>.<tag-b64url>.<ciphertext-b64url>
// The version prefix lets a future primitive change be detected, and the fixed
// first field means a plaintext value accidentally stored here can never be
// mistaken for ciphertext.

const VERSION = 'v1';
const IV_BYTES = 12; // GCM standard nonce length
const TAG_BYTES = 16;
const KEY_BYTES = 32; // AES-256

export class SecretsKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretsKeyError';
  }
}

export class DecryptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DecryptError';
  }
}

/**
 * Read and validate `KUNITY_SECRETS_KEY`.
 *
 * Accepts base64url or hex so an operator can paste whichever their secret
 * manager produced, but the length must be exactly 32 bytes — AES-256 has no
 * other valid key size, and Node's "short key" error is far less clear than
 * naming the variable that is wrong.
 */
export function loadSecretsKey(raw: string | undefined | null = process.env.KUNITY_SECRETS_KEY): Buffer {
  const value = String(raw ?? '').trim();
  if (!value) {
    throw new SecretsKeyError(
      'KUNITY_SECRETS_KEY is not configured. Per-SACCO NaJiki credentials cannot be encrypted or read. ' +
        'Set it to 32 bytes (openssl rand -base64 32). SACCOs without their own key are unaffected.'
    );
  }

  const key = /^[0-9a-fA-F]{64}$/.test(value) ? Buffer.from(value, 'hex') : Buffer.from(value, 'base64url');

  if (key.length !== KEY_BYTES) {
    throw new SecretsKeyError(
      `KUNITY_SECRETS_KEY must decode to exactly ${KEY_BYTES} bytes for AES-256; got ${key.length}. ` +
        'Generate one with: openssl rand -base64 32'
    );
  }
  return key;
}

/** True when a usable key is configured. Lets callers degrade instead of throwing at import time. */
export function secretsKeyConfigured(raw: string | undefined | null = process.env.KUNITY_SECRETS_KEY): boolean {
  try {
    loadSecretsKey(raw);
    return true;
  } catch {
    return false;
  }
}

/**
 * Encrypt a credential for storage.
 *
 * A fresh random IV per call is mandatory: GCM catastrophically leaks the XOR of
 * two plaintexts if an IV is ever reused under the same key.
 */
export function encryptSecret(plaintext: string, keyRaw?: string | null): string {
  const key = loadSecretsKey(keyRaw === undefined ? undefined : keyRaw);
  const text = String(plaintext ?? '');
  if (!text) {
    // Storing "" would produce a valid ciphertext that decrypts to nothing and
    // later looks like "configured but blank". Refuse at write time instead.
    throw new DecryptError('Refusing to encrypt an empty secret');
  }

  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return [VERSION, iv.toString('base64url'), tag.toString('base64url'), ciphertext.toString('base64url')].join('.');
}

/**
 * Decrypt a stored credential.
 *
 * Every failure mode throws `DecryptError` with a distinct message: "not
 * ciphertext", "wrong key", "tampered" and "malformed" are different operational
 * problems, and collapsing them into one message is how a rotated key gets
 * diagnosed as a corrupt row for an afternoon.
 */
export function decryptSecret(stored: string | null | undefined, keyRaw?: string | null): string {
  const value = String(stored ?? '').trim();
  if (!value) throw new DecryptError('No stored secret to decrypt');

  const parts = value.split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new DecryptError(
      'Stored value is not a v1 ciphertext. If this column holds a plaintext credential it must be ' +
        're-saved through the encryption path; it will not be used as-is.'
    );
  }

  const [, ivPart, tagPart, ctPart] = parts;
  const iv = Buffer.from(ivPart, 'base64url');
  const tag = Buffer.from(tagPart, 'base64url');
  const ciphertext = Buffer.from(ctPart, 'base64url');

  if (iv.length !== IV_BYTES) throw new DecryptError(`Stored secret has a ${iv.length}-byte IV, expected ${IV_BYTES}`);
  if (tag.length !== TAG_BYTES) throw new DecryptError(`Stored secret has a ${tag.length}-byte tag, expected ${TAG_BYTES}`);

  const key = loadSecretsKey(keyRaw === undefined ? undefined : keyRaw);

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    // Node throws the same "Unsupported state or unable to authenticate data"
    // for a wrong key and for a tampered ciphertext. Both mean: do not use this
    // value, and do not fall back to the shared key.
    throw new DecryptError(
      'Stored secret could not be authenticated — either KUNITY_SECRETS_KEY is not the key that wrote it, ' +
        'or the stored value was modified. Refusing to use it.'
    );
  }
}

/** Last four characters, for logs and screens. Never enough to use. */
export function keyHint(plaintext: string): string {
  const text = String(plaintext ?? '');
  return text.length <= 4 ? text : text.slice(-4);
}

// ===========================================================================
// 2. Resolution: which credential does this SACCO use?
// ===========================================================================

export type NajikiCredentialSource = 'tenant' | 'application' | 'none';

export interface NajikiCredentialResolution {
  /** The Bearer token to send, or null when nothing usable exists. */
  apiKey: string | null;
  source: NajikiCredentialSource;
  /** Non-fatal problems the operator should see in the log. */
  warnings: string[];
  /** Last 4 characters, for logs. Safe to print; the key is not. */
  hint?: string;
  /** Set when a tenant key was found but could not be used (rule 3). */
  refused?: boolean;
}

/** The columns of kunity.organizations this module reads. */
export interface OrganizationCredentialRow {
  id?: string | null;
  name?: string | null;
  code?: string | null;
  najiki_api_key_encrypted?: string | null;
}

/**
 * Tenants already told they are on the shared key.
 *
 * Same reasoning as NaJiki's `WARNED_TENANTS`: this runs on every deposit,
 * payout and SMS send, so warning per request would bury every other warning.
 * Bounded so an unbounded Set keyed on database strings is not a slow leak.
 */
const WARNED_SHARED = new Set<string>();
const MAX_WARNED = 1000;

/** Exposed for tests: forget which tenants have been warned about. */
export function resetTenantCredentialWarnings(): void {
  WARNED_SHARED.clear();
}

export interface ResolveOptions {
  /** `process.env.NAJIKI_API_KEY`. Injected so behaviour is testable without env mutation. */
  sharedApiKey?: string | null;
  /** Injectable for tests. Defaults to `process.env.KUNITY_SECRETS_KEY`. */
  secretsKey?: string | null;
}

function decryptCandidate(
  ciphertext: string,
  organization: OrganizationCredentialRow,
  secretsKey: string | null | undefined
): { apiKey: string | null; warning?: string } {
  const label = organization.code ?? organization.id;
  try {
    const value = decryptSecret(ciphertext, secretsKey);
    const trimmed = value.trim();
    if (!trimmed) {
      return {
        apiKey: null,
        warning: `[najiki-credentials] org=${label} key decrypted to an empty string. Treating it as unreadable, not as absent.`,
      };
    }
    return { apiKey: trimmed };
  } catch (error) {
    return {
      apiKey: null,
      warning:
        `[najiki-credentials] org=${label} key cannot be decrypted ` +
        `(${error instanceof Error ? error.message : 'decrypt failed'}). Refusing rather than falling back to ` +
        'the shared NAJIKI_API_KEY — the SACCO has been cut over and must not silently transact as shared.',
    };
  }
}

/**
 * Resolve the credential for one SACCO.
 *
 * `organization` is the row from `kunity.organizations` for the org the request
 * belongs to. Callers must pass the SERVER-resolved organization, never a
 * client-supplied one.
 */
export function resolveNajikiCredential(
  organization: OrganizationCredentialRow | null | undefined,
  options: ResolveOptions = {}
): NajikiCredentialResolution {
  // `??` and not `||`: an explicit `''` from a caller means "treat the shared key
  // as empty" and must stay empty, while `undefined` means "I did not pass one,
  // use the environment". Collapsing the two is what made the payout path see an
  // empty key while NAJIKI_API_KEY was set.
  const sharedApiKey = String(options.sharedApiKey ?? process.env.NAJIKI_API_KEY ?? '').trim();
  const warnings: string[] = [];
  const org = organization ?? null;
  const label = org?.code ?? org?.id ?? 'unknown';

  // ── 1. A SACCO's own key wins outright ────────────────────────────────────
  //
  // `!== null && !== undefined`, NOT a truthiness test. An empty-string column is
  // a value someone wrote — a blanked provisioning script, a partial restore, a
  // hand-run UPDATE — and it must be treated as a BROKEN credential, not as
  // "never configured". With a truthiness test, `''` fell through to the shared
  // key, which is exactly the silent downgrade this whole feature exists to
  // prevent: a cut-over SACCO would keep transacting on the shared credential
  // and nothing would say so. The pentest suite catches this.
  const stored = org?.najiki_api_key_encrypted;
  if (org && stored !== null && stored !== undefined) {
    const primary = decryptCandidate(stored, org, options.secretsKey);
    if (primary.apiKey) {
      return { apiKey: primary.apiKey, source: 'tenant', warnings, hint: keyHint(primary.apiKey) };
    }
    if (primary.warning) warnings.push(primary.warning);

    // Rule 3: the SACCO has a key we cannot read. Refuse.
    return { apiKey: null, source: 'none', warnings, refused: true };
  }

  // ── 2. No own key: the shared one, said out loud ──────────────────────────
  //
  // Note what this returns when `sharedApiKey` is EMPTY: `source: 'application'`
  // with `apiKey: ''`. That is deliberate, and it is not the same thing as the
  // refusal in rule 3.
  //
  // An empty shared key means "no per-SACCO credential configured", which is the
  // pre-existing state of the world. Whether that is fatal was always decided by
  // the CALLER — najiki-payout.ts, lib/sms.ts and payments/intent each already
  // check their own configuration and refuse with their own message. Making this
  // function fold "no env var" into `refused` silently changed that contract: a
  // unit test that never sets NAJIKI_API_KEY started refusing to send, when the
  // previous code eagerly sent and let the provider answer. A credential *lookup*
  // must not change who is responsible for credential *presence*.
  //
  // Rule 3 remains a hard refusal, because that case is new: the SACCO has been
  // cut over to its own key, so falling back would defeat the isolation.
  if (!WARNED_SHARED.has(label)) {
    warnings.push(
      `[najiki-credentials] org=${label} has no NaJiki key of its own — using the shared NAJIKI_API_KEY, ` +
        'which every SACCO shares. Set a per-SACCO key to scope it.'
    );
    if (WARNED_SHARED.size >= MAX_WARNED) WARNED_SHARED.clear();
    WARNED_SHARED.add(label);
  }
  return {
    apiKey: sharedApiKey,
    source: 'application',
    warnings,
    hint: sharedApiKey ? keyHint(sharedApiKey) : undefined,
  };
}

/**
 * Read a SACCO's credential column and resolve its key.
 *
 * `db` is a service-role client and `organizationId` is the SERVER-resolved
 * organization, never a client-supplied one.
 *
 * A failed read is logged and then resolution proceeds with `organization: null`,
 * which yields the shared key — the behaviour every SACCO has today. That is
 * deliberate: a transient settings-read failure must not stop a member from
 * depositing, and reading the tenant row is only an *optimisation* over the
 * shared credential, never a new gate. Failing closed on the read would take the
 * payment path offline for a reason a member cannot act on.
 *
 * A SACCO that HAS been cut over is still protected: its column is non-null, so
 * resolution reaches rule 3 and refuses rather than using the shared key.
 *
 * Typed `any` for the client on purpose — this module must not import the
 * Supabase client, for the loader reason in the header.
 */
export async function resolveNajikiCredentialForOrganization(
  db: any,
  organizationId: string | null | undefined,
  options: ResolveOptions = {}
): Promise<NajikiCredentialResolution> {
  const sharedApiKey = options.sharedApiKey ?? process.env.NAJIKI_API_KEY ?? '';
  const orgId = String(organizationId ?? '').trim();

  if (!orgId || !db) {
    return resolveNajikiCredential(null, { ...options, sharedApiKey });
  }

  try {
    const { data, error } = await db
      .schema('kunity')
      .from('organizations')
      .select('id, name, code, najiki_api_key_encrypted')
      .eq('id', orgId)
      .maybeSingle();

    if (error) {
      console.error(
        `[najiki-credentials] could not read kunity.organizations for org=${orgId}: ${error.message}. ` +
          'Falling back to the shared credential; this SACCO will not use a per-tenant key this request.'
      );
      return resolveNajikiCredential(null, { ...options, sharedApiKey });
    }

    return resolveNajikiCredential(data ?? null, { ...options, sharedApiKey });
  } catch (e) {
    console.error(
      `[najiki-credentials] credential read threw for org=${orgId}: ${e instanceof Error ? e.message : e}. ` +
        'Falling back to the shared credential.'
    );
    return resolveNajikiCredential(null, { ...options, sharedApiKey });
  }
}
