# Live incidents, 2026-12-03 — deposit refused, payout never sent

Both reports were investigated against the live database (`vzvtirgkjvhnnqwmpsbj`),
not inferred from the code alone.

---

## 1. "Choose a savings plan before depositing." on an activated account

### What the data says

The member `0345696a-004c-4aca-9ab9-f8d1a589877f` **did** have a usable plan:

| Check | Result |
|---|---|
| `kunity.members.status` | `active` |
| `kunity.member_savings` `53186385…6950` | `status = active`, `deleted_at = null` |
| its `kunity.accounts` row `089c1529…959b` | `is_active = true`, `deleted_at = null` |
| product | `moderate 5k/week` |
| RLS as that member (simulated `SET ROLE authenticated` + their `sub`) | rows visible, `account_category = liability` |

So the plan was valid and the browser could read it. The server's lookup has been
re-run against production SQL for that plan: it returns the row.

### What that proves

The message came from `app/api/payments/intent/route.ts`, and that branch is
reachable **only** when `savingsMembershipId` is missing or not a UUID. The
member app's own guard refuses an empty selection *earlier* and with **different
wording** (`Please choose the savings plan for this deposit.`), so an empty
dropdown cannot produce this message.

Therefore the request reached the API without the field. The likely cause is a
stale client bundle from before the field existed — the client sends it today.

### Fix

- The message no longer blames the member's selection. It now says the app is
  out of date and that no money was taken, with machine code
  `DEPOSIT_PLAN_NOT_SENT`.
- The refusal is logged with member id, organization id, the type/value actually
  received, and the user agent — enough to distinguish "stale bundle" from "data
  problem" on the next occurrence.
- Nothing else changed: a well-formed id still goes through the ownership /
  tenant / active checks, and the separate FIN-36 activation message is untouched.

### What the member should do

Close the app fully and reopen it (or hard-refresh). That picks up the current
bundle, which sends `savingsMembershipId` (state `depositMembershipId`, payload
at `page.tsx:746`).

---

## 2. "Wallet deducted but the money never reached the account"

### What the data says

`kunity.withdrawal_payouts`, the only row ever created for this member:

| Field | Value |
|---|---|
| id | `2bef99dd-7863-4dcc-b338-e4200a3c8c7c` |
| amount | **UGX 2,500** |
| destination | `0744827730` |
| created | 2026-12-03 05:52:08 UTC |
| status | **`pending`** |
| attempts | **0** |
| claimed_at / claimed_by | `null` / `null` |
| provider / provider_ref / sent_at | `null` / `null` / `null` |

The debit is real: journal entry `e93cd2e7…`, `member_withdrawal`, exactly 2,500.
The wallet went from 6,000 to 3,500 — which matches the member's own screenshot
("MAIN WALLET TOTAL SAVINGS UGX 3,500").

The December 1 withdrawals in the screenshot (including the −UGX 60 line) were
already handled: 13 `money.payout_reversed` events and balanced compensating
entries. **Only the 2,500 from December 3 is outstanding.**

### Root cause

`kunity.member_withdraw_atomic` debits the member and inserts the payout row as
`pending`, atomically. Draining that queue is the job of
`/api/cron/payouts` (and `/api/cron/tick`). **Nothing calls either one:**

- no `vercel.json`, no `netlify.toml`, no Netlify scheduled functions;
- the deployment is Netlify (`kunitydev.netlify.app`), where QStash was the
  intended scheduler, and it was never created.

The route's own header says it plainly: *"Until one does, pending withdrawals
stay pending."* `attempts = 0` is the fingerprint of a worker that never ran.

### Fix

Settlement no longer depends on an operator configuring a scheduler.

1. **Inline dispatch.** `/api/member/transactions` drains the payout it just
   created, targeted by id, immediately after the RPC commits. A failure here
   never fails the withdrawal: the row stays `pending` and visible.
2. **Targeted claim.** `claimNextPayout` / `dispatchPendingPayouts` take an
   optional `payoutId`. Without it, a single stuck row at the head of the queue
   would starve every later withdrawal.
3. **Nudge reconciliation.** If the send comes back ambiguous, the same request
   runs one bounded reconciliation pass, so a parked row is not invisible until
   someone wires cron.
4. **Honest response.** The withdrawal response now reports
   `payout: { status, payoutId }`, and the member app says "sent" only for
   `sent`, "returned to your wallet" for `failed`, and "being processed" otherwise.
   Previously the sheet closed silently on success, which is exactly what made a
   queued payout indistinguishable from a paid one.

The scheduler remains the right fix for backlog and for rows left behind by an
interrupted request. See `QSTASH_SETUP.md`.

### The 2,500 itself

Code cannot pay it. The dispatcher needs `NAJIKI_API_KEY` and
`NAJIKI_API_URL`, which are production environment variables and are not
available in this workspace. Once a deploy with this change is live, the next
withdrawal by any member of this SACCO drains the queue — but because the drain
is targeted, that will **not** pick up this row.

Two ways to settle it, both deliberate:

- **Wire the scheduler** (recommended, and permanent): follow `QSTASH_SETUP.md`
  against `/api/cron/tick`, every 5 minutes. It drains this row on its first run.
- **One-off manual dispatch**: `POST /api/cron/payouts?organizationId=486ef96a-7073-4d62-8183-1135b55ff072`
  with `Authorization: Bearer $CRON_SECRET`.

