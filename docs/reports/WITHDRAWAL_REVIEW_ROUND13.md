# Review response: `member_withdraw_atomic` + `money_idempotency_keys`

Date: 2026-11-30 · branch `arena/2b69cac1-kunity-application` · commit `29027aa`
Live project: `vzvtirgkjvhnnqwmpsbj` (kunity)

Every claim below was checked against the live database, not against the source
alone. Where the review was right, it was fixed. Where the review was wrong, that
is stated with the evidence, so nobody "fixes" a non-bug later.

---

## 1. Fixed in response to this review (all applied to live, all tested)

### 1.1 The SACCO float could go negative — review point 1. Correct. Fixed.

The float was read **last**, after the member had already been debited and the
ledger written. A float of 9,000 funded a 500,000 payout, producing a −491,000
wallet and a "successful" withdrawal with no cash behind it.

The float is now reserved **before** any money moves, and refuses:

```
live: float 500 vs a 1,000 withdrawal  -> "SACCO float is insufficient for this withdrawal"
      member balance after refusal      -> 12,000   (unchanged)
      wallet after refusal              -> 500      (unchanged)
```

### 1.2 The product check looked at the wrong rows — review point 2. Correct. Fixed.

Verified live: every member account in org1 has exactly one `member_savings` row
(16 of 16), but the old code looped over *all* of the member's links and never
looked at the account being debited. Consequences, both real:

* a member with a fixed-deposit product was blocked from their ordinary savings;
* an account whose own product forbids withdrawals could still be drained.

The check is now tied to `ms.account_id = p_account_id`.

### 1.3 `savings_products.min_balance` was never enforced. Fixed.

It exists live (all four products currently 0) and no code path read it. A
product with a 20,000 floor could be emptied to zero by withdrawals. Now
enforced, with a test that proves a 1,000 withdrawal against a floor 500 below
the balance is refused and a 100 withdrawal passes.

### 1.4 An account with no savings link skipped every check — review point 2. Correct. Fixed.

Now refused, with an explicit per-SACCO opt-in
(`withdraw.allow_unspecified_accounts`, default false) for when share and loan
accounts arrive.

### 1.5 Frozen only — review point 2. Correct but incomplete, fixed anyway.

Live has `member_savings_status_check IN ('active','closed','frozen')`, so
`dormant`/`suspended` cannot occur. The guard is now an allowlist (`status =
'active'`) rather than a denylist, so a future status is restrictive by default.

### 1.6 Key reuse across members — review point 3. Correct. Fixed.

The unique key is `(organization_id, scope, idem_key)` with **no member**, so
member B presenting member A's key was handed A's stored result — A's balance,
A's journal entry id. Now refused with the same message as an unknown member so
it is not an ownership oracle either:

```
live: other member using the key -> "Member not found in this organization"
offline: 12e2 passes
```

### 1.7 Nothing recorded what a key was used for — review point 3. Correct. Fixed.

Replaying a key with a different amount returned the **original** result, so the
client could show "10,000 withdrawn" when 200,000 had left. The claim now stores
a request fingerprint:

```sql
ALTER TABLE kunity.money_idempotency_keys ADD COLUMN IF NOT EXISTS request jsonb;
```

```
live: same key, amount 1000 then 2000 -> "This idempotency key was already used for a different request"
live: identical replay                -> replayed = true, no money moved
```

### 1.8 The landmine this would have shipped — review point 5, right in spirit

Adding `p_request JSONB DEFAULT NULL` **cannot change a signature**. On the live
database, where the 4-argument version already existed, `CREATE OR REPLACE`
created a **second function**, and every four-argument call — which is all of
them in the loan RPCs — kept resolving to the **old body**, silently skipping
both new guards.

Verified live before the fix: two signatures
`_money_claim_idempotency(uuid,uuid,text,text)` and `(…,jsonb)`.

File 03 now drops the old signature first. Verified live after: **one**
signature, and every money RPC calls 5 arguments.

### 1.9 Reference collisions — review point 6. Correct. Fixed.

