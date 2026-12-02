# Self-challenge: what is wrong with what I shipped

Written after actively trying to break my own work. Ordered by how much it should worry you.

---

## 1. BLOCKER — the daily amount limit does not work

`member_withdraw_atomic` computes today's withdrawals with:

```sql
SELECT COALESCE(SUM(jl.credit), 0), COUNT(*)
INTO v_today_total, v_today_count
FROM kunity.journal_lines jl
WHERE jl.account_id = p_account_id
  AND jl.line_type = 'withdrawal'
  AND jl.created_at >= date_trunc('day', clock_timestamp());
```

The member's withdrawal line is the **debit** side:

```sql
VALUES (v_entry_id, p_account_id, p_member_id, 'withdrawal', p_amount, 0, ...)
--                                         debit ^^^^^^^^  credit ^^
```

So `SUM(credit)` over `line_type='withdrawal'` is **always 0**. Proven on live: three
withdrawals of 1 000 UGX in one day produced `SUM(credit) = 0`, `COUNT = 3`.

**Consequence:** `withdraw.max_per_day` (default 2 000 000) is never enforced. The
per-transaction cap and the 5-per-day count still work, so a member is limited to
5 × 500 000 = 2 500 000 per day instead of 2 000 000 — and if an org raises
`withdraw.max_per_txn`, the daily ceiling is effectively unbounded.

**Fix:** use `COALESCE(SUM(jl.debit), 0)`. Both sides are needed conceptually (debit = money
out of the member account, credit = money in), so the correct expression over this line type is
`SUM(debit) - SUM(credit)` to stay correct if a reversal ever posts a credit.

**Test gap:** the harness asserts the per-transaction limit, and it asserts a cumulative daily
***count*** limit (`/daily limit/`), but never a cumulative daily ***amount***. That is exactly
why this passed 61/61 and 74/74.

---

## 2. My audit document contains a false claim

`LIVE_APPLY_2026-12-01.md` §4 item 3 says the app routes "do not yet pass `p_idempotency_key`"
and that the admin loan route "does not call `admin_approve_loan`".

Both are wrong. Verified in the repository:

- `app/api/member/transactions/route.ts:169,183,194` — all three RPCs pass `p_idempotency_key: idem.key`.
- `app/api/admin/loans/route.ts:99` — calls `admin_approve_loan` with all five parameters,
  including `p_ip_address` and `p_user_agent`.
- `app/api/admin/loans/route.ts:142` — calls `disburse_loan_atomic` with a derived key
  `admin-disburse-${loan.id}`.

Those routes were already rewired in Round 10. I carried a stale assumption forward from an
older note and presented it as a finding without re-checking. That is the same failure mode as
the bugs I have been criticising, and you should discount anything else in my summary tables
that I did not explicitly re-verify this session.

**Also:** both routes use `SUPABASE_SERVICE_ROLE_KEY`, so my `REVOKE … FROM anon,
authenticated` did **not** break the existing app. If they had used the user's JWT, the pack
would have taken the app down on deploy.

---

## 3. My verification method was sloppy even where the conclusion was right

To prove the smoke test rolled back I ran:

```sql
SELECT balance FROM kunity.sacco_wallets LIMIT 1;
```

There are **two** wallets, for two different organisations. `LIMIT 1` happened to return org
`75a2df81` (100 000). The org I actually tested, `486ef96a`, was **9 000**. I read 100 000 and
declared "back to baseline".

The rollback *was* real — I proved it afterwards by timestamp (`sacco_wallets.last_updated` for
the tested org is `2026-07-09`, and this run happened on `2026-12-01`, so nothing from today
committed; `journal_entries` still holds only the 4 July rows; `payment_requests` still 82).
But the evidence I originally showed you was wrong, and "right answer, invalid proof" is not
good enough on a money system.

---

## 4. The withdrawal↔wallet invariant is asymmetric, and my design amplifies it

Withdrawals decrement the org `sacco_wallets` float; disbursements and repayments never touch
it. So the wallet balance drifts away from any meaning over time. This was a pre-existing
design, but my withdrawal function is the only thing mutating it, so I inherited and extended
an internal inconsistency.

Also, when no wallet row exists for the org, the function **inserts one with a negative
balance**:

```sql
INSERT INTO kunity.sacco_wallets (organization_id, balance, last_updated, app_type)
VALUES (p_organization_id, -p_amount, NOW(), 'sacco');
```

Silently creating a negative-balance wallet is not something I would defend. Today both orgs
have wallets so it is latent, not live.

---

## 5. Timezone: "daily" means UTC midnight, not Kampala midnight

The server runs `TimeZone = UTC`. `date_trunc('day', clock_timestamp())` therefore resets at
**03:00 EAT**, not local midnight. For a SACCO in Kampala the daily limit window is wrong by
three hours in both directions. This matters more once flaw #1 is fixed and the limit actually
bites. It should be `date_trunc('day', clock_timestamp() AT TIME ZONE 'Africa/Kampala')`
with matching casting, or an org-level timezone setting.

---

## 6. Whoever hits the per-minute legacy key collision gets an unrelated error

