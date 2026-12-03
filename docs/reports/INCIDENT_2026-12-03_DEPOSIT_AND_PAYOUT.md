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