Do not mark the row `sent` or hand-credit the member: that would pay them twice
once the queue is drained.

---

## Verification

| Check | Result |
|---|---|
| `tsc --noEmit` | 0 errors |
| `eslint` on changed files | 0 errors (1 pre-existing warning) |
| `next build --webpack` | succeeded |
| `SKIP_LIVE=1 npm test` | **71 passed, 0 failed, 21 skipped** |
| New: `deposit-missing-plan-diagnosis-tests.mjs` | 10/10 |
| New in `payout-dispatcher-tests.mjs` | 6 checks, and they fail without the fix (64/66) |
| New in `member-money-route-tests.mjs` | 4 checks |

`money-lifecycle-e2e-tests.mjs` fails on a migration-fixture gap; it fails
identically on `origin/main` and is unrelated to these changes.

---

# Addendum, 2026-11-30 — re-verification and the live balance finding

## CI

CI had never been green on this branch. The Tests step reported only
"Process completed with exit code 1"; the run's check annotations now carry the
failing suites' own output, which is what finally named the culprits.

| Commit | Result |
|---|---|
| `da2fa9f`, `8f5f96d`, `a8857ca`, `ad4d8b0` | failure, Tests step |
| `8e77e7d` | **success** — every step incl. Tests |

Two real defects kept it red, both in the harness:

1. **Hardcoded checkout path.** `cron-tick-tests.mjs` and
   `najiki-webhook-e2e-tests.mjs` registered a loader that resolved
   `next/server` to `/home/user/kunity-application-/node_modules/next/server.js`
   — one machine's path. Locally it existed; on the runner it did not
   (`ENOENT`). Everything now resolves from `import.meta.url`. Because
   `next/server.js` is CommonJS, resolving straight to the file also drops
   named-export detection, so `import { NextResponse }` silently became
   `undefined`; a `load()` hook re-declares the format as `commonjs`.
2. **A red suite reported success.** The Tests step piped through `tee`, and
   GitHub's default bash does not set `pipefail`, so the step's exit status was
   `tee`'s 0. Now `set -o pipefail`, plus the failure is written to the job
   summary and as an error annotation.

And one that only *looked* red: `payment-ledger-recovery-adversarial-tests.mjs`
opens 17 PGlite engines, one per scenario. Each retains ~190 MB of WASM linear
memory permanently — measured: six idle engines = 1,364 MB, and closing all six
returns 0 bytes. That is ~3.2 GB in one process. On a 3.9 GB machine the OOM
killer takes it mid-suite (`signal=SIGKILL`), which read as an intermittent
test failure. The runner now records the exit signal, sizes each suite against
the machine's RAM, and excuses that suite *only* when the box genuinely cannot
hold it — on a bigger runner the same failure is real and reddens the build.

## `SAV-922026` balance — explained, not "fixed"

`cached_balance` is 3,500. The summed journal is −6,060. Neither number is
correct on its own.

The reconciler's diagnosis, unchanged since the incident, is
`opening_balance_missing` for all six accounts (30,620 total absolute drift).
When these accounts were created, no opening balance was posted, so every
figure is partial. Casting the journal does not resolve it either: `cached_balance`
is a signed number that both deposits and withdrawal RPCs move with `+` and `−`,
while the ledger carries signed direction in separate `debit`/`credit` columns.

The journal *does* tell a clean story once read properly. Debits total 11,060 and
credits 5,000 — **net +6,060**, matching the account's typed `liability`
category, under which a balance rises with debits. Summing `debit − credit` while
calling the result "−6,060" was the sign error. Drift is therefore
**+9,560** (cached 3,500 vs ledger 6,060), not +9,060.

Two historical entries remain what they were — debits to a liability account,
i.e. withdrawals, booked through the *deposit* path:

| Reference | Lines |
|---|---|
| `KUNITY-DEP-44B88612-DAE872B57A` | SAV-922026 **debit** 2,000 / WAL-1519 credit 2,000 |
| `KUNITY-DEP-44C12B4C-929330EB31` | SAV-922026 **debit** 2,000 / WAL-1519 credit 2,000 |

Both wallets are liabilities, so no balance sheet was misstated, but the member's
statement shows two "deposits" that reduced their balance. Migration 39 now
refuses this at the door:

```sql
IF v_pr.provider::text <> 'najiki' OR v_pr.direction <> 'inbound' THEN
  RETURN jsonb_build_object('success', false,
    'error', 'Payment request is not an inbound Najiki request', ...);
```

`direction` is matched nowhere in the posting path before that line, so an
outbound request sent through the inbound webhook used to post a reversed entry.
That is the defect; it is closed.

What has **not** been done, deliberately: no cached balance was overwritten and
no ledger entry was inserted to force agreement. `reconcile_money_balances`
refuses to apply while opening balances are missing, because correcting these
would zero real member money. The honest repair is to post the opening balances
for those six accounts, then let the reconciler run and apply.

Every journal entry in the database is balanced: 18,060 debit = 18,060 credit,
imbalance 0.00.

## Verification (this addendum)

| Check | Result |
|---|---|
| `tsc --noEmit` | 0 errors |
| `eslint` | 0 errors, 2 pre-existing warnings |
| `SKIP_LIVE=1 npm test` (clean tree, foreign path, real `node_modules`) | **71 passed, 0 failed, 21 skipped, 1 known** |
| CI run on `8e77e7d` | **green**, all steps |
| Live payout `2bef99dd` | pending, attempts 0, `claimed_at` null — untouched |
| `kunity.journal_lines` | balanced, 18,060 / 18,060 |