`'WD-' || left(gen_random_uuid()::text, 8)` was 32 bits. `journal_entries.reference`
is **not unique** live, so the failure mode was ambiguity, not random errors. Now
32 hex characters plus the idempotency key:

```
live: WD-26F8F5F88B7B405EB69DE6BDE2B37610-wd-ref-000001
```

### 1.10 Smaller items from the review, done

| Item | Status |
|---|---|
| Daily cap per account, not per member (point: "should fix") | **Fixed.** Sums every account the member holds. Test 12e proves a second account cannot spend past the cap. |
| Index for the daily query | **Added.** `idx_journal_lines_member_type_created` |
| `lock_timeout` | **Added.** 5s, transaction-local |
| NaN rejected by luck | **Fixed.** Explicit `p_amount <> p_amount` |
| `_org_system_account(... '%WALLET%')` in a money path | **Fixed.** Exact `code = 'SYS-WALLET-01'`, no ILIKE, no self-provisioning |
| Withdrawal told the client "success" before cash moved | **Partially fixed.** The result now carries `payout_status: 'pending'` |

---

## 2. Still open. These are real and unfixed.

### 2.1 The ledger says "completed" before any money is paid out — review point 4. **The most important open item.**

Still exactly as described. `member_withdraw_atomic` debits the member, writes the
double entry, marks the idempotency key completed and returns
`payout_status: 'pending'`. **Nothing in this repository sends mobile money.**
There is no B2C/payout call anywhere in `app/` or `lib/`.

So today a withdrawal is a *record* of a payout, not a payout. If the provider
leg is added later and fails after commit, the member has been debited and paid
nothing, with no compensation path.

What is needed (not built):

1. a `pending → sent / failed` state on the payout, keyed to the journal entry;
2. a reversal entry (`line_type = 'reversal'`) written automatically on failure;
3. the destination phone number stored on the entry — first evidence in a dispute.

The phone number is the cheap part and would be worth doing even before the
provider exists.

### 2.2 `cached_balance` disagrees with the ledger. Proven, cause not fully established — review point 10.

Live, org1, member accounts:

| account | `cached_balance` | sum of journal lines | drift |
|---|---|---|---|
| `WAL-1519` (`10ca1aaa…`) | 12,000 | 0 | **12,000** |
| `SAV-922026` | 4,000 | 2,000 | **2,000** |
| `WAL-3908` | 2,000 | 0 | **2,000** |
| `WAL-8253` | 1,000 | −2,000 | **3,000** |
| **total** | | | **19,000** |

I did **not** assume this was a bug. What I can prove:

* only `najiki_webhook` entries exist (4 entries, 8 lines, all July 2026);
* the deposit path credits the member line **and** adds the same net to
  `cached_balance`, so it is not double-applying;
* `WAL-1519` carries **both** debit and credit lines of 2,000 each — it was the
  debit side (cash) on some entries and the member side on others. That is what an
  account that was once an org cash account and later a member's savings account
  looks like.

So this is most likely re-used trial data, not a live double-application. But I am
**not** going to call it clean, because I cannot see the `payment_requests` rows
that produced it and the numbers do not reconcile without them.

Decision needed: if this is demo data, zero it before go-live. Either way a
drift-check is worth building — it is the only thing that would have caught this:

```sql
SELECT a.id, a.code, a.cached_balance, SUM(jl.debit - jl.credit) AS from_ledger
FROM kunity.accounts a
LEFT JOIN kunity.journal_lines jl ON jl.account_id = a.id
GROUP BY 1, 2, 3
HAVING COALESCE(a.cached_balance, 0) <> COALESCE(SUM(jl.debit - jl.credit), 0);
```

**Not done:** the `CHECK (cached_balance >= 0)` backstop and the nightly job. The
CHECK is safe to add `NOT VALID` today — 0 accounts are negative — and validating
it later forces this drift to be resolved first, which is the right forcing
function.

### 2.3 Failed attempts leave no trace — review point "should fix". Correct, unfixed.

