# Round 20 — Is the app actually connected to NaJiki?

Branch `arena/2b69cac1-kunity-application`, commit `2fb3d7e`.

You asked for a straight answer. Here it is, with the caveats stated plainly.

---

## The honest answer

**The integration is correct and thoroughly verified. It is not yet "seamlessly
live", for reasons that are configuration and operations, not code.**

The distinction matters:

| | Status |
| --- | --- |
| Payloads match NaJiki's schemas | ✅ verified against their real Zod schemas |
| Webhook accepted over real HTTP by the compiled server | ✅ verified this round |
| Signatures enforced (wrong secret / replay / tamper) | ✅ verified over HTTP |
| Payout notifications routed and settled | ✅ verified over HTTP **and** against live rows |
| Lost-webhook recovery | ✅ built and verified this round |
| **The env vars are set in your deployment** | ❓ **I cannot see your host** |
| **NaJiki has your webhook URL** | ❓ registered on their side |
| **A scheduler calls `/api/cron/payouts`** | ❌ **nothing does this yet** |

---

## What I did differently this round

Every previous suite stubbed the database in-process and imported the route as a
module. That proves the handler's logic — not that Next resolves the route, not
that the compiled server answers. Round 18's false finding came from exactly
that gap.

So this round I built the app and drove **the real server over a real socket**:

```
next start  ->  POST /api/webhooks/najiki  ->  mock Supabase records the RPC
```

`test/najiki-http-connectivity-test.mjs`, 17 assertions:

| case | result |
| --- | --- |
| correctly signed deposit | 200, reaches `process_najiki_webhook` |
| reference / amount / paymentType survive bundling | ✅ |
| wrong secret | 401 |
| replayed 6 minutes later | 401 |
| body altered after signing | 401 |
| payout notification | `settle_payout_from_notification`, **not** the collections RPC |
| SMS delivery update | 200, no ledger RPC |
| cron, no / wrong secret | 401 |
| cron, **correct** secret | 200 |

That last row is a permanent guard on round 18's retracted claim.

---

## Three gaps this exposed

### 1. The tenant uuid fallback was still live in three files

Round 17 said it had removed "send the organization uuid as a `tenantCode`". It
had removed it from two routes. Still present in:

```ts
// app/api/payments/[intentId]/route.ts
let tenantCode: string = requestRecord.organization_id;
if (tenantRow?.code) tenantCode = tenantRow.code;

// app/api/admin/sms/topup/confirm/route.ts
const najikiTenantCode: string = tenantRow?.code || tenantId;

// lib/sms.ts — public.tenants lookup + a global NAJIKI_TENANT_CODE
```

NaJiki cannot resolve a uuid as a tenant code (the real one is `kun-sac`). Each
turned a missing mapping into an opaque 404/400 from NaJiki. All three now use
`resolveNajikiTenantCode` and refuse with **503** when unmapped.

### 2. A lost webhook meant the member was never credited

NaJiki's notification is the primary path, and it can be lost: their retry worker
gives up after `maxAttempts`, and it is never delivered at all if the webhook URL
was undiscoverable (baseUrl unset, or rejected by their SSRF check).

The old answer to *"NaJiki says paid, our ledger says pending"* was to report
`processing` forever. A member could pay, be debited, and never be credited —
with the UI showing a spinner that never resolves.

`/api/payments/[intentId]` now replays the completion through the **same**
`process_najiki_webhook` when the gateway reports success and the ledger does
not. Not a second credit implementation — same function, same amount/type checks,
same idempotency.

Verified on a real intent row (700, `pending`):

```
first replay  -> credited, journal written, savings 4000 -> 4700
second replay -> "Already processed", savings stays 4700
```

### 3. A replayed payout success could abort on a CHECK constraint

`settle_payout_from_notification` set `status='sent'` unconditionally. On a replay
that re-stamps `sent_at` (moving the time the member was paid), and if
`provider_ref` were absent it violates `withdrawal_payouts_sent_chk`
(`sent ⇒ provider_ref NOT NULL`) — aborting the call with a raw constraint error
instead of doing nothing.

Verified on a real payout row: replay now returns `already_settled: true`,
`sent_at` **unchanged**, no error.

The database was restored to baseline after every test: `savings 4000`, zero
loans / payouts / test rows, `withdraw.enabled` removed.

---

## So — can it take payments tomorrow?

**Technically, yes.** The money paths are correct: deposits post balanced journals,
loan repayments no longer get dropped, withdrawals can be paid and reversed
exactly once, payouts settle from notifications *or* by polling, ambiguity never
double-pays, and a lost notification can be recovered.

**Operationally, not yet.** Before it touches real money:

1. **Set the environment.** `NAJIKI_API_URL`, `NAJIKI_API_KEY`,
   `NAJIKI_WEBHOOK_SECRET`, and `CRON_SECRET`. I cannot see your host; if any is
   missing the app fails closed with a clear message rather than guessing.
   In this workspace none are set.

2. **Register the webhook URL with NaJiki.** If their `application.baseUrl` is
   unset — or points somewhere their SSRF guard rejects — they never deliver and
   every payment depends on the recovery path (which works, but is a fallback).

3. **Schedule `/api/cron/payouts`.** Nothing calls it. Withdrawal settlement now
   has two paths, so this is a backstop — but a lost notification still needs it,
   and an ambiguous payout currently has no other way to resolve.

4. **Decide on `withdraw.enabled`,** which is **false** on the live SACCO.
   Withdrawals are switched off. That is a product decision.

5. **Loan disbursement still does not pay the member's phone.**
   `kunity.disburse_loan_atomic` credits the internal wallet only. Still needs
   your call.

6. **The live NaJiki call itself has never been made from here** — no network
   route to a NaJiki deployment, and no credentials. Everything above is verified
   against their source, their schemas, their signer, and a real build; the
   first production call will be the first production call.

---

## Suites

| suite | result |
| --- | --- |
| `live-pack-verify` | **234/234** |
| `najiki-http-connectivity-test` (new, opt-in) | **17/17** |
| `najiki-webhook-e2e-tests` | 30/30 |
| `najiki-payload-contract-tests` | 65/65 |
| `payout-dispatcher-tests` | 54/54 |
| `money-engine-round10-tests` | 91/91 |
| `money-engine-attack-tests` | 68/68 |
| `money-engine-pentest-tests` | 27/27 |
| `withdrawal-settings-tests` | 47/47 |
| `migrations-reapply-tests` | 8/8 |

`tsc --noEmit` clean. Production build clean.

**Build recipe** (fonts are unreachable here, so Next's own mock hook is used):

```bash
NEXT_FONT_GOOGLE_MOCKED_RESPONSES=/tmp/font-mock.cjs \
NEXT_IGNORE_INCORRECT_LOCKFILE=1 NODE_ENV=production npx next build --webpack
node test/najiki-http-connectivity-test.mjs
```