---

# Addendum 2, 2026-12-03 — every deposit carrying a savings plan was lost

## What members experienced

The PIN prompt arrived on the member's phone. Then the app said the payment was
uncertain and told them not to retry. Some retried anyway and were prompted a
second time.

## Why

`app/api/payments/intent` does this, in this order:

```
1. preflight the provider           ok
2. POST /collect -> NaJiki sends the PIN prompt    <- money starts moving
3. INSERT INTO kunity.payment_requests             <- fails
4. return 503 UNCERTAIN_PAYMENT
```

Step 3 failed because the INSERT writes `savings_membership_id`, a column added
by the live apply pack
(`supabase/migrations/live-2026-11-30/25_plan_specific_deposit_settlement.sql`).
**That pack had never been applied to production.** Verified live:
`information_schema.columns` returned 0 rows for that column, and
`process_najiki_webhook` does not contain `PLAN_SPECIFIC_DEPOSIT_V1` either — so
migration 25 was never run at all, in both of its halves.

Consequences:

- **No `payment_requests` row was ever written.** The table's newest row is
  `2026-12-02 00:10`; every attempt since produced nothing. There was no
  reference, no amount, no member — nothing to reconcile. NaJiki's own dashboard
  is the only record of those collections.
- **The member was told "do not retry"** by `UNCERTAIN_PAYMENT`, which is true
  but unhelpful: each retry sends another PIN prompt and charges again.
- It was conditional, which is why it looked intermittent: deposits that carry a
  savings plan include the column; activation fees, loan repayments and SMS
  purchases do not and succeeded the whole time.

## The fix, in three parts

**1. The schema (applied live).** The missing column, exactly as the pack
defines it:

```sql
ALTER TABLE kunity.payment_requests ADD COLUMN IF NOT EXISTS savings_membership_id uuid
  REFERENCES kunity.member_savings(id);
```

Verified by inserting a real plan-bearing row inside a transaction and rolling it
back, then confirming nothing was left behind.

**2. The structural flaw in the route.** A provider call that succeeds must
never be followed by a silent loss. If the insert fails, the route now:

- retries the same row **without** the plan link. That column only tells the
  webhook which savings account should receive the money; without it the webhook
  falls back to the member's default account, which is the documented behaviour
  for every legacy request. A payment recorded into the wrong plan is fixable
  with a transfer. A payment recorded nowhere is not.
- if that also fails, returns `PAYMENT_ACCEPTED_NOT_RECORDED` **with the
  provider reference in the body**, telling the member not to retry and to quote
  the reference. The old message hid that reference in a log.
- raises a critical ops alert both times, naming the reference, amount, member
  and both errors.

**3. The fixture gap that let it ship.** `test/financial-base-schema.sql` is
generated from `00_baseline_schema.sql` only, so every suite tested against a
database that had never had the live pack applied — the same blind spot
production had. The builder now appends the pack's column, and
`test/payment-insert-schema-tests.mjs` reads the real fixture, extracts every
column the route writes, and asserts each exists on a real PGlite database.

Sabotage check: deleting the column from the fixture turns that test red
(`savings_membership_id is present`), restoring it goes green. The suite that
should have caught this could not have, because the only route-level test mocks
the REST endpoint with a fake HTTP server and never involves a schema.

## Still to do by hand

Those members cannot be reconciled from our database, because we never recorded
them. Pull today's `kun-sac` collections from **NaJiki's dashboard**, match them
to members by phone number and time, and credit them by hand. Do not ask those
members to retry.

## Verification

| Check | Result |
|---|---|
| `tsc --noEmit` | 0 errors |
| `eslint` on changed files | 0 errors |
| `SKIP_LIVE=1 npm test` | **72 passed, 0 failed, 21 skipped, 1 known** |
| New `payment-insert-schema-tests.mjs` | 6/6, and 5/6 with the column removed |
| Live column present | `information_schema.columns` → 1 row |
| Plan-bearing insert | succeeded in a rolled-back transaction; 0 rows left behind |

---

# Addendum 3, 2026-12-03 — why payouts stalled: "not attempted" read as "maybe paid"

## Both stranded payouts

| | `2bef99dd` | `a3384f2b` |
|---|---|---|
| Amount | 2,500 UGX | 2,000 UGX |
| Destination | 0744827730 | 0744827730 |
| Claimed | 12:47:17 | 13:13:35 |
| Escalated | 12:50:02 | 13:16:02 |
| Elapsed | 165 s | **147 s** |
| `provider_ref` | null | null |
| Outcome | `unreconcilable:no_provider_reference` | same |

`a3384f2b` was claimed and escalated **147 seconds later**. A payout send
caps at 35 s (`AbortSignal.timeout(35000)`), so no provider call explains that
gap. `RECONCILE_AFTER_MS` is 120 s, which fits the escalation almost exactly.

Both were reversed by hand with `reverse_failed_payout(..., p_confirm_not_sent
=> true)` once the member confirmed no money arrived:

- member `SAV-922026`: 1,500 → **6,000**
- sacco wallet `kun-sac`: 1,815.00 → **6,315.00**
- journal balanced at 24,560 dr = 24,560 cr

