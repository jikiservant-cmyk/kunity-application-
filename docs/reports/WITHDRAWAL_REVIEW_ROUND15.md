# Round 15: the 11-point withdrawal review — what was real, what was not

Date: 2026-11-30 · branch `arena/2b69cac1-kunity-application`
Live project: `vzvtirgkjvhnnqwmpsbj` (schema `kunity`)

Every point below was re-probed against the live database before anything was
changed. Two of the eleven were verifiably wrong, one was moot, and the rest were
real. Nothing here is repeated from the review without a query behind it.

---

## 1. Verdicts

| # | claim | verdict | evidence |
|---|---|---|---|
| 1 | `FOR UPDATE` on `members` deadlocks against FK checks | **REAL** | 10 child tables carry an FK to `kunity.members`; every insert takes `KEY SHARE`, which conflicts with `FOR UPDATE` |
| 2 | savings-product checks fail open | **REAL** | NULL `allows_withdrawals`, soft-deleted product, NULL `member_savings.status` all passed |
| 3 | `_money_audit` / `_profile_or_null` lack a `REVOKE` | **FALSE** | `has_function_privilege('anon'|'authenticated')` = false on all 10 helpers |
| 4 | the result leaks the SACCO float | **REAL** | `float_after` was in the returned JSON *and* in the stored replay |
| 5 | `payout_status` lives only in a JSON blob | **REAL** | nothing recorded that cash still had to leave; no worker could pick it up |
| 6 | three sources of truth for a balance | **PARTIAL** | no trigger exists on `journal_lines`/`accounts`/`sacco_wallets`, so nothing double-applies — but nothing reconciles either. Fixed in file 08 |
| 7 | limit semantics are inconsistent | **REAL** | 0 removed a cap; a typo'd limit was silently ignored |
| 8 | the NaN guard does not work | **REAL** | `NaN = NaN` is TRUE in Postgres, so `p_amount <> p_amount` is FALSE for NaN — the guard was dead code |
| 9 | audit rows have no actor | **REAL** | `kunity.profiles` is empty live, so `created_by` is always NULL |
| 10 | absolute wallet write loses an update | **REAL** | `SET balance = v_wallet.balance - n` trusts a stale read |
| 11 | misc | **MIXED** | key-in-reference and `GRANT ALL`: real. `org_settings` UNIQUE: already the PK. 4-arg overload: does not exist |

## 2. What changed, by file

**`01_prerequisites.sql`** — `money_idempotency_keys` was granted `ALL` to
`service_role` (`acl` = `arwdDxtm`: DELETE + TRUNCATE). Truncating it erases
replay protection for every money request. Now `SELECT, INSERT, UPDATE`, plus an
explicit `REVOKE REFERENCES, TRIGGER, MAINTAIN, DELETE, TRUNCATE`. That second
`REVOKE` is needed because privileges that arrive through PUBLIC's implicit
default survive `REVOKE ALL ... FROM PUBLIC`.

**`03_account_helper_and_idempotency.sql`** — `_money_claim_idempotency` refuses
a key longer than 200 characters with `22023` instead of letting the CHECK raise
`23514` (a 500).

**`06_withdrawal_settings.sql`**
- `FOR NO KEY UPDATE` on `members` and `accounts`.
- the savings check is one `LEFT JOIN` with `count(*) FILTER (…)`, failing closed
  on a missing product (`withdraw.allow_unspecified_accounts`, default false).
- `p_amount = 'NaN'::numeric` and `±Infinity` guards.
- new `_setting_limit_num` / `_setting_limit_int`: a non-numeric or negative limit
  is a hard error, and a zero on *any* of the three limits disables withdrawals.
  Failing closed is the point — an admin typo used to make the SACCO less safe.
- float is debited with `balance = balance - p_amount … AND balance >= p_amount`
  and `IF NOT FOUND → 22023`; a lost update is now impossible.
- reference is `WD-` + 32 hex, with **no** client idempotency key in it.
- the member result drops `float_after` and gains `payout_id`; the audit keeps
  both `float_after` and `actor_raw`.

**`07_withdrawal_payouts.sql`** *(new)* — the payout queue, written in the same
transaction as the debit. `UNIQUE (organization_id, idempotency_key)` is the
permanent replay backstop, `UNIQUE (journal_entry_id)` stops one debit paying out
twice, and `status <> 'sent' OR provider_ref IS NOT NULL` stops a payout being
closed without a provider reference.

**`08_balance_reconciliation.sql`** *(new)* — `v_account_ledger_balance`,
`v_balance_drift`, `v_float_position` and `reconcile_money_balances()`. Read-only
by default; `p_apply => true` corrects and audits every account it touches. The
float is reported, never rewritten: it is a cash position, not a ledger value.

## 3. Live verification (rolled back, nothing permanent)

```
NaN amount                 -> 22023 Withdrawal amount must be a finite number greater than zero
Infinity amount            -> 22023 Withdrawal amount must be a finite number greater than zero
limit '5OO000'             -> The withdrawal limit withdraw.max_per_txn is not a number; fix it in Admin > Settings
max_per_day = 0            -> Withdrawals are disabled for this SACCO (a limit is set to zero)
250-character key          -> 22023 A valid idempotency key is required for this operation
100 withdrawal             -> ok, float_after in result = false
payout row                 -> pending / phone=0706775564 / 100
audit metadata             -> float_after=true actor_raw=true
replay                     -> replayed=true, and it does not leak the float
reconcile (report only)    -> out_of_balance=4 total=21000, changed_anything=false, audit_rows=0
reconcile (apply)          -> corrected=4, drift_rows_left=0, audit_rows=4
reconcile (apply again)    -> corrected=0   (idempotent)
```

