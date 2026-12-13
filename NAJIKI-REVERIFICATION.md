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
| `kunity.organizations` NaJiki columns | **none** — migration 55 **not applied** ✅ |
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

---

## 6. Rollout ordering — revised

Because of §3:

1. **Do not distribute per-tenant webhook secrets before the tenant-aware
   verifier exists.** Otherwise a wrong or missing secret silently stops that
   SACCO's payout notifications.
2. API keys (already shipped) are unaffected — they authenticate inbound calls
   and have no bearing on webhook delivery.
3. Order: tenant-aware verifier → provision secrets one SACCO at a time →
   confirm delivery in `payoutNotification` before the next.