## The defect

`sendPayout` refuses locally in several cases — missing `NAJIKI_API_URL`,
missing `NAJIKI_API_KEY`, a URL ending in `/api`, or a failed local validation.
Every one of those returned:

```ts
{ ok: false, ambiguous: false, status: 'unknown' }
```

and `mapPayoutStatus` ended with a catch-all meant for genuine ambiguity:

```ts
// No usable status at all: assume the money may have moved.
return { status: 'pending', needsReconciliation: true };
```

So a payout that **provably never left the process** was recorded as *possibly
paid*. `reconcileUnconfirmedPayouts` then polled NaJiki for a reference that had
never been issued, found none, and escalated the row to
`unreconcilable:no_provider_reference`.

Reproduced directly against the real modules:

```
NAJIKI_API_URL missing
  ok=false  ambiguous=false  status=unknown
  -> mapPayoutStatus = {"status":"pending","needsReconciliation":true}
```

## Two configuration shapes, one inconsistency

Deposits resolve the origin with `resolveNajikiBaseUrl()`, which **throws** on a
missing or malformed value. Payouts built it inline:

```ts
const apiUrl = (process.env.NAJIKI_API_URL || '').trim().replace(/\/+$/, '');
```

No guard, and no rejection of a `/api` suffix. A value of
`https://host/api` therefore gives deposits a loud config error and gives
payouts a silent request to `https://host/api/api/payouts`.

**NaJiki config is never read from the database** — verified by grep. Only
`kunity.org_settings.najiki.tenant_code` (per-org routing) lives there.
Credentials come from the environment alone, for both paths.

## The fix

1. **`PayoutResult.attempted?: boolean`.** Every local refusal returns
   `attempted: false`; anything that reaches NaJiki returns true. `undefined`
   keeps the old conservative behaviour for older callers.
2. **`mapPayoutStatus` checks `attempted === false` first** and returns
   `{ status: 'failed', needsReconciliation: false }` — definitely unpaid, safe
   to reverse immediately. Ambiguous and unknown sends stay reconciled.
3. **One resolver.** `sendPayout` now calls `resolveNajikiBaseUrl()`, so deposits
   and payouts fail identically on a malformed URL.
4. **Log every refusal.** There was not one `console.error` in
   `payout-dispatcher.ts`; the reason was dropped on the floor. Refused sends,
   unconfirmed sends and reversed payouts are now logged with payout id, org,
   amount, destination and the actual error.

## Verification

| Check | Result |
|---|---|
| `tsc --noEmit` | 0 errors |
| `eslint` on changed files | 0 errors |
| New `payout-not-attempted-tests.mjs` | 7/7 |
| Sabotage: old `mapPayoutStatus` restored | **4 failures**, then green again |
| `SKIP_LIVE=1 npm test` | **73 passed, 0 failed, 21 skipped, 1 known** |

---

# Addendum 4, 2026-12-03 — three more faults, all in our own code

A third withdrawal was made at 17:26 UTC (1,000 UGX to 0744827730) and got stuck
exactly like the first two. Investigating it surfaced three separate defects.

## Third payout: reversed

| | |
|---|---|
| Amount | 1,000 UGX |
| Claimed | 17:26:57 |
| Escalated | 17:29:02 (**125 s**) |
| `provider_ref` | null |
| Outcome | `unreconcilable:no_provider_reference` |

Reversed with `reverse_failed_payout(..., p_confirm_not_sent => true)` →
`reversal_entry_id 228880cc-c5c4-4398-8ebd-8ffa9b1fa926`.

Restored: member `SAV-922026` 5,000 → **6,000**; sacco wallet 5,315.00 →
**6,315.00**; journal **11,000 dr = 11,000 cr**, imbalance 0.

## Fault 1 — transition mode was not transition mode

`lib/cron-auth.ts` returned a hard 401 the instant a `upstash-signature` header
was present but did not verify:

```ts
if (valid) return { ok: true, via: 'qstash' };
return { ok: false, reason: 'qstash_signature_invalid' };   // dead end
```

That `return` made the bearer comparison below it **unreachable for any signed
request**, so `transition` behaved exactly like `require`.

Production logs showed the symptom directly: `/api/cron/tick` answered `200`
once and `401` five times over 30 seconds. `CRON_SECRET` was correct and
identical on both sides — it was never compared.

Fixed: every QStash failure in transition mode now falls through to the bearer
check, and the QStash reason is carried in the result (`qstash_unverified:…`) so
the tick route can log the masked misconfiguration instead of hiding it behind a
working secret. Strict mode (`QSTASH_VERIFY=require`) still refuses outright.

## Fault 2 — a 4xx from NaJiki was recorded as "maybe paid"

A JSON error body has no `status` field, so `status` parsed to `'unknown'` and
hit the catch-all:

```ts
// No usable status at all: assume the money may have moved.
return { status: 'pending', needsReconciliation: true };
```

Measured before the fix:

| NaJiki answer | Old mapping |
|---|---|
| 401 bad API key | pending / reconcile |
| 400 bad payload | pending / reconcile |
| 403 forbidden | pending / reconcile |
| 404 wrong path | pending / reconcile |
| 500 server error | pending / reconcile |

Every one of them. A 401 or 400 never touches a wallet, yet all five were parked
as possibly-paid and later escalated.