`acl` after the fix: `money_idempotency_keys` and `withdrawal_payouts` are
`service_role=arw` only; `anon` and `authenticated` have nothing.

## 4. The part that is still open

- **`process_livepay_webhook` cannot touch a withdrawal** — it only reads
  `payment_requests`, so there is no double-decrement on the payout leg. It has
  its own defect: it debits `SYS-WALLET-01` in the journal and then only bumps
  `sacco_wallets.balance`. A member is credited in the ledger whose
  `cached_balance` never moves, and `sacco_wallets` is updated with no
  `deleted_at` filter. Not fixed in this round; it is a deposit-path change.
- **Live drift is real and was left alone.** `v_balance_drift` reports 4 member
  wallets: net **+19,000** (12,000 + 6,000 + 2,000 − 1,000), total absolute
  21,000. An earlier draft of this note said "21,000 across 4 wallets"; that
  conflated the signed total with the absolute total. Correcting it is a
  decision, not a cleanup: `reconcile_money_balances(…, true)` is available and
  audited. It has not been run against live.
- **Nightly scheduling** of the drift view is not set up. `pg_cron` IS installed
  and already runs five `church.*` jobs, so scheduling it is a one-line insert —
  but nothing currently runs the reconciliation.
- **The loan pass** (six RPCs in `05_loan_lifecycle.sql`) is still pending.

---

## 5. Reverification pass (same day, from scratch)

Nothing above was taken on trust. Every claim was re-probed against live.

**Code/deployment parity.** All 11 money functions were compared against the
files using a whitespace- and comment-insensitive md5 of `prosrc`, normalising
both sides identically. **11/11 match, and the lengths match too.** Two earlier
apparent mismatches were my own normalisation bug (`prosrc` carries leading and
trailing newlines), not drift.

| function | live = file |
|---|---|
| `_profile_or_null`, `_money_audit`, `_money_complete_idempotency` | ✅ |
| `_org_system_account`, `_money_claim_idempotency` | ✅ |
| `_setting_bool`, `_setting_limit_num`, `_setting_limit_int`, `_day_start_local` | ✅ |
| `member_withdraw_atomic` | ✅ |
| `reconcile_money_balances` | ✅ |

**Re-probed and re-confirmed live (rolled back):**

```
NaN / Infinity                  -> 22023 finite number
limit '5OO000'                  -> not a number
limit '-5'                      -> negative
max_per_day = 0                 -> withdrawals disabled
250-char key                    -> 22023
100 withdrawal                  -> 12000 -> 11900 (delta exactly 100)
result                          -> no float_after, payout_id present
reference                       -> WD-… 35 chars, does not contain the client key
payout row                      -> pending / 100 / phone captured
audit                           -> float_after + actor_raw both present
replay                          -> replayed=true, no float, balance unchanged
float 500 vs 900 request        -> refused, member balance and float both untouched
```

**Structural facts re-derived, not remembered:**
- FKs to `kunity.members`: **11 child references across 10 tables** (the 11th is
  `withdrawal_payouts`, which this pack added). My earlier "10 tables" was right
  as of before file 07, and stale after it.
- Non-internal triggers on `journal_lines` / `accounts` / `sacco_wallets` /
  `journal_entries` / `withdrawal_payouts`: **none**. So nothing double-applies a
  balance — and nothing maintains one either.
- `org_settings` PK `(organization_id, key)`: **confirmed**.
- `withdrawal_payouts`: 4 CHECK, 5 FK, 1 PK, 2 UNIQUE — all as written.
- `money_idempotency_keys` and `withdrawal_payouts`: `service_role=arw`, RLS
  enabled **and forced**. All three views: `security_invoker=true`, `service_role=r`,
  `anon` and `authenticated` denied.

**Live row counts after all probing:** payouts 0, idempotency keys 0, audit 0,
journal entries 4. Nothing leaked into the database — every probe rolled back.

### Where I have to be precise about limits

1. **The cross-session deadlock fix is reasoned, not observed.** `FOR NO KEY UPDATE`
   vs `FOR UPDATE` cannot be distinguished from a single session — a session never
   blocks on a lock it already holds. `dblink`/`postgres_fdw` are not installed, so
   I could not open a second backend inside one transaction. What *is* proven: 11
   FK references to `members` exist and use `KEY SHARE` on insert, and `KEY SHARE`
   does not conflict with `NO KEY UPDATE`. That is the mechanism; it was not
   reproduced as an actual blocked session.
2. **The old 4-arg wrapper still calls the stale body.** `04_withdrawal.sql` is its
   only definition and nothing redefines it — file 06 supersedes the 8-arg
   function, not the wrapper. The wrapper is dropped in `rollback-04`, so its
   lifetime is tied to the withdrawal pack. Not a live defect; worth knowing.
3. **The webhook defect is now measured, not inferred.** Depositing 1,000 live:
   member `cached_balance` 1,000 → 1,000 (no move), `sacco_wallets` 9,000 →
   10,000 (moved), ledger has 2 lines with the member credited 1,000 and
   `SYS-WALLET-01` debited 1,000, and `SYS-WALLET-01.cached_balance` stays 0.
   Each deposit widens the drift by exactly its amount.
