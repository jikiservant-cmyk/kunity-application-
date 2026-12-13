# NaJiki re-verification — what actually holds

Date: 2026-12-10 · Branch `arena/f29e873f-kunity-application`

Every claim below was re-checked against NaJiki's **current `main`** source
(`najiki-finance2`) and, where it concerns our own code, against this repo.
Where I could not verify something, it says so.

---

## 0. Live figures — RE-VERIFIED on the correct project

There are two Supabase projects on this account:

| Project | Status | Relevance |
|---|---|---|
| `idfesngzkzsybhgijnqs` | **INACTIVE** | no `kunity` access — the one I was reading earlier |
| `vzvtirgkjvhnnqwmpsbj` | **ACTIVE_HEALTHY** | **the real one** — `kunity` + `public` both present |

All figures below were re-measured on `vzvtirgkjvhnnqwmpsbj` on 2026-12-10.

| Claim | Verified value |
|---|---|
| `sacco` tenants | **2** — `kun-sac`, `lun-sac` ✅ |
| Tenants with their own API key | **0** ✅ |
| Tenants with their own webhook secret | **0** ✅ |
| `kunity.organizations` NaJiki columns | **1** — `najiki_api_key_encrypted`, migration 55 **APPLIED** ✅ (see §0b) |
| `kunity.process_najiki_webhook` | 7 args, live ✅ |
| `kunity.settle_payout_from_notification` | 5 args, live ✅ |
| `kunity.organizations` / payment_requests / withdrawal_payouts | 2 / 88 / 5 rows |

### New, and it changes the provisioning design

- **`kunity.payment_requests.external_reference` is NULL on all 88 rows.**
  Nothing writes it. My ownership proof read that column, so it could never
  find a reference and every provisioning attempt would have degraded to
  "authenticity-only" without anyone noticing. **Fixed.**
- **Our `internal_reference` values are not NaJiki's references.** They look
  like `SACCO-DEP-…` / `KUNITY-DEP-…` but they are Kunity's own keys.
- **`KUNITY-DEP-%` references DO exist in NaJiki** (45 rows in
  `public.payment_intents`), so those are real upstream references after all —
  the mistake was reading the wrong table, not the wrong prefix.
- The ownership proof now reads **`public.payment_intents`**, joined to
  `public.tenants` by the same `tenant.id = organization.id` rule used
  everywhere else. Verified live: `k-unity-sac` → `SACCO-DEP-5E9F9DA9-…`,
  `lun-sac` → none (so ownership genuinely cannot be proven for it yet).
- The join is done **in code, not as a `::uuid` cast in SQL**, because live has
  non-UUID tenant codes (`"BHL hospital"`) and a cast would throw.
- Naming inconsistency worth knowing: `public.tenants.code` for
  `k-unity-sac` is **`kun-sac`**, while its own tenant id is
  `486ef96a-…`. Do not assume the org code and tenant code match.

---

## 0b. Migration 55 applied to the live database — with before/after proof

Applied to `vzvtirgkjvhnnqwmpsbj` on 2026-12-10 as a **single committed
transaction** (one migration, `BEGIN … COMMIT`). It only runs
`ADD COLUMN IF NOT EXISTS` + `COMMENT` + `CREATE INDEX IF NOT EXISTS`.
There is no `UPDATE`, no `DROP`, no `ALTER TYPE`, no data rewrite.

### The change

| Object | Before | After |
|---|---|---|
| `kunity.organizations.najiki_api_key_encrypted` | absent | `text`, nullable, **all NULL** |
| `idx_organizations_has_najiki_key` | absent | present, partial `WHERE … IS NOT NULL` |
| Column comment | — | documents `v1.<iv>.<tag>.<ct>`, `KUNITY_SECRETS_KEY`, "never a plaintext credential" |

### Nothing else moved

| Invariant | Baseline | After |
|---|---|---|
| `kunity.organizations` row count | 2 | **2** ✅ |
| Org ids / codes / names | `486ef96a…`/`k-unity-sac`, `75a2df81…`/`lun-sac` | **identical** ✅ |
| `join_code`, `is_active`, `created_at` | — | **identical** ✅ |
| `updated_at` on both rows | `2026-06-10`, `2026-06-15` | **unchanged** — proves no UPDATE fired ✅ |
| `kunity` tables | 35 | **35** ✅ |
| `kunity` functions | 51 | **51** ✅ |
| `kunity` indexes | 65 | **66** (+1 = the new partial index) ✅ |
| RLS policies on `organizations` | 4 | **4** ✅ |
| Dependent views on `organizations` | 0 | **0** ✅ |
| Triggers on `organizations` | 2, both `AFTER INSERT` only | **unchanged**, an additive column cannot affect them ✅ |
| Rows with a key configured | 0 | **0** — nothing was backfilled ✅ |

*On checksums:* the whole-row `md5(string_agg(t::text))` necessarily changes when
a column is added, because `t::text` serialises the new NULL too. It went
`7ce1cdb4…` → `27d954d2…`. That is not a data change; the per-column comparison
above is the real evidence, and `updated_at` is untouched.