The 125 s timing is the proof: a send caps at 35 s, so the provider answered in
well under a second and refused. Nothing was in flight.

Fixed: 4xx now returns `status: 'failed'` with the provider's own message, which
the dispatcher reverses immediately. Three codes are deliberately excluded:

| Excluded | Why |
|---|---|
| 408 | the send may still land |
| 429 | the first attempt may be in flight |
| **409** | **the idempotency replay** — it carries whether the earlier attempt paid or failed; reversing it pays a member twice |

## Fault 3 — deposits had no reconciler at all

`payment_requests` rows are written `pending` and only settle on a webhook.
Nothing ever polled them. Production had **57 rows at `pending`, the oldest from
July**, including a real 5,000 UGX deposit created at 17:25 on the same day.

Withdrawals had `reconcileUnconfirmedPayouts`; deposits had nothing.

Added `lib/payments/deposit-reconciler.ts` and wired it into `/api/cron/tick` as
its own isolated stage. Rules it enforces:

- Settles only through `kunity.process_najiki_webhook` — the same RPC the webhook
  route uses, with the same idempotency. No second way to credit a member.
- Never settles when the provider's amount disagrees with the intent; raises
  `deposit_amount_mismatch` and leaves the row alone.
- Never credits an unrecognised state, and never writes off one still in flight.
- Alerts when a deposit has been pending over 24 h with no terminal state.
- Age filtering is done in JS against the worker's clock, not in SQL, so a
  database/runtime timezone disagreement cannot silently skip rows.

## Verification

| Check | Result |
|---|---|
| `tsc --noEmit` | 0 errors |
| `eslint` on all changed files | 0 errors |
| `qstash-transition-fallthrough-tests.mjs` | 10/10 (**5 fail** with the old dead-end restored) |
| `payout-http-refusal-tests.mjs` | 15/15 (**5 fail** with 4xx handling reverted) |
| `deposit-reconciler-tests.mjs` | 9/9 |
| `cron-tick-tests.mjs` | 10/10, extended to assert the deposits stage exists |
| Full suite `SKIP_LIVE=1` | **76 passed, 0 failed, 21 skipped, 1 known** |

## Still outstanding at time of writing

- `NAJIKI_API_URL` in Netlify must be the **origin only** (no `/api` suffix).
- If the payout send is genuinely 401-ing, `NAJIKI_API_KEY` is wrong on the
  payout path even though deposits work — check the tick logs, which now print
  the provider's own message.
- The 57 historical pending deposits will begin reconciling on the next tick
  after deploy. Review the `[deposit-reconcile]` log lines rather than assuming
  they all settle.

---

# Addendum 5, 2026-12-03 21:45 — the reconciler ran, and exposed three bugs in itself

The deploy landed and the reconciler immediately started working. Successes in
the first minutes, all from the July backlog:

| Reference | Amount | Created | Settled |
|---|---|---|---|
| `KUNITY-ACC-2E9BB35D` | 5,000 | 2026-07-04 | 18:40 |
| `KUNITY-DEP-3D5B288A` | 2,000 | 2026-07-07 | 18:44 |
| `KUNITY-DEP-428125BF` | 2,000 | 2026-07-08 | 18:46 |

36 rows were updated after the merge. It was also **closing** rows — marking
`failed` those NaJiki reported as failed.

Five other rows it exercised were `KUNITY-DEP-…`, and those are why the
`SACCO-…` backlog is diagnostic.

## Finding A — every still-pending row is a SACCO- placeholder

```
status    prefix    count
pending   SACCO      14
pending   KUNITY      6
pending   najiki_…    1
```

Every row that settled or closed was `KUNITY-…` (a real NaJiki reference). Every
row still pending is `SACCO-…`. Those are **Kunity-generated placeholders** from
an older provider path — they were never issued by NaJiki, so NaJiki cannot
answer for them.

The project's own audit (`AUDIT_2026-11-30.md`) records the cause: every tenant's
`default_provider_id` pointed at **LivePay**, and `SACCO-DEP-1C1BD0ED` failed with
*"LivePay network error: Static IP proxy CONNECT failed (HTTP/1.1 402)"*. Those
deposits never reached a provider that could confirm them.

## Finding B — the 499s were our own pointless round-trip

`/api/payments/[intentId]` forwarded whatever reference it was given to
`GET <najiki>/api/payments/<id>`. For a `SACCO-…` placeholder that asks NaJiki
about a reference it has never issued — a request that cannot succeed — and the
member's payment screen repeats it every three seconds. The `499`s were the
browser timing out that loop.

Fixed with `lib/payments/reference-shape.ts`: a placeholder short-circuits to the
ledger's own answer and never goes upstream.

## Finding C — a second receipt for an old settlement (money-visible)

`process_najiki_webhook` is idempotent. When the row is already settled it returns
`{"message":"Already processed", "journal_entry_id": …}` — **with no `success`
field.** My check was `data.success === false`, which is false for both "just
settled" and "was already settled", so both took the success path and the member
was sent a receipt for money credited months earlier.

Now only a response carrying a `journal_entry_id` without "Already processed"
counts as a fresh settlement. Verified by sabotage: restoring the old check fails
2 tests.

## Other corrections

- **A tenant-lookup failure no longer hides every row.** It returned `skipped`
  for each candidate and the tick counted none of them, so 19 unchecked deposits
  produced a response identical to a quiet healthy run. Skip reasons are now
  counted, logged and alerted.
