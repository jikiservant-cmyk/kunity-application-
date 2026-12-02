# Live Apply — Round 10 money engine onto `kunity`

**Project:** `vzvtirgkjvhnnqwmpsbj` (smartskoolz)
**Schema:** `kunity`
**Date:** 2026-12-01
**Pack:** `supabase/migrations/live-2026-11-30/` (files 01–05 + rollback-01…05)

---

## 1. What was applied

Files applied **in order**, one at a time, each verified before the next.

| # | File | Applied | Notes |
|---|------|---------|-------|
| 01 | `01_prerequisites.sql` | ✅ | 9 `updated_at`/link columns, 2 partial indexes, `money_idempotency_keys` table + 6 constraints + RLS + grants |
| 02 | `02_enum_labels.sql` | ✅ | `journal_line_type` gains `repayment`, `interest` (standalone — `ALTER TYPE … ADD VALUE` cannot run inside a transaction) |
| 03 | `03_account_helper_and_idempotency.sql` | ✅ | `_org_system_account` (enum-typed), `_money_claim_idempotency`, `_money_complete_idempotency`, `_money_audit`, **plus `_profile_or_null` (added during apply — see §3)** |
| 04 | `04_withdrawal.sql` | ✅ | `member_withdraw_atomic` created from absent |
| 05 | `05_loan_lifecycle.sql` | ✅ | apply (5-arg) + legacy 4-arg wrapper, approve, schedule builder, disburse, repay, overdue sweep |

**Additive only.** No `DROP`, no `TRUNCATE`, no `DELETE`, no `UPDATE` without `WHERE`, no column or
table renamed or altered in a way that affects the six other apps sharing this database
(`church`, `school`, `hospital`, `business`, `sacco`, `public`).

---

## 2. Verification

### 2.1 Schema objects present

- The 9 columns from file 01: `accounts.updated_at`, `journal_entries.updated_at`,
  `journal_lines.updated_at`, `journal_lines.loan_id`, `loans.approved_by`, `loans.disbursed_by`,
  `loan_installments.last_reminded_at`, `loan_installments.reminder_count`,
  `loan_installments.overdue_notified_at`.
- `journal_line_type` has 14 labels (12 original + `repayment` + `interest`).
- `kunity.money_idempotency_keys` exists, RLS **enabled and forced**, revoked from
  `PUBLIC`/`anon`/`authenticated`, granted to `service_role`.

### 2.2 Live definition is byte-for-byte the repository definition

All 13 functions were compared by normalising away comments and **all** whitespace, then
hashing, and matching that hash against `pg_proc.prosrc` on the live database:

```
identical 13   differing 0   checked 13
security_definer 13   pinned_search_path 13
```

Each function is `SECURITY DEFINER` with `search_path` pinned to
`pg_catalog, kunity, pg_temp`.

### 2.3 Privilege surface

| Function | anon | authenticated | service_role |
|---|---|---|---|
| `member_withdraw_atomic` | ✗ | ✗ | ✓ |
| `member_apply_loan_for_product` (4-arg **and** 5-arg) | ✗ | ✗ | ✓ |
| `admin_approve_loan` | ✗ | ✗ | ✓ |
| `disburse_loan_atomic` | ✗ | ✗ | ✓ |
| `member_repay_loan_atomic` | ✗ | ✗ | ✓ |
| `run_loan_overdue_sweep` | ✗ | ✗ | ✓ |
| `_profile_or_null`, `_org_system_account`, `_money_*`, `_loan_build_schedule` | ✗ | ✗ | ✗ (internal) |

Internal helpers are deliberately not granted to anyone: they are only reachable from the
`SECURITY DEFINER` entry points.

### 2.4 End-to-end run against real live data

Executed inside a single transaction that was then **rolled back**, so nothing persisted.
Member `d4aa47a2…`, account `10ca1aaa…` (opening balance 12 000 UGX), organisation
`486ef96a…`:

| Step | Result |
|---|---|
| 1. Withdraw 3 000 | `new_balance=9000`, `currency=UGX` |
| 2. Replay same idempotency key | `replayed=true`, balance unchanged at 9 000 |
| 3. Journal actor | `created_by` NULL (FK-safe, see §3) |
| 4. Apply for loan 5 000 | `status=pending` |
| 5. Admin approve | `status=approved`, no money moved |
| 6. Disburse 5 000 | 3 instalments built, balance 14 000 |
| 7. Repay 1 000 | principal 833.33 / interest 166.67 (interest first), balance 13 000 |
| 8. Repay 4 500 (final) | `loan_completed=true`, balance 8 500 |
| 9. Loan state | `completed`, 3 instalments |
| 10. Journals | debit 13 500 = credit 13 500, **balanced** |
| 11. Overdue sweep | ran clean |

Balance arithmetic: `12000 − 3000 + 5000 − 1000 − 4500 = 8500` ✅
Flat 10 % interest on 5 000 = 500 → 1 666.67 principal + 166.67 interest per period ✅

