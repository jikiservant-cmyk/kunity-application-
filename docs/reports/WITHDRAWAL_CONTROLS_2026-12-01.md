# Withdrawals: per-SACCO limits and on/off switch

What was added on 2026-12-01, after the self-challenge found the daily amount limit was dead code.

---

## What an admin can now do

**Admin → Settings → Member Withdrawals** (inside the existing Tenant/Settings tab, directly
below Products).

### 1. A master switch

> "Members can withdraw" / "Members cannot withdraw"

- **Off by default.** A SACCO that has never configured withdrawals does not offer them.
- Turning it off refuses every withdrawal for that SACCO, immediately.
- Balances, history and journals are untouched — it is a policy switch, not a data operation.
- Turning it off asks for confirmation, because a member standing at a counter will be refused.
- Applies to that SACCO only. The other SACCO is unaffected.

### 2. Per-SACCO money ceilings

| Setting | Meaning | Default if never saved |
|---|---|---|
| Maximum per withdrawal | A single withdrawal may not exceed this | 500 000 UGX |
| Maximum per day | Total across all withdrawals in one day | 2 000 000 UGX |
| Maximum withdrawals per day | Count limit, stops many tiny withdrawals | 5 |
| Day resets at | IANA timezone for the daily reset | `Africa/Kampala` |

Limits are saved separately from the switch, so changing a limit can never accidentally flip
withdrawals on or off.

### 3. A third level that already existed

`savings_products.allows_withdrawals` was already a live column. A product with it set to false
refuses withdrawals for every member on that product, independent of the SACCO switch. The
console honours it; the existing Products panel sets it.

**Order of enforcement:** SACCO switch → savings product → per-transaction → daily amount →
daily count.

---

## Files

| File | What it does |
|---|---|
| `supabase/migrations/live-2026-11-30/06_withdrawal_settings.sql` | Typed settings readers, local-midnight resolver, corrected `member_withdraw_atomic` |
| `supabase/migrations/live-2026-11-30/rollback-06.sql` | Restores the file-04 function verbatim, drops the four helpers |
| `lib/withdrawal-settings.ts` | Pure validation + defaults shared by the route and the tests |
| `app/api/admin/withdrawals/route.ts` | `list` / `set_enabled` / `save`, tenant-scoped |
| `app/admin/WithdrawalSettings.tsx` | The panel |
| `app/admin/AdminConsole.tsx` | Renders the panel in the Settings tab |
| `lib/member-money-response.ts` | Maps the new refusals to 403 with a member-readable message |
| `test/withdrawal-settings-tests.mjs` | 47 unit tests on validation |
| `test/live-pack-verify.mjs` | 95 SQL tests, including the daily-amount regression |
| `test/member-money-route-tests.mjs` | 50 tests, including the new 403 mappings |

---

## The four defects fixed

### 1. The daily amount limit never fired (blocker)

File 04 summed `SUM(jl.credit)` over `line_type='withdrawal'`, but the member's withdrawal line
is the **debit** side, so the sum was always **0**. Proven on live before the fix: three
withdrawals of 1 000 UGX produced `SUM(credit)=0`, `COUNT=3`.

Now:

```sql
SELECT COALESCE(SUM(COALESCE(jl.debit, 0) - COALESCE(jl.credit, 0)), 0), COUNT(*)
```

Debit minus credit, so a reversal that posts a credit cannot inflate the headroom.

### 2. "Daily" meant UTC midnight

The server runs `TimeZone = UTC`, so `date_trunc('day', ...)` reset at **03:00 EAT**. Fixed with
`_day_start_local()`, which resolves the SACCO's configured zone and returns the true local
midnight. Verified live: `_day_start_local(org)` returns `2026-11-30 21:00:00+00`, which is
`00:00` in Kampala. A bogus timezone name falls back rather than breaking withdrawals.

### 3. A missing float wallet silently created a negative one

