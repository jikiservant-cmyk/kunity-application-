# Wiring the payout scheduler to QStash

No `vercel.json`. One QStash schedule calls one URL. The setup script targets
`/api/cron/payouts` by default, sets `retries: 0`, and serializes deliveries
through a FIFO queue with parallelism 1. `PAYOUT_QSTASH_PATH=/api/cron/tick`
selects the combined worker for payouts, deposits, health, and reminders. Never
run both payout-capable schedules together.

**READ THIS FIRST — the free tier does not fit every minute.**

QStash's free plan allows **1,000 messages/day** (10 active schedules). A
once-a-minute schedule is **1,440 deliveries/day** — 440 over the limit, and
retries count too. Pick one:

| Option | Interval | Messages/day | Fits free tier? |
|---|---|---|---|
| **Every 5 minutes** | `*/5 * * * *` | 288 | ✅ yes, comfortable |
| Every minute | `* * * * *` | 1,440 | ❌ needs Pay as You Go (~$0.02/day) |

**Start at every 5 minutes on the free tier.** The trade-off is decided and
safe: once the schedule is live, a withdrawal can wait up to 5 minutes between
scheduled runs, plus any delivery or reconciliation delay. Money is not lost in
that window — it is debited and queued in the same transaction, so the member's
balance is already correct. They are paid when the worker successfully runs,
not guaranteed within exactly 5 minutes. If that latency is unacceptable,
upgrade to Pay as You Go and move to `* * * * *` — nothing in the code changes.

---

## 1. Environment variables

```bash
# QStash console -> Settings -> API keys / Signing keys
QSTASH_TOKEN=<from Upstash console>                    # only needed by the setup command
QSTASH_URL=https://qstash-eu-central-1.upstash.io     # optional regional API endpoint
QSTASH_CURRENT_SIGNING_KEY=<from Upstash console>      # needed by the app at runtime
QSTASH_NEXT_SIGNING_KEY=<from Upstash console>         # needed by the app at runtime

# The exact public URL QStash will call, no trailing slash
APP_BASE_URL=https://your-domain.com
# Optional setup-only path: /api/cron/payouts (default) or /api/cron/tick
PAYOUT_QSTASH_PATH=/api/cron/payouts

# 'transition' (default) = QStash OR bearer secret
# 'require'              = QStash only
QSTASH_VERIFY=transition
```

`CRON_SECRET` may **stay set** — it is used by the manual/`curl` path and by the
old bearer mode. Keep it; do not rotate it during migration.

### Which value goes where

The single most common mistake is treating `CRON_SECRET` and the QStash signing
keys as the same secret. They are not, they are never compared to each other,
and QStash never needs to be told `CRON_SECRET`.

| Value | Where it lives | Where it must NOT go |
|---|---|---|
| `CRON_SECRET` | App env only (Netlify → Site configuration → Environment variables). You generate it. | The QStash schedule. QStash does not have it and must not. |
| `QSTASH_CURRENT_SIGNING_KEY` | App env **and** the Upstash console holds it (it is generated there). | Never in the schedule or a URL. |
| `QSTASH_NEXT_SIGNING_KEY` | Same as current. | Same. |
| `QSTASH_TOKEN` | Your terminal, or the console. | **Nowhere in the app.** It can publish messages; the app never publishes. |
| `APP_BASE_URL` | App env. | Must not have a trailing slash. |

QStash proves itself with a **JWT signature** it computes from the signing keys
and the destination URL — there is no secret for you to paste into the schedule.
Creating the schedule needs only `QSTASH_TOKEN` in the `Authorization` header of
the *create* call (or you just click it in the console).

So: **set `CRON_SECRET` in the app to keep the manual `curl` path working, set
both signing keys in the app, and put nothing secret in QStash at all** beyond
the account's own API token.

Generate the secret with:

```bash
openssl rand -hex 32
```

Do not reuse the service-role key, the QStash token, or a signing key as
`CRON_SECRET`.

## 2. Create the schedule

The repository includes an idempotent setup command. It creates or updates a
FIFO queue with **parallelism 1** and a schedule with **zero automatic retries**:

```bash
# Inspect the request without credentials or a network call.
APP_BASE_URL=https://your-domain.com \
  node scripts/configure-payout-qstash.mjs --dry-run

# Create/update the queue and schedule. The token is used only by this command.
APP_BASE_URL=https://your-domain.com QSTASH_TOKEN=<from Upstash console> \
  node scripts/configure-payout-qstash.mjs
```

The default destination is `/api/cron/payouts`, so deposits, health checks, and
loan reminders keep their existing cadence. **Run exactly one payout-capable
schedule.** Do not also schedule `/api/cron/tick`, or the payout stage will run
twice. If the combined tick is already your scheduler for those other stages,
select it explicitly instead and disable the payouts-only schedule:

```bash
PAYOUT_QSTASH_PATH=/api/cron/tick \
APP_BASE_URL=https://your-domain.com QSTASH_TOKEN=<from Upstash console> \
  node scripts/configure-payout-qstash.mjs
```