### Security did not regress

Column privileges after the migration, verbatim:

```
authenticated : SELECT (id)
authenticated : SELECT (name)
```

Byte-identical to baseline — **still only `id` and `name`**, and still **no
`anon` grants at all**. Checked explicitly with `has_column_privilege`:

| Role | reads `najiki_api_key_encrypted` |
|---|---|
| `anon` | **false** ✅ |
| `authenticated` | **false** ✅ |
| `service_role` | true (required — this is the only reader) |

So even if a ciphertext were ever written, it is not reachable from a browser
session. The RLS policy set is unchanged: three `no_insert/no_update/no_delete`
deny policies plus `organizations_select_own` for `authenticated`.

### The write path works, and was proven without persisting anything

A `BEGIN; UPDATE … SET najiki_api_key_encrypted='v1.probe.probe.probe'; SELECT …; ROLLBACK;`
round-trip showed the column accepts and returns a write (`1` row visible
inside the transaction). After the rollback: **2 rows, 0 configured** — the
probe left no trace.

### Post-migration test state

Identical to baseline: `tsc --noEmit` exit 0; `SKIP_LIVE=1 node scripts/run-tests.mjs`
→ **95 passed, 0 failed, 22 skipped, 2 known (119 files)**. The six NaJiki
credential suites pass individually: 8/8, 52/52, 18/18, 34/34, 20/20, 17/17.

> Run the full runner with `SKIP_LIVE=1`. Without it, 20 suites that need a
> bundler or a live server are executed anyway and fail — that is the runner's
> documented behaviour, not a regression, and it can easily be mistaken for one.

### Rollback

`supabase/rollbacks/55_najiki_per_tenant_credentials.down.sql` drops the index
and the column. Safe to run while every row is NULL; once a SACCO has a key,
dropping the column destroys that key and it must be re-entered.

---

## 1. CORRECTION — I told you the webhook payload carries no tenant. It does.

I said the NaJiki notification payload had no tenant identity, so
verification could not be tenant-aware. **That was wrong.**

NaJiki sends tenant identity on **both** notification types:

**Payout notification** (`payouts.ts → enqueuePayoutNotificationUnsafe`):
```
direction, payoutIntentId, reference, status, amount, currency,
providerPayoutId, failureReason, externalEntityId,
tenantId, tenantCode, fundingStatus, metadata
```

**Collection notification** (`payments.ts → enqueueWebhookNotification`):
```
paymentIntentId, reference, status, amount, currency, providerPaymentId,
failureReason, externalEntityId, tenantId, tenantCode,
paymentType, paymentTypeCode, metadata
```

This does **not** make the webhook safe today — see §3 — but it changes the
shape of the fix, and it removes one reason I gave you for the delay. I should
have read the payload builder before describing the payload.

---

## 2. VERIFIED TRUE — the things our code depends on

| Dependency | Verified in | Result |
|---|---|---|
| Signature format `t=<ms>,v=<lowercase hex HMAC-SHA256("<t>.<body>")>` | `notification-signature.ts` | ✅ matches our verifier |
| 5-minute skew window | `notification-signature.ts` (`maxSkewMs = 5*60*1000`) | ✅ matches our 5 min |
| Timestamp is inside the signed string | `buildNotificationHeaders` | ✅ replay protection real |
| Headers are `X-Najiki-Timestamp`, `X-Najiki-Signature`, `X-Najiki-Notification: true` | same | ✅ |
| Our 64-hex tightening cannot reject real traffic | `.digest('hex')` emits 64 lowercase hex | ✅ safe change |
| Payments GET enforces tenant scope | `payments/[reference]/route.ts` step 5 | ✅ `tenantKey && tenantId !== key.tenant → 404` |
| **Payouts** GET enforces tenant scope | `payouts/[reference]/route.ts` | ✅ **verified, not assumed** |
| The tenant check runs *after* the lookup | both GET handlers | ✅ confirms the flaw I fixed in provisioning |
| `metadata` round-trips to the partner | payout payload echoes `metadata` | ✅ so `kunityPayoutId` reaches us |

The ownership fix from last turn stands on verified ground: a per-tenant key
gets **200** on its own tenant's payment and **404** on a sibling's.

---

## 3. VERIFIED TRUE — and worse than I described: one 401 can break deliveries

I described our webhook's `NAJIKI_API_KEY` fallback as "legacy". **It is
load-bearing.** NaJiki signs with the secret it believes it shares with us; if
we don't hold that exact value, we answer 401 and NaJiki retries:

- **Collection path** (`postSignedPartnerWebhook`): retries with
  `signing.fallbacks` — which includes `application.apiKey` and any
  `internalSecretRef` env value.
- **Payout path**: for a tenant-signed notification, `candidates` is **empty** —
  *"A tenant that has its own secret gets exactly one candidate: itself."*