The audit row is written inside the same transaction as the movement, so a
rollback erases it. An attacker hammering the endpoint with bad amounts leaves no
database trace. The only evidence today is the API's rate limiter and stdout.

### 2.4 `_money_complete_idempotency` on a NULL key — fixed in passing

`UPDATE … WHERE idem_key = p_key` with a NULL key updates nothing (NULL never
compares equal), so this was harmless, but the guard is now explicit.

### 2.5 Lock ordering across the other money RPCs — only partially verified

`member_withdraw_atomic` documents and follows **members → accounts →
sacco_wallets**. I verified `disburse_loan_atomic` (loans → accounts) and
`member_repay_loan_atomic` (accounts → loans) order their locks differently from
each other. Today they cannot deadlock because they touch different rows, but the
first loan repayment racing a disbursement on the same member could. This needs
one documented global order applied to all five money RPCs.

### 2.6 No concurrency test. Review point "tests to run on staging". Correct.

PGlite is single-connection, so "two concurrent 300k withdrawals, only one
succeeds" and "same key sent twice at once" are **unproven**. The locks
(`FOR UPDATE` on member, account, wallet) and the unique constraint are in place,
but a real test needs two connections to real Postgres. This is the top item for
staging.

### 2.7 App-layer controls — review point "should fix". Correct, not built.

No PIN or OTP on withdrawal, no cooldown after a phone/device change, no SMS
alert, no logging of denials. Only service_role can call the RPC and the route
derives `p_member_id` from the session (verified in
`app/api/member/transactions/route.ts` — the body cannot override it), so this is
not an IDOR, but it is not a second factor either.

### 2.8 No permanent backstop against a purged idempotency key

If old keys are ever purged, a late replay could double-post. The withdrawal's
`reference` now carries the idempotency key, but there is no unique index on it.
Adding `UNIQUE (organization_id, reference) WHERE reference LIKE 'WD-%'` would
make a double-post impossible at the ledger level. Not done — `reference` is not
currently unique and I did not want to add a constraint that could reject live
rows on a shared database without your sign-off.

---

## 3. Where the review was wrong, with evidence

### 3.1 "Old overloads and helper grants … a NULL proacl means PUBLIC can execute it"

No helper has a NULL `proacl`. Live `pg_proc` for every kunity function:

```
_money_claim_idempotency(uuid,uuid,text,text,jsonb)  {postgres=X/postgres}
_org_system_account(uuid,text,text,category,text)    {postgres=X/postgres}
_setting_num / _setting_int / _setting_bool / _day_start_local / _profile_or_null
                                                     {postgres=X/postgres}
member_withdraw_atomic                               {postgres=X/postgres,service_role=X/postgres}
```

`_org_system_account` — the one that can create accounts — is callable by its
owner only. There is exactly **one** `member_withdraw_atomic` signature. The
`proacl` is explicit everywhere because each function is revoked from
`PUBLIC, anon, authenticated` at creation.

However, the review's **RLS** point is correct and sharper than stated: the owner
is `postgres`, which is `rolsuper = false` but **`rolbypassrls = true`**. So
`FORCE ROW LEVEL SECURITY` on `money_idempotency_keys` is defeated for the owner.
That is fine while only these functions write the table, but it is not the
protection the DDL implies.

### 3.2 "'failed' and 'in_progress' can't really exist if the claim and the work are in one transaction"

They can. The claim is inserted, a guard later raises, and if the caller wraps the
RPC in `BEGIN … EXCEPTION WHEN others` — which `test/live-pack-verify.mjs` does,
and which any error-to-message wrapper does — the raise rolls back only to the
implicit savepoint, leaving the `in_progress` claim committed. Verified in the
suite: after a refused withdrawal the claim row exists.

That is a real stuck-row risk, and the `in_progress` branch correctly answers
`55P03` rather than hanging. What is missing is a timeout rule to reap claims
older than N minutes. Not built.

### 3.3 "A member with a fixed-deposit product and a normal savings product gets blocked on both"