For a regional account, set `QSTASH_URL` (for example
`https://qstash-eu-central-1.upstash.io`); otherwise the SDK uses its default
endpoint. The schedule ID is stable within a mode, so rerunning the command
updates it rather than creating another schedule. Switching modes creates a
different schedule ID; pause or delete the previous mode's schedule first so
both are not left active.

If configuring manually in the console, use **Type = Schedule**, URL =
`https://<domain>/api/cron/payouts`, empty body, Method `POST`, cron
`*/5 * * * *`, **Retries = 0**, timeout `50s`, and queue `kunity-payouts` with
parallelism `1`. For the combined tick use `/api/cron/tick`, queue `kunity-cron`,
and schedule ID `kunity-cron-every-5m` instead.

The equivalent REST calls for the default payouts-only schedule are:

```bash
curl -X POST https://qstash.upstash.io/v2/queues \
  -H "Authorization: Bearer $QSTASH_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"queueName":"kunity-payouts","parallelism":1}'

curl -X POST https://qstash.upstash.io/v2/schedules/https://your-domain.com/api/cron/payouts \
  -H "Authorization: Bearer $QSTASH_TOKEN" \
  -H "Upstash-Cron: */5 * * * *" \
  -H "Upstash-Schedule-Id: kunity-payouts-every-5m" \
  -H "Upstash-Method: POST" \
  -H "Upstash-Retries: 0" \
  -H "Upstash-Queue-Name: kunity-payouts" \
  -H "Upstash-Timeout: 50s"
# EU account: swap the host for https://qstash-eu-central-1.upstash.io
```

Verify it exists:

```bash
curl https://qstash.upstash.io/v2/schedules -H "Authorization: Bearer $QSTASH_TOKEN"
```

The schedule is not live merely because this file or the script exists. Confirm
it in the QStash console and inspect a delivery before disabling the old
scheduler.

## 3. Migrate without duplicate payout workers

Deploy in this order. **This order is the whole point** — get it wrong and the
same payout can be polled or sent by two schedulers.

1. Deploy the app with `QSTASH_VERIFY=transition` (or unset) and both signing
   keys set. The old bearer scheduler can still call the route during the
   cutover.
2. Choose exactly one mode and cut over deliberately:
   - **Payouts-only (default):** disable the old tick/payout scheduler first,
     then run the setup command. The backlog waits for the first QStash run;
     new withdrawals can still use the inline dispatcher.
   - **Combined tick:** replace the old tick schedule with the QStash tick and
     disable any separate payouts schedule before enabling the replacement.
   Let the single schedule run at least one cycle. Do not leave a second
   payout-capable schedule active.
3. Call the scheduled endpoint and check the response says
   `"authenticated_via": "qstash"`. If it says `"bearer"`, the schedule is not
   reaching the route yet — stop and fix before step 4. For the combined tick,
   also confirm the response contains the `payouts` stage.
4. Confirm the old host cron / GitHub Action scheduler is disabled, including
   any old `/api/cron/payouts` schedule when you used the combined tick.
5. Optionally set `QSTASH_VERIFY=require` to lock the route to QStash alone.

## 4. Prove it

For the default payouts-only schedule:

```bash
curl -i https://your-domain.com/api/cron/payouts -X POST \
  -H "Authorization: Bearer $CRON_SECRET"
```

The response includes `success`, `authenticated_via`, `organizations`,
`outcomes`, and `queue_health`. For the combined-tick mode, call
`/api/cron/tick` instead; its response contains `stages.payouts`,
`stages.deposits`, `stages.health`, and `stages.loan_reminders`.

- **401** — wrong secret, or (in `require` mode) no QStash signature.
- **200** — the request was accepted and the route finished its run; inspect
  `outcomes` and `queue_health` for individual payout failures.
- **207** — combined tick only: partial; read `stages.<name>.error`. Note 207 is
  still `2xx`, so QStash counts it as delivered and does **not** retry it.

**Watch your daily message budget.** At `*/5` a healthy run is 288/day against
the 1,000 free tier. The payout schedule sets **Retries = 0**, so a failing
endpoint does not silently multiply into four deliveries per scheduled run. A failed
delivery goes to the DLQ; inspect it and the next scheduled run rather than
blindly replaying a payout action. Fix a 401 promptly rather than leaving it
overnight.

Then confirm QStash itself is delivering: **QStash console → Logs** should show
`200` every interval, not `401`. A `401` there means `APP_BASE_URL` does not
exactly match the URL in the schedule — that is the single most common
integration mistake, and it presents as "invalid signature."

## 5. What is now true about security

The route is only reachable by something that can prove itself:

| Attempt | Result |
|---|---|
| No credentials | 401 |
| Wrong bearer secret | 401 |
| Forged QStash JWT | 401 |
| Valid JWT, tampered body | 401 — body hash mismatch |
| Valid JWT, replayed to another route | 401 — url is signed |
| Expired / wrong-issuer JWT | 401 |
| Replay of a captured request > 5 min later | 401 |

Verified by `test/qstash-auth-tests.mjs` — **19/19**, driving the real
`@upstash/qstash` `Receiver`, signing real JWTs with the real algorithm.