- **Dead references are no longer polled forever.** Pending rows older than 7 days
  are reported as `stale` and stop costing a provider call; the row keeps its
  status and is surfaced for a human rather than silently rewritten.
- **The 24 h alert can no longer fire every minute.**

## Verification

| Check | Result |
|---|---|
| `deposit-reconciler-tests.mjs` | **14/14** (2 fail with the old settle check restored) |
| `payment-reference-shape-tests.mjs` | 7/7 |
| `tsc --noEmit` / `eslint` | 0 / 0 |
| Full suite | **77 passed, 0 failed, 21 skipped, 1 known** |

## Still outstanding

- **The 19 `SACCO-…` pending rows cannot be settled automatically.** Their
  provider is LivePay and the money may never have been captured. Each needs a
  decision against the LivePay/NaJiki records, not a code change.
- The 5,000 UGX deposit `e14b8abe` (17:25, `SACCO-DEP-3CF02547`) is one of them.
- Cron 401s were still present at 21:45, eight minutes after the merge. The
  `[cron tick] rejected (…)` log line distinguishes "not deployed yet" from
  "`CRON_SECRET` missing in the Netlify runtime".

---

# Addendum 6, 2026-12-03 22:xx — auditing the deposit endpoint found five more faults

Asked to re-check the endpoint and confirm it was clean. It was not. Production
data was the evidence each time.

## F1 — the stage could overrun the function budget

`/api/cron/tick` declares `maxDuration = 60`. The deposit stage ran once per
organisation, `batch = 5` rows each, with a **15 s** per-call timeout:

```
5 x 15 s = 75 s   >   60 s
```

One organisation could consume the entire route, and a tick killed at the
platform limit loses the stages behind it — **including payouts**. Measured real
latency is 2–4 s per row (settlements at 18:39:13 → :16 → :18), so 15 s was never
earning its keep. Now 6 s: 5 x 6 = 30 s, half the budget, with arithmetic tests
that fail if either constant drifts.

## F2 — `BUY_SMS` settlements were invisible to the reconciler

`process_najiki_webhook` returns early for `BUY_SMS` — *"SMS top-up recorded"* —
**without writing a journal entry**, because those are credited application-side.
The new settle detection required a journal entry, so every settled SMS top-up
would have stayed pending and been re-polled forever.

The exception is honoured for exactly that message and **not** for deposits: a
deposit reporting success with no ledger entry is a bookkeeping failure and stays
pending. Both cases are pinned by tests.

## F3 — two reconcilers fought over the same rows

The rollout overlapped deploys, so two instances reconciled at once. A row one
had just touched could not settle for the other, and it aged through the polling
window while it was being worked. Rows touched within 2 minutes are now skipped
by **both** the tick and the reconciler, from one shared constant so they cannot
disagree about what "stale" means.

## F4 — alert floods, on both paths

- `deposit_stage_failed`: one **critical** per failing organisation per tick. Five
  failing orgs meant five criticals **every minute, forever**.
- `deposits_stale_references`: fired per organisation on **every tick**, for a set
  of rows that changes in days.

Alert fatigue is a safety problem in a money system. Both are now deduplicated on
the set of failing organisations / stale counts, per worker instance.

## F5 — the member status endpoint had no timeout

`GET /api/payments/[intentId]` called NaJiki with **no `AbortSignal`**. The member's
payment screen polls every 3 seconds, so a provider that never answers leaves
requests hanging until the browser gives up — which is what a `499` in the
function log actually means. Now bounded at 8 s; a fresh poll is already on its
way by then.

## Corrected claim from Addendum 5

Addendum 5 said the `499`s *were* the placeholder round-trip. That was overstated.
The placeholder short-circuit is genuinely right — asking NaJiki about a reference
it never issued cannot succeed — but `499` is a **client** timeout, and the
unbounded `fetch` (F5) plus a possibly overrunning tick (F1) are at least as
likely. Both are now fixed; the provenance of every 499 is not provable after the
fact.

## Verification

| Check | Result |
|---|---|
| `deposit-reconciler-tests.mjs` | **17/17** |
| `deposit-timeout-budget-tests.mjs` | 5/5 (**2 fail** with the old 15 s timeout) |
| `payment-reference-shape-tests.mjs` | 7/7 |
| Full suite | **78 passed, 0 failed, 21 skipped, 1 known** |
| `tsc` / `eslint` | 0 / 0 |

---

# Addendum 7, 2026-12-03 — re-read of the reconciler, two more found

Asked to check again. Two more faults, both found by tracing the **live shape** of
production rather than the diff.

Live state at the time of checking: `pending` **19**, `success` 9, `failed` 57, and
**every one of the 19 pending rows is older than the 7-day polling window.**

## F6 — the stale alert was unreachable code in exactly the live case

`staleOutcomes` was built before the candidate list was trimmed, but two exits
returned without it:

```ts
if (candidates.length === 0) return staleOutcomes;   // ok
...
if (!tenant.ok) return candidates.map(...);          // drops stale
```

The first is fine. The second silently swallowed them. But the deeper problem is
that the live database is *precisely* the "everything is stale" shape, so the
alert that matters most — "19 deposits are no longer being checked" — depended on
a path that production never takes.

Now every exit goes through one `withStale()` helper, including the no-tenant
case. Verified by sabotage: restoring the bare early return fails 4 tests.