Correct, and fixed — but note the review's proposed replacement
(`IF NOT FOUND THEN RAISE`) needed a companion decision the review did not
mention: an account with no `member_savings` row at all. That is why there is now
an explicit `withdraw.allow_unspecified_accounts` setting rather than an
assumption.

---

## 4. Test state

| suite | result |
|---|---|
| `test/live-pack-verify.mjs` | **118 / 118** (was 101; 17 new round-13 cases) |
| `test/member-money-route-tests.mjs` | **55 / 55** (was 50) |
| `test/withdrawal-settings-tests.mjs` | **47 / 47** |
| `test/admin-export-csv-tests.mjs` | **19 / 19** (`npx -y tsx`) |
| `npx tsc --noEmit` | clean |

New offline cases: float-too-small before debit · product on the right account ·
no-savings-link refused and opt-in honoured · minimum balance · member-wide daily
cap · explicit NaN · reference width · `payout_status` · cross-member key ·
key reuse with a different amount · identical replay.

Live probes (rolled back): float refusal with balance and wallet unchanged ·
key reuse refused · identical replay `replayed=true` · cross-member key refused ·
system wallet as an account refused.

Post-probe baseline: `org_settings` 0 · `money_idempotency_keys` 0 ·
`journal_entries` 4 · wallets 9,000 / 100,000 · account `10ca1aaa…` 12,000 ·
one `_money_claim_idempotency` signature · **withdrawals still OFF for both
SACCOs.**

---

## 5. Recommended order from here

1. **Zero or reconcile the 19,000 drift**, then add `CHECK (cached_balance >= 0)`
   `NOT VALID`. It is cheap now and impossible once real money is flowing.
2. **Two-connection race tests** on a real Postgres, before any go-live.
3. **Payout state machine + reversal**, because right now "completed" is a lie.
4. Global lock order written down once and applied to all five money RPCs.
5. Denial logging, withdrawal OTP, and an SMS alert.
6. Unique partial index on the withdrawal reference as the permanent backstop.

---

## 6. Correction, round 14: the loan RPCs did NOT have the fingerprint

Round 13 claimed "every money RPC calls the helper with 5 arguments." **That was
wrong**, and the way it was checked was wrong too.

The check was `prosrc ILIKE '%_money_claim_idempotency(%jsonb_build_object%'`.
`jsonb_build_object` also appears in the *result* construction at the end of each
function, so the pattern matched regardless. Verified properly this time by
grepping the actual call site:

```
member_apply_loan_for_product(5)  -> NO fingerprint   (live)
disburse_loan_atomic             -> NO fingerprint   (live)
member_repay_loan_atomic         -> NO fingerprint   (live)
member_withdraw_atomic           -> fingerprint      (live)
```

So the key-reuse-with-a-different-amount guard added in round 13 was live for
withdrawals only. A loan application could be replayed with a different amount
and receive the original result.

**Fixed:** all three loan functions re-applied to live from
`05_loan_lifecycle.sql`. Verified by extracting the call site, and by a
comment-stripped md5 of the whole body:

| function | repo md5 (code only) | live md5 (code only) |
|---|---|---|
| `member_apply_loan_for_product(5)` | `605a0fd1…` | `605a0fd1…` |
| `disburse_loan_atomic` | `1922ab62…` | `1922ab62…` |
| `member_repay_loan_atomic` | `f0d49b7f…` | `f0d49b7f…` |
| `member_withdraw_atomic` | `efc2ac15…` | `efc2ac15…` |

Full-text md5 still differs by comments only; that is expected and harmless.

Post-apply baseline unchanged: loans 0, installments 0, repayments 0,
journal_entries 4, idempotency 0, audits 0, settings 0, wallets 9,000 / 100,000.
`live-pack-verify` 118/118.

### Lesson for the checks in this repo

A `ILIKE '%fn_name%'` presence check proves nothing when the same identifiers
appear in unrelated parts of a function body. Every "is live identical to repo"
claim from here on uses a comment-stripped md5 of `prosrc`, compared against the
same md5 computed from the file — see the table above.