Same 11 steps also pass in the offline harness (`test/live-pack-verify.mjs`, **74/74**).

### 2.5 Nothing was left behind

Post-rollback counts, identical to the pre-apply baseline:

```
accounts 22 · journal_entries 4 · journal_lines 8 · members 18 · loans 0
loan_products 0 · loan_installments 0 · loan_repayments 0
money_idempotency_keys 0 · audit_events 0 · sacco_wallets 2 · payment_requests 82 · org_settings 0
```

---

## 3. The bug the live apply found (important)

The first end-to-end attempt **failed with `23503` on `journal_entries`**. Cause:

- `journal_entries.created_by` → FK → `kunity.profiles(id)`
- `audit_events.actor_id`, `loans.created_by`, `loans.approved_by`, `loans.disbursed_by`,
  `loan_repayments.created_by` — all FK to `kunity.profiles(id)`
- **`kunity.profiles` has 0 rows live**, while `members.profile_id` is populated on all 18 members
- The `trg_sync_member_id` trigger forces `profile_id = id`; nothing mirrors `auth.users`
  into `kunity.profiles` (the four `auth.users` triggers write to `sacco` and `public`, not `kunity`)

So the pack as originally written attributed money movement to a profile id that does not exist.
Every withdrawal, disbursement and repayment would have aborted. The offline harness could not
catch it because its fixture seeds a real `kunity.profiles` row and leaves `members.profile_id`
NULL — the opposite of live.

**Fix:** `kunity._profile_or_null(uuid)` returns the id only when `kunity.profiles` actually has
it, else NULL. All five actor-writing columns are nullable, so the movement records
`created_by`/`actor_id`/`approved_by`/`disbursed_by` as NULL instead of failing. Every
journal-writing function now passes its actor through it.

A regression section was added to `test/live-pack-verify.mjs` that **reproduces the live shape**
(empty `kunity.profiles`, populated `member.profile_id`) and asserts withdrawal, application,
approval, disbursement and repayment all succeed with actor columns NULL, and that
`_profile_or_null` never invents an id.

**This is a data-repair item for you:** `kunity.profiles` being empty means no user can be
resolved as an actor. Money still moves and journals still balance, but per-actor attribution and
any UI that joins `created_by` " → profile will show blanks. Decide whether to
(a) backfill `kunity.profiles` from `auth.users`, or
(b) accept NULL attribution.

---

## 4. Blocking items before this can serve real money

These are **not** satisfied by the migration. In severity order:

1. **No loan products exist.** `kunity.loan_products` has 0 rows, so `member_apply_loan_for_product`
   will reject every application with "Loan product is not available in this organization".
   At least one active product per organisation is required.
2. **`org_settings` is empty — and since file 06, that means withdrawals are OFF.** File 06
   makes `withdraw.enabled` default to **false**, so a SACCO that has never configured
   withdrawals does not offer them. Both live SACCOs currently have no row, so **every withdrawal
   is refused until an admin turns the switch on** in Admin → Settings → Member Withdrawals.
   Limits fall back to 500 000 per transaction / 2 000 000 per day / 5 per day until saved.
3. ~~App routes still call the old signatures.~~ **CORRECTION 2026-12-01:** this was wrong, and
   the error was mine — I carried a stale note forward without checking. Verified in the repo:
   `app/api/member/transactions/route.ts` passes `p_idempotency_key` on all three RPCs,
   `app/api/admin/loans/route.ts:99` calls `admin_approve_loan` with all five parameters, and
   line 142 calls `disburse_loan_atomic` with a loan-derived key. The routes were already rewired
   in Round 10. What remains true is that they use `SUPABASE_SERVICE_ROLE_KEY`, which is why the
   `REVOKE ... FROM authenticated` in this pack did **not** break them.
4. **PostgREST exposure unconfirmed.** `pgrst.db_schemas` was NULL at inspection time; `kunity`
   must be in the exposed schema list for the HTTP layer to reach these functions at all.
5. **`CRON_SECRET` and a scheduler** are still needed for `run_loan_overdue_sweep`.
6. **Two-connection race test** has not been run on real Postgres; the offline engine is
   single-connection, so only the mechanism (advisory lock, `FOR UPDATE`, idempotency claim) is
   asserted, not true concurrency.
7. **A32** — `payment_configs` secrets remain readable by any org member. Unrelated to this pack,
   still open.
8. **`lib/audit-logger.ts`** still writes to the wrong table (`audit_log`). The money paths do not
   use it — they use `_money_audit` — but other code paths still do.

---

## 5. How to undo

Run in this order, each file standalone and transactional:

```
rollback-05.sql   -- loan functions, incl. restoring the legacy 4-arg function verbatim
rollback-04.sql   -- member_withdraw_atomic
rollback-03.sql   -- helpers incl. _profile_or_null
rollback-02.sql   -- documented no-op (PostgreSQL cannot remove an enum value)
rollback-01.sql   -- columns, indexes, money_idempotency_keys
```

`rollback-02` cannot reverse the two enum labels; they are additive and harmless if left.