Consequence: for a tenant-signed **payout** notification, if our copy of that
tenant's secret is wrong or absent, we 401, NaJiki has no fallback, and after
`maxAttempts` the delivery is **`failed_exhausted`**. The payout then never
settles through the webhook and only the poller can rescue it.

**So the rollout risk is not "a hole stays open" — it is "we silently stop
receiving payouts for a SACCO."** That is a sharper reason to do the tenant
verification *before* distributing secrets than the one I gave you.

Also confirmed: once a tenant has its own secret, NaJiki signs with **only**
that (`fallbacks: []`, `source: 'tenant'`). The application secret becomes
useless for that tenant — deliberately.

---

## 4. VERIFIED TRUE — what a forged notification can and cannot do

| Forge | Result | Cost |
|---|---|---|
| `failed` on an already-`sent` payout | Refused: *"refusing to reverse a paid withdrawal"* | 0 |
| `success` on a parked payout | → `sent`; reconciliation for it stops | one stale queue row |
| `failed` on a pending payout | `reverse_failed_payout` → member refunded | one payout paid twice |

Collections remain **safe**: `process_najiki_webhook` fails closed on an amount
mismatch beyond ±0.01 (FIN-02, verified in `21_financial_integrity.sql`) and
returns *"Already processed"* for terminal rows. No balance can be inflated.

`settle_payout_from_notification` accepts `p_kunity_payout_id` and resolves with
`WHERE id = ...` and **no `organization_id` filter** — verified, zero matches
for `organization_id` in that file. So the payout id is a global handle, which
is why any valid signer can name any SACCO's payout.

---

## 5. What this means for the fix

My earlier proposal — *"verify with the shared secret, then also require the
tenant's secret"* — was built on the false premise that the payload has no
tenant. The correct design, given what the payload actually contains:

1. Read `tenantCode` (or `tenantId`) from the body.
2. Resolve that tenant's stored webhook secret.
3. **Try the tenant secret first, then the application secret.** NaJiki signs
   with exactly one, so trying both candidates is the whole verification.
4. Refuse if neither verifies.

That closes cross-tenant forgery as soon as every SACCO has its own secret —
because a signer holding SACCO B's secret cannot produce a signature that
verifies against SACCO A's secret.

**Bonus invariant worth adding regardless:** the payload's `tenantCode` must
match the tenant that owns the payout row being settled. That is a cheap
consistency check that catches mislabelled forgeries and misrouted legitimate
notifications, and it works **today**, without any per-tenant secret.

### Status: BUILT (this branch)

Both parts are implemented, and the §5 design is what shipped:

- `lib/payments/webhook-tenant-verifier.ts` — reads `tenantCode`/`tenantId`,
  resolves `public.tenants.webhook_secret_encrypted` for that tenant, tries the
  tenant secret first and then the application secret, and refuses if neither
  verifies.
- `app/api/webhooks/najiki/route.ts` — the local single-secret verifier is
  **gone**; the route calls the tenant-aware one. The payout branch now compares
  the body's tenant against the organization that owns the payout row and
  returns **403** on a mismatch.
- `test/pentest-tenant-webhook-verifier-tests.mjs` — **29/29**, including the
  cross-tenant forgery itself.
- `test/pentest-najiki-webhook-tests.mjs` — **24/24**. Sections 3 and 4 of this
  suite used to assert the vulnerability as passing checks ("the receiver
  resolves ONE secret, not one per SACCO"). They are inverted into regression
  guards that must never become true again.

Two properties are deliberately preserved, because getting them wrong is worse
than the bug being fixed:

1. **The application secret still verifies.** Every tenant has no secret today,
   so if this stopped, NaJiki's empty payout fallback list would turn each 401
   into `failed_exhausted` and that SACCO would silently stop receiving payouts.
2. **An undecryptable tenant secret degrades instead of failing.** A rotated
   `KUNITY_SECRETS_KEY` must not take the whole webhook down; we fall back to the
   application secret (the pre-existing behaviour) and log a warning.

---

## 6. Rollout ordering — revised

Because of §3:

1. ~~Do not distribute per-tenant webhook secrets before the tenant-aware
   verifier exists.~~ **The verifier now exists (§5), so this prerequisite is
   met.** The ordering below still applies: provision secrets one SACCO at a
   time and confirm delivery before moving on. Note that there is still **no
   endpoint to issue a per-tenant webhook secret** — NaJiki's
   `generateTenantWebhookSecret()` has no API surface — so this remains a
   manual, deliberate step rather than a rollout button.
2. API keys (already shipped) are unaffected — they authenticate inbound calls
   and have no bearing on webhook delivery. **Migration 55 is now applied
   (§0b), so per-SACCO API keys can be entered in the admin UI today.** All
   existing rows are NULL, so every SACCO still uses the shared
   `NAJIKI_API_KEY` until someone sets its own — the rollout is opt-in per
   SACCO and needs no cutover.
3. Order: tenant-aware verifier → provision secrets one SACCO at a time →
   confirm delivery in `payoutNotification` before the next.