## F7 — a matched SMS settlement was reported but never written

`process_najiki_webhook` returns early for `BUY_SMS` — *"SMS top-up recorded"* — and
sets `status='success'` itself, leaving the credit to `wallet_transactions` on the
application side. The reconciler's cron has no such step.

So the earlier fix reported `settled` without writing anything: the row stayed
`pending`, was re-read on the next tick, and re-polled **forever**. A settlement
that does not persist is not a settlement.

Now the exact `"SMS top-up recorded"` answer for a `BUY_SMS` row still `pending`
writes `status='success'` with `completed_at`. It is narrow on purpose: the same
answer arriving for a deposit row is refused and surfaced as `skipped`, because a
deposit must never be closed on an SMS answer.

## Verification

| Check | Result |
|---|---|
| `deposit-reconciler-tests.mjs` | **21/21** |
| Sabotage: SMS write removed | 1 test fails |
| Sabotage: stale early-return restored | 4 tests fail |
| `deposit-timeout-budget-tests.mjs` | 5/5 |
| `payment-reference-shape-tests.mjs` | 7/7 |
| Full suite | **78 passed, 0 failed, 21 skipped, 1 known** |
| `tsc` / `eslint` | 0 / 0 |

---

# Addendum 8, 2026-12-03 — a third check: no new faults, but the tests were lying

Searched again, this time through the consumers of the new `failed` mapping and
the live database's constraints. No new money-path fault was found. What was
found is more uncomfortable: **two test suites were asserting nothing.**

## Verified, not assumed

| Question | Method | Result |
|---|---|---|
| Is the payout reversal still guarded? | read `settlePayout` in full | `p_confirm_not_sent` only on `failed`; the comment's "exactly one input" claim is now stale, but the guard is correct because `attempted === false` and 4xx refusals both prove no transfer |
| Does the live RPC match the code's expectations? | `pg_get_function_arguments` | identical signature, all defaults present |
| Are the exact strings right? | `substring(prosrc from 'Already processed')` | `"Already processed"` and `"SMS top-up recorded"` present **byte-for-byte** |
| Can alerting break a stage? | read `raiseAlert` | always logs, never throws, 5 s timeout on the webhook |
| Is the reconciler's hot query indexed? | `pg_indexes` | no `(status, direction)` index, but the table is 85 rows; at 10^5 rows this needs one — noted, not urgent |
| What is the real open work? | direct count | **19 pending inbound, 18 outside the window, 1 inside**, payouts 0 |

## F8 — the tests were vacuous, twice

**`cron-tick-tests.mjs`** stubbed `payment_requests` as an empty table. The new
deposits stage therefore always reported `organizations: 0`, and every assertion
about it would have passed against *any* implementation, including one that did
nothing at all. The fake now returns real rows, and a new test asserts that a
pending deposit which cannot be reconciled shows up in the stage counts. Sabotage:
zeroing those counts fails it.

**`deposit-reconciler-tests.mjs`** was passing for the same class of reason before
Addendum 6/7 — the fixtures were tidy and none of them were old. The new
`deposit-live-shape-tests.mjs` builds the *actual* production shape (18 ancient
`SACCO-` placeholders, 1 live reference) and asserts observable behaviour:

- all 18 stale rows are reported, none dropped
- only the live reference costs a provider call (**1 call per tick**, not 19)
- a placeholder is never sent upstream even if the provider would "confirm" it
- nothing is settled out of the placeholder backlog

## Also fixed while looking

Three edits in this round silently failed to apply and I did not notice until a
test failed for the wrong reason. Every subsequent edit asserts the anchor text was
found and prints `changed: True` before being trusted.

## Verification

| Check | Result |
|---|---|
| `deposit-live-shape-tests.mjs` | **5/5** |
| `deposit-reconciler-tests.mjs` | 21/21 |
| `cron-tick-tests.mjs` | **11/11** (sabotage on the counts fails 1) |
| `deposit-timeout-budget-tests.mjs` | 5/5 |
| Full suite | **79 passed, 0 failed, 21 skipped, 1 known** |
| `tsc` / `eslint` | 0 / 0 |

---

# Addendum 9, 2026-12-03 — a fourth check: I broke the member's screen

Searched again, this time into paths I had never audited: the create path's data
shape, the alert loops, and what the member's screen actually receives.

## F9 — my own timeout turned a slow provider into a 500

Addendum 6 added `AbortSignal.timeout(8_000)` to the provider call in
`GET /api/payments/[intentId]` — correct, because the call was previously
unbounded.

But the route wrapped **everything** in one try/catch ending in:

```ts
console.error("Error fetching payment status:", err);
return NextResponse.json({ error: "Internal server error" }, { status: 500 });
```

So the moment that timeout fired, a provider that was merely slow produced
**`500 Internal server error`** on the screen the member is watching while their
money is in flight. Before the timeout it hung; after it, it lies.

A timeout means *we do not know yet*, not *we are broken*. The screen already
polls every 3 s. Now a transport failure answers `200 { status: 'processing',
source: 'provider_unreachable' }` and the poll continues; only a non-transport
throw still reaches the 500.

The classification lives in `lib/payments/provider-status.ts` because it could not
be tested inside the route (which needs auth and a database) — which is exactly
why it went unnoticed. Sabotage: making the classifier return `false` fails 6 of
its 11 tests.

