# NaJiki re-verification — what actually holds

Date: 2026-12-10 · Branch `arena/f29e873f-kunity-application`

Every claim below was re-checked against NaJiki's **current `main`** source
(`najiki-finance2`) and, where it concerns our own code, against this repo.
Where I could not verify something, it says so.

---

## 0. One thing I could not verify

**The live database is unreachable.** The Supabase project
`idfesngzkzsybhgijnqs` reports status **`INACTIVE`** and every query returns
`Database is possibly not accessible at the moment`.

So these earlier figures are **stale — do not treat them as current:**

| Claim | Status |
|---|---|
| `sacco` application has 2 tenants (`kun-sac`, `lun-sac`) | ⚠️ unverified (measured earlier) |
| 0 of 38 tenants have their own API key | ⚠️ unverified (earlier) |
| 0 tenants have their own webhook secret | ⚠️ unverified (earlier) |
| migration 55 not applied | ⚠️ unverified — **re-check before provisioning** |

Nothing in the code changed because of this; only my confidence in the rollout
numbers. Restore the project and I will re-run them.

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
