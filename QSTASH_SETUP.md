# Wiring the payout scheduler to QStash

No `vercel.json`. One QStash schedule calls one URL.

**READ THIS FIRST — the free tier does not fit every minute.**

QStash's free plan allows **1,000 messages/day** (10 active schedules). A
once-a-minute schedule is **1,440 deliveries/day** — 440 over the limit, and
retries count too. Pick one:

| Option | Interval | Messages/day | Fits free tier? |
|---|---|---|---|
| **Every 5 minutes** | `*/5 * * * *` | 288 | ✅ yes, comfortable |
| Every minute | `* * * * *` | 1,440 | ❌ needs Pay as You Go (~$0.02/day) |

**Start at every 5 minutes on the free tier.** The trade-off is decided and
safe: a withdrawal can wait up to 5 minutes before the dispatcher picks it up.
Money is never lost in that window — it is debited and queued in the same
transaction, so the member's balance is already correct. They are just paid
within 5 minutes instead of 1. If that latency is unacceptable, upgrade to Pay
as You Go and move to `* * * * *` — nothing in the code changes.

---

## 1. Environment variables

```bash
# QStash console -> Settings -> API keys / Signing keys
QSTASH_TOKEN=<from Upstash console>                    # only needed to CREATE the schedule
QSTASH_CURRENT_SIGNING_KEY=<from Upstash console>      # needed by the app at runtime
QSTASH_NEXT_SIGNING_KEY=<from Upstash console>         # needed by the app at runtime

# The exact public URL QStash will call, no trailing slash
APP_BASE_URL=https://your-domain.com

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

**In the console** (QStash → Request Builder): set **Type = Schedule** (not
Publish — Publish fires once and stops), URL = your production
`https://<domain>/api/cron/tick`, body empty, Method POST, cron `*/5 * * * *`.

> Region note: this project's QStash is on **EU**. The REST host is
> `https://qstash-eu-central-1.upstash.io`; the default `https://qstash.upstash.io`
> also routes to EU. A US-region account needs `qstash-us-east-1`.

Or one-off, from your machine:

```bash
curl -X POST https://qstash.upstash.io/v2/schedules/https://your-domain.com/api/cron/tick \
  -H "Authorization: Bearer $QSTASH_TOKEN" \
  -H "Upstash-Cron: */5 * * * *"
# EU account: swap the host for https://qstash-eu-central-1.upstash.io
```

Verify it exists:

```bash
curl https://qstash.upstash.io/v2/schedules -H "Authorization: Bearer $QSTASH_TOKEN"
```

Or in the Upstash console: **QStash → Schedules → Create**.

## 3. Migrate without a payout gap

Deploy in this order. **This order is the whole point** — get it wrong and
payouts stop silently.

1. Deploy the app with `QSTASH_VERIFY=transition` (or unset) and both signing
   keys set. **The old scheduler keeps working**, because the bearer path still
   accepts `CRON_SECRET`.
2. Create the QStash schedule. Let it run at least one cycle.
3. Call the tick endpoint and check the response says
   `"authenticated_via": "qstash"`. If it says `"bearer"`, the schedule is not
   reaching the route yet — stop and fix before step 4.
4. Only now turn off the old scheduler (host cron / GitHub Action).
5. Optionally set `QSTASH_VERIFY=require` to lock the route to QStash alone.

## 4. Prove it

```bash
curl -i https://your-domain.com/api/cron/tick -X POST \
  -H "Authorization: Bearer $CRON_SECRET"
```

Expected body:

```json
{
  "success": true,
  "authenticated_via": "bearer",
  "stages": {
    "payouts":      { "ok": true, "processed": 0, "sent": 0, "failed": 0 },
    "health":       { "ok": true, "needs_review": 0 },
    "loan_reminders": { "ok": true }
  }
}
```

- **401** — wrong secret, or (in `require` mode) no QStash signature.
- **200** — everything worked.
- **207** — partial; read `stages.<name>.error`. Note 207 is still `2xx`, so
  QStash counts it as delivered and does **not** retry it. Partial failure is
  reported to you, not retried forever.

**Watch your daily message budget.** At `*/5` a healthy run is 288/day against
the 1,000 free tier. A *failing* endpoint burns 4 deliveries per tick (1 + 3
retries) = 1,152/day, so a long outage on the free plan will exhaust it. Fix a
401 promptly rather than leaving it overnight.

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

## 6. Current live state — verified 2026-12-13, and what it cost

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

1. **Create the QStash schedule against `/api/cron/tick`** (§2). Until this
   exists, a payout whose request dies mid-send is only rescued by the next
   withdrawal or by a human.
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