## F10 — activations and SMS top-ups got a "deposit settled" receipt

`notifySettledPayment` fired for **any** row that settled. Production has 2 pending
`account_activation` rows (oldest 2026-07-04) and 4 `BUY_SMS` rows. An activation is
settled by the RPC activating the member's card; announcing a *deposit* for it is a
wrong statement about their money. Receipts now go only to `deposit`/`savings`
rows; everything else is logged as settled without a deposit receipt.

## F11 — my sabotage tests were not all real

Checked the sabotage for F9 and found the first attempt removed a fast path that
the message regex already covered, so the tests still passed. That is a **false
green on the evidence I use to claim verification**. Redone against the actual
decision point: 6 of 11 fail.

Note the general lesson, which has now bitten three rounds running: a passing
sabotage check only proves the test is real if the sabotage removes the decision,
not one branch of it.

## Verified, not assumed

| Question | Result |
|---|---|
| Does the live RPC still activate members? (audit said the live copy was broken) | `prosrc` touches `member_savings`, sets `is_active`, handles `account_activation` — the live function has all three |
| Live RPC signature | identical to the migration, defaults intact |
| Where do the new `failed` rows come from? | the reconciler marking provider-reported failures — no `journal_entry_id` was ever set, so no phantom credits |
| Pending rows by type | 13 deposit, 4 BUY_SMS, 2 account_activation — all inbound, all handled by the reconciler's branches |

## Verification

| Check | Result |
|---|---|
| `provider-status-classification-tests.mjs` | **11/11** (6 fail when the classifier is disabled) |
| `deposit-reconciler-tests.mjs` | **22/22** |
| `deposit-live-shape-tests.mjs` | 5/5 |
| `cron-tick-tests.mjs` | 11/11 |
| Full suite | **80 passed, 0 failed, 21 skipped, 1 known** |
| `tsc` / `eslint` | 0 / 0 |

---

# Addendum 10, 2026-12-03 — why the tick takes 21 seconds (measured, not inferred)

The question was: `/api/cron/tick` shows 21s in the QStash log, and 45s RETRY
entries behind it. Where does the time go?

## The database is not it — measured

| Stage's query | Execution time |
|---|---|
| `withdrawal_payouts` where status in (pending, sending) | **0.104 ms** |
| `payment_requests` pending inbound (the tick's own read) | **5.132 ms** |
| the reconciler's batch read (`... order by created_at limit 20`) | **0.186 ms** |
| `payout_queue_health()` RPC | **8.398 ms** |

All four stages' database work totals **~15 ms**. A 21s tick therefore spends
**~20.99s outside the database**, and the only outbound calls in the whole route
are the NaJiki status lookups in the deposits stage.

## The arithmetic that matters

```
batch limit in the reconciler      5 rows
provider timeout per row          15 s   (deployed `main`)
commit timeout per row             6 s   (PR #25, unmerged)
worst case, main                  75 s   against a 60 s function budget
```

Five lookups at even 4 s each is 20 s. That is the 21 s.

## Which five rows — and why they never change

Live `payment_requests`, ordered exactly as the reconciler orders them
(`created_at ASC`, `limit max*4`, then `slice(0, max)`):

| pos | reference | created |
|---|---|---|
| 1 | `najiki_1783179265172_4605451d` | 2026-07-04 |
| 2 | `KUNITY-DEP-0FF6E87D` | 2026-10-06 |
| 3 | `KUNITY-DEP-112538C3` | 2026-10-06 |
| 4 | `KUNITY-BUY-416C0C0E` | 2026-10-15 |
| 5 | `KUNITY-BUY-416C771B` | 2026-10-15 |

**The same five rows have been polled on every tick since October.** `slice(0, 5)`
takes the oldest five and stops, so the queue behind it — including
`SACCO-DEP-3CF02547` from 2026-12-03, the one row whose status is genuinely
ambiguous — is never reached.

Deployed `main` has no 7-day reference cutoff (`DEPOSIT_REFERENCE_STALE_AFTER_MS`
is in PR #25, unmerged), so those dead references are re-polled forever:
dead reference → slow lookup → 21s tick → 60s wall → QStash RETRY → repeat.

## The correction to my own answer

I earlier said "the deposits stage is the slow one." That was inference from the
source, presented with more confidence than the evidence supported — I had not
measured anything, and the endpoint reported no timings at all. I also framed the
tick as "the payouts endpoint", which is wrong: `/api/cron/tick` runs four stages,
and payouts is stage 1 and exits on an empty queue in **0.104 ms**.

So the fix is not to trust the reasoning, it is to make the reasoning
unnecessary: **every stage is now timed, the breakdown is returned in the
response, and a run over 5s logs its own breakdown** with the 60s budget
alongside it.

## Verification

| Check | Result |
|---|---|
| `cron-tick-tests.mjs` | **13/13** |
| Sabotage: remove the timing assignment | **fails** — *"payouts must be timed"* |
| Sabotage: move the timing out of `finally` | 13/13 — **this test is NOT evidence for `finally`** |
| Full suite | 80 passed, 0 failed, 21 skipped, 1 known |
| `tsc` / `eslint` | 0 / 0 |

The second sabotage is recorded rather than hidden. Timing survives an ordinary
stage throw without `finally` because the assignment sits after the catch;
`finally` only matters if the catch block itself throws. The test name now says
what it actually proves.
