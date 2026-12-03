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