---

## 6. Historical incident snapshot — not current live verification

The dated notes below describe the incident at the time they were recorded. They
are not evidence of the current Supabase or QStash state; verify both before a
live cutover.

This section exists because the rest of this document describes how to wire the
scheduler, and for a while **nobody had**. Reading the plan is not the same as
the plan being live, so here is the measured state.

### What is live right now

`cron.job` in project `vzvtirgkjvhnnqwmpsbj` contains five jobs:

| Job | Schedule | Kind |
|---|---|---|
| `auto-complete-stale-events-hourly` | `55 * * * *` | pg_cron |
| `birthday-sms-daily-0600utc` | `0 6 * * *` | pg_cron |
| `process-inactive-30-days-followups-daily` | `10 2 * * *` | pg_cron |
| `refresh-consecutive-event-flags-daily` | `20 2 * * *` | pg_cron |
| `refresh-inactive-30-days-daily` | `0 2 * * *` | pg_cron |

**None of them is a payout worker.** There is no `vercel.json`, no
`netlify.toml` and no scheduled Netlify function, so `/api/cron/tick` and
`/api/cron/payouts` are reachable but never called on a schedule.

### What that cost

A payout for `k-unity-sac` (UGX 1,000, ref `0944d94e-c9b4-435d-a874-dd97b44773e4`)
was claimed at `2026-12-13 04:30:09` and had no outcome recorded. It sat in
`sending` for **18.5 hours** before anyone looked.

It is not a silent loss — every piece of detection worked:

- `kunity.payout_queue_health()` reported `unreconcilable: 1,
  oldest_unreconcilable_age_seconds: 66760`;
- `kunity.v_payouts_needing_review` listed the exact row with a plain-English
  `review_reason`;
- `checkMoneyHealth` was written to raise `payouts_unreconcilable` as critical.

Nothing ran step 3, and even if it had, `raiseAlert` is **log-only unless
`OPS_ALERT_WEBHOOK` is set** (`lib/ops-alerts.ts`). A log line nobody is reading
is not an alert. That is the whole failure: correct detection, no delivery.

### What is now in the code (this branch)

- `GET /api/admin/payout-review` — the operator screen that was missing. It
  lists unreconcilable payouts with member, amount, age and why each needs a
  human. It is **deliberately read-only**: a payout in this state has an unknown
  provider outcome, so reversing or re-sending from a button would be a guess.
- `checkMoneyHealth` now throttles repeat alerts per code (first occurrence
  always pages, then at most every 6 hours) and reports the age in hours with an
  `overdue` flag past 24 hours.
- The NaJiki webhook verifies per-tenant secrets, which is a prerequisite for
  ever giving a SACCO its own webhook secret.

### What is still required, and cannot be done from the repository

1. **Run the QStash setup command for `/api/cron/payouts`** (or explicitly choose
   the combined `/api/cron/tick` mode) as described in §2. The repository change
   adds the command but does not create a live schedule. Until one exists, a
   payout whose request dies mid-send is only rescued by the next withdrawal or
   by a human.
2. **Set `OPS_ALERT_WEBHOOK` to an HTTPS destination a person watches**, and
   confirm a test alert actually arrives. Without it, every alert in
   `lib/ops-alerts.ts` is a log line.
3. **Monitor for the absence of ticks.** A cron cannot alert on its own absence;
   the 18-hour gap above was invisible precisely because everything that would
   have complained was itself part of the thing that was not running.

### Resolution — 2026-12-13 23:30 UTC

The row was resolved deliberately, by a human, after confirming NaJiki never
returned a provider reference and no transfer existed for the payout.

```
kunity.reverse_failed_payout(
  p_payout_id        => '0944d94e-c9b4-435d-a874-dd97b44773e4',
  p_reason           => 'Operator-confirmed: no provider reference, no transfer found',
  p_confirm_not_sent => true
)
```

The RPC refuses to reverse a `sending` payout without `p_confirm_not_sent`, which
is exactly the confirmation this needed — it cannot be done by accident.

Before → after, verified in the database:

| | Before | After |
|---|---|---|
| Payout status | `sending` | `failed` |
| Member balance | 8,000 | **9,000** |
| SACCO wallet | 5,315.00 | **6,315.00** |
| `reversal_entry_id` | null | `c61387a8-…` |
| `unreconcilable` | 1 | **0** |
| Rows needing review | 1 | **0** |

The reversal journal entry is balanced (debit 1,000 cash-not-paid-out / credit
1,000 returned-to-member), and the member's last two journal lines net to zero:
`-1000` from the withdrawal debit and `+1000` from the reversal.

This did **not** clear the 7 pre-existing rows in `kunity.v_balance_drift`. All
7 are diagnosed `opening_balance_missing` — seeded balances with no opening
journal entry. For this member's account the journal net was `-1,560.00` before
and `-560.00` after, so the reversal moved it 1,000 toward the cached balance,
exactly as intended. The remaining 9,560 is the pre-existing opening-balance
gap, which is a separate data-quality issue and not caused by this.