File 04 did `INSERT ... balance = -p_amount` when no `sacco_wallets` row existed. A negative
float is an operations decision, not something a member withdrawal should create. It now raises
instead, and the API maps that to **409** (needs an operator, not a retry loop).

### 4. No way to turn withdrawals off

Now the master switch above.

---

## Robustness: malformed settings cannot remove a limit

Every value is validated on read and falls back to its documented default. Verified on live:

| Stored value | `withdraw.max_per_day` resolves to |
|---|---|
| `'lots'` | 2 000 000 (default) |
| `'-5'` | 2 000 000 (default) |
| `'12345.678'` | 12345.678 |
| `'1e6'` | 1 000 000 |
| *(absent)* | 2 000 000 (default) |

`withdraw.enabled`: `'YES'` → true, `'n'` → false, `'maybe'` → default **false**. An unrecognised
value never turns withdrawals *on* by accident.

The TypeScript validation in `lib/withdrawal-settings.ts` is pinned to the same behaviour by
`test/withdrawal-settings-tests.mjs`, so the console cannot save a value the database interprets
differently.

---

## Test evidence

| Suite | Result |
|---|---|
| `test/live-pack-verify.mjs` | 95/95 |
| `test/withdrawal-settings-tests.mjs` | 47/47 |
| `test/member-money-route-tests.mjs` | 50/50 |

The daily-amount regression is proven to bite: re-introducing `SUM(jl.credit)` in a scratch copy
of the pack makes 3 tests fail and lets the third withdrawal through — exactly the live defect.

---

## Live verification (rolled back, nothing persisted)

Eight behaviours exercised against the real `kunity` schema on `vzvtirgkjvhnnqwmpsbj`, inside a
transaction that was rolled back:

| # | Check | Result |
|---|---|---|
| 1 | Switch absent → withdrawal refused | `Withdrawals are not enabled for this SACCO` |
| 2 | Day boundary | `2026-11-30 21:00:00+00` = `00:00` Kampala |
| 3 | Switch on → allowed | balance 11000, daily total 1000 |
| 4 | Second withdrawal accumulates | daily total **2000** (was always 0 before) |
| 5 | Third breaches daily cap | `Withdrawal would exceed the daily limit of 2500` |
| 6 | Garbage limit | falls back to 2 000 000 |
| 7 | Switch off → refused | `Withdrawals are not enabled for this SACCO` |
| 8 | Other SACCO unaffected | its own switch = false |

Afterwards: `org_settings` 0 rows, `journal_entries` 4, `journal_lines` 8, `accounts` 22,
`sacco_wallets` 2 with balances `9000` / `100000` and July timestamps — the pre-apply baseline.
All 5 functions are token-identical to this repository, `SECURITY DEFINER`, `search_path` pinned,
entry point granted to `service_role` only.

---

## Action needed before real withdrawals

**Both live SACCOs currently have no settings row, so withdrawals are OFF.** That is the safe
default, but it means members cannot withdraw until an admin opens
**Admin → Settings → Member Withdrawals** and turns the switch on and saves the limits.

Decide per SACCO:
- the per-withdrawal ceiling,
- the daily ceiling and count,
- whether any savings product should forbid withdrawals.

---

## Known limits of this change

1. The daily total is derived from `journal_lines` at read time. It is correct and tamper-evident,
   but on a very large table it would eventually want an index on
   `(account_id, line_type, created_at)`. Nothing is slow today (8 lines).
2. The switch is read on every withdrawal, so there is no caching to go stale. That is one extra
   small `org_settings` lookup per withdrawal, which is intentional — a flip must take effect
   immediately.
3. `withdraw.enabled` gates withdrawals only. Deposits, repayments and loan disbursement are
   unaffected.
4. The audit row for a settings change records `actor_id = NULL` because `kunity.profiles` is
   empty. The change itself is recorded (`settings.withdrawals_toggled`,
   `settings.withdrawal_limits_saved`) with a description, timestamp, IP and user agent — only
   *who* is lost. Fixing that needs the profiles backfill decision.
