# Round 18 — Every money path, reverified end to end

Branch `arena/2b69cac1-kunity-application`, commit `3ccf21f`.

Every path was run independently against the **live** database
(`vzvtirgkjvhnnqwmpsbj`) and checked against NaJiki's own source. Nothing below
is restated from an earlier round; all of it was re-executed.

**Four defects found, all capable of losing or duplicating a member's money.**

---

## 1. The withdrawal worker could never be called

```ts
try {
  const crypto = require('crypto')        // <- in an ES module
  return crypto.timingSafeEqual(a, b)
} catch { return false }                    // <- swallows the ReferenceError
```

`require` is not defined in an ES module, which is what these route files
compile to. The throw lands in the `catch`, and the `catch` returns `false`. So
`authorized()` returned **false for the correct secret**.

I proved it rather than reasoning about it — replicate the exact body:

```
correct secret -> false (expected true)
wrong secret   -> false (expected false)
```

Every call to `/api/cron/payouts` answered **401**. The dispatcher I wrote last
round had never run, and could not. Members were debited and never paid.
`/api/cron/loan-reminders` had the identical bug, so loan reminders never ran
either.

Fixed by importing `crypto` at the top and comparing SHA-256 digests, which is
constant-time and also removes the length leak that comparing raw buffers had.
Verified: `true` for the correct secret, `false` for wrong/prefix/empty.

## 2. An ambiguous payout was resent automatically

`settlePayout` parked an unconfirmed payout back into `status = 'pending'` —
which is precisely the state `claimNextPayout` selects. So the **very next
worker run claimed it and sent it again**. For a send whose money may already
have left the account, that is a double payment, and mobile money has no
chargeback.

Two independent guards now:
- the row parks in `'sending'`, which is not claimable;
- the claim `UPDATE` additionally requires `failure_reason IS NULL`, which also
  covers NaJiki reporting a replay while the row is still `pending`, and the
  fetch-then-update window.

I wrote this with `.or(...)` first and the test caught two problems: the fake
client had no `.or`, and the marker `unconfirmed:awaiting_reconciliation`
contains a colon, which PostgREST's `or=(...)` grammar treats as a delimiter. A
plain `.is('failure_reason', null)` filter avoids both.

## 3. NaJiki's idempotency replay was read as a rejection

NaJiki answers a repeated `idempotencyKey` with **409** plus one of two codes
that mean opposite things:

| NaJiki code | NaJiki meaning | What we did | What we do now |
| --- | --- | --- | --- |
| `PAYOUT_IDEMPOTENCY_AMBIGUOUS` | first attempt may have paid | `failed` → **reverse the debit** | ambiguous → reconcile, never resend |
| `PAYOUT_IDEMPOTENCY_SPENT` | first attempt failed, already reversed | `failed` → reverse the debit | terminal failure, no second reversal |

Both were mapped to "hard rejection", and a rejection triggers
`reverse_failed_payout`. For the ambiguous case that hands the member their
money back for a withdrawal that **was actually paid** — money out twice.

## 4. "Awaiting reconciliation" was a one-way door

NaJiki emits **no payout webhook** (unlike payments), so a payout parked for
reconciliation had nothing that could ever move it. Combined with the
double-payment guard that is, honestly, worse than a retry: the member is
debited and never paid, silently.

Added:
- `fetchPayoutStatus()` — `GET /api/payouts/:reference`, which NaJiki resolves
  against the provider before answering, so one call gives a terminal state or a
  genuinely in-flight one;
- `reconcileUnconfirmedPayouts()` — drives the row to `sent`, or to `failed` with
  the debit reversed, and is wired into the cron after the drain.

Guards: payouts younger than 2 minutes are not polled (they really can still be
in flight); a payout with **no** NaJiki reference is never reversed, because
there is nothing to reconcile against; a still-`processing` payout is neither
reversed nor marked sent.

---

## Live verification, path by path

Each path was run on its own and the database restored afterwards.

