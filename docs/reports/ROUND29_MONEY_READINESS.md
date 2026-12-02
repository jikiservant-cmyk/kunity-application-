# Round 29 — Can this app handle people's money today?

Short answer: **the money code is ready. The money operation is not, and no commit
can make it so.** Three things sit outside the repository and one of them is a
judgement call you have to make with real money.

Below: what is proven, how it is proven, and exactly what remains.

---

## 1. What was actually broken

The app could move money, but **nothing ever asked it to**. Concretely:

- `app/api/cron/payouts/route.ts` and `app/api/cron/loan-reminders/route.ts`
  existed and were correct, but **no scheduler called them.** There was no
  `vercel.json`, no crontab, no workflow. `/api/cron/payouts` and
  `/api/cron/loan-reminders` are in the route manifest and were never invoked.
- Each of the two routes had its own inline secret check. Two copies of an
  auth guard is two places to get it wrong.
- A withdrawal that reached NaJiki but whose answer was lost (timeout, dropped
  connection) was already parked safely as `sending` — but **nothing swept those
  rows back**, and **nothing raised the alarm** when a payout sat stuck.

So: a member could withdraw, the payout would sit in `pending` forever, and
nobody would be told. That is the failure mode that loses money quietly.

## 2. What was built

| Piece | Purpose |
|---|---|
| `lib/cron-auth.ts` | One `cronAuthorized()` used by all three cron routes. Compares SHA-256 digests with `timingSafeEqual`, so the comparison is constant-time and length-independent. Returns **false** when `CRON_SECRET` is unset — fail closed, not open. |
| `lib/ops-alerts.ts` | `raiseAlert()` + `checkMoneyHealth()`. `needs_review > 0` is **critical**; a pending payout older than 15 minutes is a **warning**. Deliberately dumb: log plus optional HTTPS webhook, no retry — an alerting failure must never roll back a run that moved money. |
| `app/api/cron/tick/route.ts` | **One** URL for every scheduler: `/api/cron/tick`. Runs `payouts` → `health` → `loan_reminders`, each stage in its own try/catch, per-org isolation, `maxDuration = 60`. Returns 200 when everything worked, **207** when part of it didn't. |
| `vercel.json` | `* * * * *` → `/api/cron/tick`. |
| `.github/workflows/cron-tick.yml` | The same call for hosts that aren't Vercel. |
| `.env.example` | New SCHEDULED JOBS section: `CRON_SECRET`, `OPS_ALERT_WEBHOOK`, `APP_BASE_URL`. |

**Order matters, and it is deliberate:** dispatch runs *before* health. If health
ran first, `needs_review > 0` would fire on rows the dispatcher was about to
fix, and the alert would be noise. Running dispatch first means a non-zero
`needs_review` means "we tried, and it is *still* stuck."

**Why shipping both Vercel and a GH workflow is safe:** claims are conditional
UPDATEs (`status='pending'` **and** `failure_reason IS NULL`), so two schedulers
cannot claim the same row. The loan sweep is at-most-once per member per day.
Worst case is a redundant no-op read.

## 3. The headline test: the whole journey, real code, real database

`test/money-lifecycle-e2e-tests.mjs` — **48/48 pass.**

It does not unit-test the dispatcher. It builds a real PostgreSQL database
(PGlite) from `test/financial-base-schema.sql` plus the 16 live-pack files in
`supabase/migrations/live-2026-11-30/`, and then drives the **real**
`lib/payments/payout-dispatcher.ts` through one continuous journey:

proven against the real dispatcher:
- withdrawal debits the member, enqueues a `pending` payout for the exact amount, ledger balances;
- a replayed idempotency key does not debit twice;
- over-`max_per_txn` refused; `withdraw.enabled=false` refused; neither moves money;
- `claimNextPayout` moves `pending → sending` and the row is **not** re-claimable;
- a NaJiki success settles to `sent`, stores `provider_ref`, ledger balances, and re-settling does not debit again;
- a NaJiki rejection reports `reversed: true`, refunds the member **exactly**, sets `failed` + `failure_reason`, and a replayed failure does not refund twice;
- an ambiguous send is **not** failed, **not** reversed, parked as `sending` with `unconfirmed:awaiting_reconciliation`, and **not re-claimable** — no double pay;
- reconciliation skips too-recent rows, confirms a parked payout to `sent`, and reverses one NaJiki says failed;
- the daily withdrawal **count** cap is enforced and a refused withdrawal creates no payout row and moves no money;
- the queue drains in a single dispatch call and the ledger balances at the end: `{"d":38000,"c":38000,"balanced":true}`.

