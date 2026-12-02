# Round 19 — Challenging round 18

Branch `arena/2b69cac1-kunity-application`, commit `3f7bb79`.

I did not re-run round 18's checks; I tried to break its conclusions. Two of them
did not survive.

---

## Retracted: "the payout cron could never be called"

My round-18 proof was:

```ts
const crypto = require('crypto')   // ES module
} catch { return false }
```
```
correct secret -> false (expected true)
```

That was **plain Node**, which is not how Next compiles a route. I proved nothing
about the application.

Next/webpack rewrites a bare `require` into its own module system. The emitted
chunk contains:

```js
c(55511).timingSafeEqual(f,g)     // 55511 is a.exports=require("crypto")
```

To settle it properly I built a probe route containing the **original
`authorized()` body verbatim**, then invoked the real emitted bundle:

```
correct secret    -> {"ok":true}
wrong secret      -> {"ok":false}
prefix            -> {"ok":false}
none              -> {"ok":false}
```

**The original code was correct. Cron auth was never broken.** Round 18 was
wrong, and it was wrong in the worst way — I "proved" a bug in the wrong
execution model and reported it as the headline finding.

The replacement is kept, but as hardening, not a fix:
- the old form swallowed the throw into `return false`, so any future bundler
  change becomes a silent permanent 401;
- comparing raw buffers leaked the secret's length (hashing first fixes that).

## Retracted: "`{failed, ambiguous:true}` gets reversed"

`mapPayoutStatus` checks `result.ambiguous` before `result.status`, so that pair
maps to `pending`, not `failed`:

```
{failed, ambiguous:true}  -> {"status":"pending","needsReconciliation":true}
{failed, ambiguous:false} -> {"status":"failed","needsReconciliation":false}
```

And NaJiki cannot produce it anyway:

```ts
const ambiguous = updated?.ambiguous === true && !isTerminalPayoutStatus(finalStatus)
```

So finding #3 was an order-dependent unreachable branch — a smell, not a live
defect. Worth reordering; not worth the commit message it got.

> Finding #2 (ambiguous → `pending` → re-claimed by `claimNextPayout`) **does**
> hold, and finding #4's reconciliation is still needed as a backstop. Only #1
> and #3 were overstated.

---

## Real bug found: NaJiki *does* send payout notifications

Round 18 said "NaJiki emits no payout webhook". That is **false**.

`enqueuePayoutNotificationUnsafe` in `src/lib/payouts.ts` delivers:

```js
{ direction: 'payout', payoutIntentId, reference, status, amount, currency,
  providerPayoutId, failureReason, externalEntityId, tenantId, tenantCode,
  fundingStatus, metadata }
```

to `resolvePartnerWebhookUrl(...)` — **the same URL collections use**.

`/api/webhooks/najiki` had no branch for it, so it fell through to the
*collections* RPC, which looks up `payment_requests` by reference. A withdrawal
has no such row. Driving the real route with NaJiki's real payload and real
signer:

```
[Najiki Webhook] Processing payment: reference=NJK-PAYOUT-123, status=success
   RPC -> process_najiki_webhook { p_reference: "NJK-PAYOUT-123", ... }
STATUS: 200 {"success":true,"data":{"message":"Already processed"}}
```

**Consequence:** a withdrawal NaJiki actually **paid** stayed in `'sending'`
forever. Nothing detected it — the poller only reads rows the dispatcher already
knows are unconfirmed. The member is debited, the member is paid, and the SACCO
is never told.

This is a worse failure than anything round 18 found, and round 18's own
incorrect premise ("no payout webhook") is what hid it.

### Fix

**Route** — a payout branch ahead of the collections path, keyed on
`direction === 'payout' || payoutIntentId`. It settles only terminal states, and
returns **500** if settling fails, because by then the money has moved.

**Migration 10** (applied live) — `kunity.settle_payout_from_notification`:

| input | outcome |
| --- | --- |
| `success` | `status = 'sent'`, `sent_at`, clears the reconciliation marker |
| `failed` | delegates to `reverse_failed_payout` |
| unknown payout | reported in the result, **not raised** (a retry will not fix it) |
| `failed` after `sent` | **refused** — `needs_review`, no reversal |