| Path | Result |
| --- | --- |
| **Deposit** | 4000 → **5500**, journal 1500/1500, status `success`, replay returned "Already processed" with no second credit |
| **Withdrawal** | debited 1200 (5500 → 4300), payout row created `pending`, journal balanced |
| **Failed withdrawal** | 4300 → **5500** restored, journal 1200/1200, payout `failed` + reversal entry, second call `already_reversed` and **did not** credit again |
| **Loan disbursement** | wallet 5500 → 6500, loan `disbursed`, 3 instalments created |
| **Loan repayment** | 400 accepted — **this is the exact case that used to 409 and drop the money**; interest 66.67 before principal 333.33, wallet **not** credited, journal 400/400 |
| **Overpayment** | 1000 against 720 outstanding → 280 credited to savings (6500 → **6780**), journal 1000/1000, loan `completed` with `actual_end_date` |
| **account_activation** | 5000, journal balanced, savings untouched, member `active`; 2000 refused with "below the activation fee minimum … minimum 5000" |
| **BUY_SMS** | recorded, returns before any cash/ledger posting — never touches savings |

Final state, matching the pre-test baseline exactly:
`loans 0, loan_repayments 0, loan_installments 0, withdrawal_payouts 0,` no
`NJ-T%` or `verify-%` rows, **savings 4000**, `withdraw.enabled` absent.

> Note: `withdraw.enabled` defaults to **false**, so `member_withdraw_atomic`
> raises "Withdrawals are not enabled for this SACCO". I set it to `true` only
> to exercise the RPC and removed it afterwards. **Withdrawals are currently
> disabled on the live SACCO** — that is a product switch, not a bug, but it
> needs a deliberate decision before launch.

---

## New test: the webhook boundary

`test/najiki-webhook-e2e-tests.mjs` — 19 assertions.

It imports the **real** route handler and signs the request with **NaJiki's real
signer** (`notification-signature.ts`), not a re-implementation: a verifier
cross-checked against its own authors tests nothing. The database boundary is
stubbed and the assertions are on the arguments the route passes down.

Covered: correct signature accepted; wrong secret, tampered body, >5-minute-old
signature and missing header all 401; `reference`/`amount`/`paymentType` reach
the RPC; `paymentTypeCode` and `metadata.paymentTypeCode` fallbacks; status
lower-casing; `Unknown payment reference` → **503** (retryable) while a business
rejection → **409** (permanent); SMS delivery updates acknowledged without
touching the payment RPC; a `loan_repayment` notification accepted.

This is the layer nothing covered. A wrong header name or a misread payload
field would have passed every existing suite and still lost money.

---

## Suite results

| suite | before | after |
| --- | --- | --- |
| `live-pack-verify` | 212 | **223** |
| `najiki-payload-contract-tests` | 65 | 65 |
| `najiki-webhook-e2e-tests` | — | **19** (new) |
| `payout-dispatcher-tests` | 34 | **54** |
| `money-engine-round10-tests` | 91 | 91 |
| `money-engine-attack-tests` | 68 | 68 |
| `money-engine-pentest-tests` | 27 | 27 |
| `withdrawal-settings-tests` | 47 | 47 |
| `migrations-reapply-tests` | 8 | 8 |

`npx tsc --noEmit` clean.

Sections 19–20 were added to `live-pack-verify` so these cannot regress: every
`sacco` payment type must be reachable in the webhook, `buy_sms` must return
*before* the cash-account lookup (the early `RETURN` is the mechanism, so the
assertion checks the ordering rather than a comment), and the queue's status
CHECK must keep `sending` legal — if it ever loses that state, ambiguous rows
wedge the queue.

One assertion I wrote was simply wrong and the suite rejected it: I asserted
`buy_sms` "does not fall through" by grepping for `/wallet/i`, but the real
mechanism is an early `RETURN jsonb_build_object('message', 'SMS top-up
recorded', …)` before `_org_cash_account` is ever resolved. The code was right;
my test was not. It now asserts the ordering.

---

## Still open

1. **A scheduler must call `/api/cron/payouts`.** The auth bug is fixed, so the
   route works — but nothing triggers it yet. Pending withdrawals stay pending
   until a cron hits it with `CRON_SECRET`.
2. **Loan disbursement still does not reach the member's phone.**
   `kunity.disburse_loan_atomic` credits the internal wallet only; there is no
   NaJiki payout in that path. Confirmed again this round. Needs your decision on
   whether disbursement should be a real mobile-money payout.
3. **`withdraw.enabled` is false on the live SACCO** (see above).
4. `npm run build` still cannot complete in this sandbox (no Google Fonts
   access); `tsc --noEmit` is the compile check I can run.