Also new this round: `test/cron-tick-tests.mjs` — **10/10**, including the one
that matters operationally: *a failing reminder stage does not stop payouts*,
and *an RPC that throws is caught and reported as 207, not a 500*.

## 4. A bug that was in the test, not the code — worth recording

The count-cap section failed for a while. The cause: the test set the cap with

```sql
UPDATE kunity.org_settings SET value='4'
 WHERE organization_id='<org>' AND key='withdraw.max_per_day_count';
```

`_setting_limit_int` kept returning the default **5**. The `UPDATE` matched
**zero rows**: the setting row did not exist, and an `UPDATE` that matches
nothing is a silent success. The cap was never changed; the code was right all
along. Fixed with a real upsert (`INSERT ... ON CONFLICT DO UPDATE`).

The lesson is the reason the other cap assertions are trustworthy: **any test
that changes a limit must assert the change took effect**, or it is testing the
default while believing it tests a boundary.

This is also a live-deployment note: `org_settings` is keyed
`(organization_id, key)`, and a missing row means "use the default", not "0".
Seeding a cap means inserting, not updating.

## 5. Verification actually run this session

| Check | Result |
|---|---|
| Full suite sweep, each suite's documented runner (`scripts/run-all-tests.sh`) | **65 passing, 2 failing** |
| `test/money-lifecycle-e2e-tests.mjs` | **48/48** |
| `test/cron-tick-tests.mjs` | **10/10** |
| `test/cron-auth-tests.mjs` | 10/10 |
| `test/ops-alerts-tests.mjs` | 11/11 |
| `node node_modules/typescript/bin/tsc --noEmit` | clean |
| `next build --webpack` (production) | **compiled successfully**, `/api/cron/tick` in the manifest |
| `kunity.payout_queue_health()` against live DB | returns the expected shape, all zeros |
| `kunity.run_loan_overdue_sweep()` against live DB | **runs cleanly, no side effects** (journal entries unchanged at 17, payouts 0, loans 0) |

The 2 failing suites are the two that need live servers:
`attack-tests` (needs :3000/:3001/:3002, including a server on an old commit) and
`live-surface-pentest-tests` (needs `BASE_URL`). They are not regressions.

`scripts/run-all-tests.sh` now lives in the repo, because the correct per-suite
runner is not obvious and running everything under `tsx` silently breaks suites
that install `test/lib/ts-resolve.mjs`.

## 6. What is NOT proven — read this before going live

**Three things gate real money, and none of them is code:**

1. **Credentials.** NaJiki's payout endpoint needs real production credentials,
   and `CRON_SECRET` / `OPS_ALERT_WEBHOOK` must be set in the real deployment.
   Without `CRON_SECRET` the cron routes return 401 — which is the correct
   failure, but it means *no money moves at all* until it is set.
2. **A scheduler must actually be enabled on the host.** `vercel.json` is a
   declaration, not a deployment. I have verified the route works; I have **not**
   verified a cron fires in your hosting account, because that requires your
   account.
3. **A human go/no-go.** No test can tell you whether your settlement with
   NaJiki, your float, and your member support process are ready. That is your
   call.

**Also not proven:**
- **No end-to-end run against the real NaJiki API.** Every NaJiki interaction in
  the 48/48 test is a simulated client. The *contract* is pinned by
  `najiki-payload-contract-tests` and the live-contract suite, but no real payout
  has been sent.
- **6 env-bound live-surface probes remain unproven** (carried from round 28).
- **`needs_review` handling is alerting, not resolution.** A stuck payout raises
  a critical alert. It does not auto-resolve. Someone must look.
- The reconciliation sweep only handles rows NaJiki will answer for; a row with
  no `provider_ref` is deliberately left alone rather than guessed at.

## 7. Recommended first-day posture

1. Set `CRON_SECRET` (long random), `OPS_ALERT_WEBHOOK`, `APP_BASE_URL`.
2. Start with `withdraw.max_per_txn` and `withdraw.max_per_day` **low** — e.g.
   20,000 and 200,000 UGX — and `withdraw.max_per_day_count` at 2. Raising a cap
   is one `INSERT ... ON CONFLICT DO UPDATE`; a bad day at scale is not.
3. Watch the tick response for the first hour. 200 = healthy. 207 = read the
   stage that failed. A critical alert means a payout is stuck **right now**.
4. Reconcile by hand the first time a payout goes ambiguous, so you have seen
   the mechanism work before it matters.