The last row is the important one. NaJiki telling us a withdrawal failed *after*
we recorded it as sent is not a state to "repair" automatically: reversing it
would credit a member who already has the cash.

Delegation rather than a second reversal implementation is deliberate — two
copies of "give the money back" is how the two drift apart.

### Live verification, on real rows

| action | result |
| --- | --- |
| `success` notification | `status: sent`, `already_settled: false` |
| `failed` notification | reversed, journal written, savings 3100 → 2600 → **3100** |
| same `failed` again | `already_reversed: true`, savings **unchanged** |
| `failed` AFTER `sent` | refused, `needs_review: true`, **no reversal** |

Savings reconciled by hand: `4000 − 900 (paid out) − 500 + 500 (reversed) = 3100`. Correct.

Database then restored to baseline: `savings 4000`, `loans 0`, `payouts 0`, no
`NJ-T%`/`verify-%` entries, `withdraw.enabled` removed.

---

## Bonus: the production build works now

`npm run build` had never completed in this sandbox — it died fetching Google
Fonts. Next exposes `NEXT_FONT_GOOGLE_MOCKED_RESPONSES` for exactly this, so with
a stubbed CSS response (and a documented mock font file) the real build runs:

```
✓ Compiled successfully in 17.8s
├ ƒ /api/webhooks/najiki
├ ƒ /api/cron/payouts
```

That is the first end-to-end compile proof for this app, and it is what let me
check the `require` claim against reality in the first place.

Recipe:

```bash
NEXT_FONT_GOOGLE_MOCKED_RESPONSES=/tmp/font-mock.cjs \
NEXT_IGNORE_INCORRECT_LOCKFILE=1 NODE_ENV=production npx next build --webpack
```

---

## Suites

| suite | round 18 | round 19 |
| --- | --- | --- |
| `live-pack-verify` | 223 | **233** |
| `najiki-webhook-e2e-tests` | 19 | **30** |
| `najiki-payload-contract-tests` | 65 | 65 |
| `payout-dispatcher-tests` | 54 | 54 |
| `money-engine-round10-tests` | 91 | 91 |
| `money-engine-attack-tests` | 68 | 68 |
| `money-engine-pentest-tests` | 27 | 27 |
| `withdrawal-settings-tests` | 47 | 47 |
| `migrations-reapply-tests` | 8 | 8 |

`tsc --noEmit` clean. Production build clean.

New coverage: 11 payout-notification assertions in the e2e suite (including "a
payout notification cannot reach the collections RPC", which fails loudly if the
branch is ever reordered), and section 21 in `live-pack-verify` covering the
swap condition and the `failed`-after-`sent` refusal.

---

## What I got wrong, plainly

| round 18 claim | verdict |
| --- | --- |
| Cron auth returns false for the correct secret | **wrong** — proved in plain Node, not in the bundled route |
| `{failed, ambiguous:true}` gets reversed | **wrong** — unreachable branch; NaJiki cannot emit it |
| NaJiki emits no payout webhook | **wrong** — it does; that false premise hid a real bug |
| Ambiguous payout re-claimed from `pending` | correct |
| Reconciliation needed | correct, now a backstop rather than the only path |

The lesson I'm taking: a claim about bundled code has to be tested against
bundled code. My round-18 "proof" was elegant, reproducible, and about the wrong
program.

---

## Still open

1. **A scheduler must call `/api/cron/payouts`.** The route works; nothing
   triggers it. Notifications now settle payouts too, so this is a backstop —
   but a lost notification still needs the cron.
2. **Loan disbursement still does not reach the member's phone.**
   `kunity.disburse_loan_atomic` credits the internal wallet only. Needs your
   decision.
3. **`withdraw.enabled` is false on the live SACCO** — withdrawals are switched
   off. Product decision, not a bug.
4. `withdrawal_payouts` still has no `unconfirmed` status; ambiguous rows are
   expressed as `sending` + a marker. Works, but a real state would be clearer.