The 4-arg legacy wrapper derives its key from minute-truncated clock:

```
legacy_ || md5(member | product | amount | date_trunc('minute', now))
```

Two *different* loan applications by the same member, same product, same amount, in the same
minute collapse onto one key. The second one returns the first one's `loan_id` as a replay —
which is usually the desired double-submit protection, but means a genuine second application
inside the same minute is silently swallowed rather than creating a second loan.

Worse: if the first call **failed** after claiming its key, the row is left `in_progress` and
every retry inside that minute raises `55P03` "still in progress". After a minute a fresh key is
generated and it works, so it self-heals — but the member sees a confusing error for up to 60 s.

---

## 7. A crashed transaction permanently burns the idempotency key

`_money_claim_idempotency` inserts `in_progress` and never cleans up. If the transaction aborts
(any exception after the claim), the insert rolls back too, so the key is *reusable* — good. But
if the client retries and the row was committed as `in_progress` by a different path (or a
`failed` status is ever written), the retry gets `55P03`/`23505` forever, because nothing
expires or resets these rows. There is no TTL, no cleanup job, no admin reset. `money_idempotency_keys`
will grow unbounded and a `failed` row is a permanent dead key for that (org, scope, key) tuple
unless the client picks a new key.

---

## 8. RLS on `money_idempotency_keys` is correct but pointless-in-a-good-way

RLS is enabled **and forced** with **zero policies**, and all table privileges are revoked from
`anon`/`authenticated`. Defensible. But: the table is only ever touched from `SECURITY DEFINER`
functions owned by `postgres`, which bypass RLS as owner. So the RLS adds no protection the
`REVOKE` does not already provide — it is belt-and-braces, and I described it as a security
control more strongly than the facts support.

---

## 9. Function ownership is `postgres`, not a dedicated owner

All 13 functions are owned by `postgres` and are `SECURITY DEFINER`. That is the standard
Supabase pattern, but it means any future `GRANT EXECUTE … TO authenticated` on one of these
hands a role the ability to run code as `postgres`. There is no defence beyond "we did not grant
it". Least-privilege practice would create a dedicated `kunity_money_owner` role with limited
privileges. Not done.

---

## 10. I corrected my own root-cause statement, but the first version is still quoted

I originally told you "nothing mirrors `auth.users` into `kunity.profiles`". More precisely, and
now verified from source:

- `kunity.sync_member_id_to_admin_profile` **does** check `kunity.profiles` — but only assigns
  `NEW.profile_id := NEW.id` when `profile_id IS NULL` **and** such a row already exists.
- `public.admin_profiles` has 77 rows, 55 of them `role='member'`.
- `kunity.profiles` has **0** rows.

So the trigger is a no-op in practice: the very row it checks for is the row that is missing,
and nothing in the repo inserts into `kunity.profiles` on signup. The practical consequence I
described (actor ids dangle, money writes abort) is real and I fixed it — but the mechanism was
stated too loosely the first time.

Additionally: `_profile_or_null` makes the 23503 impossible, which also means the **semantic**
problem is now silent. NULL actor is valid for the FKs but loses attribution. My fix converts a
loud failure into a quiet one. That is the right trade for availability, but it is not free, and
nothing alerts on it.

---

## What I could not verify

- **PostgREST schema exposure.** `pgrst.db_schemas` is not visible as a setting on this
  database (`pg_settings` shows no `pgrst%` rows — the PostgREST config lives in the API layer,
  not the database). I therefore still cannot confirm `kunity` is exposed. My §2.2 claim about
  functions being "byte-identical" is about `pg_proc`, not about reachability over HTTP.
- **Two-connection concurrency.** PGlite is single-connection. No real race was ever run.
- **Whether `auth.users` has a `kunity`-writing trigger I have not seen.** Four `auth.users`
  triggers were inspected; I checked their targets for `profiles`, not for every side effect.

---

## Summary

| # | Flaw | Severity |
|---|------|----------|
| 1 | Daily **amount** withdrawal limit is dead code (`SUM(credit)` should be `SUM(debit)`) | **Blocker** |
| 2 | Audit doc falsely claims app routes are unwired | High (trust) |
| 3 | Rollback "proof" used `LIMIT 1` on a 2-row table and read the wrong org | Medium (process) |
| 4 | Wallet decremented on withdraw, never on disburse/repay; can create negative wallet | Medium |
| 5 | "Daily" = UTC midnight = 03:00 EAT | Medium |
| 6 | Legacy per-minute key swallows a genuine second application within the minute | Low |
| 7 | No TTL/cleanup on idempotency rows; a `failed` key is permanent | Low |
| 8 | RLS described more strongly than it functions | Low (docs) |
| 9 | `SECURITY DEFINER` owned by `postgres`, no dedicated owner role | Low |
| 10 | Root-cause explanation was loose; fix silences attribution failure | Low |

Flaws 1, 3 and 5 mean the withdrawal limit story is not what I told you. Files 01–03 and the
loan lifecycle are sound and verified. `member_withdraw_atomic` needs a patch before it handles
real money.
