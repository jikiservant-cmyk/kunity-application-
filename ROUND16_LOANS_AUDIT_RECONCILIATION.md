# Round 16: loan path, audit attribution, and the 19,000

Date: 2026-11-30 · branch `arena/2b69cac1-kunity-application`
Live project: `vzvtirgkjvhnnqwmpsbj` (schema `kunity`)

Najiki handles payouts, so the payout worker is parked. This round covers the
three that were left: the loan RPCs, the missing audit attribution, and the
19,000 of unexplained drift.

---

## 1. The drift was not what I said it was, and the fix I had already written was dangerous

I told you the 19,000 was "unexplained". Worse: I had already shipped
`reconcile_money_balances()` in file 08, and running it would have destroyed real
member money.

Live shows why:

| account | created | cached | journal | first journal entry |
|---|---|---|---|---|
| WAL-1519 | 2026-06-28 | **12,000** | 0 | 2026-07-08 |
| SAV-922026 | 2026-06-27 | 4,000 | −2,000 | 2026-07-08 |
| WAL-3908 | 2026-06-28 | 2,000 | 0 | never |
| WAL-8253 | 2026-06-27 | 1,000 | 2,000 | 2026-07-08 |

Every member wallet was opened **before** the journal exists. The journal starts
on 2026-07-08, so its zero does not mean "no money was owed" — it means "nobody
recorded it". My reconciliation would have set WAL-1519 12,000 → **0** and driven
SAV-922026 to **−2,000**.

That is the whole problem in one line: **the journal cannot tell "never recorded"
from "never owed", so a reconciliation that trusts it will erase balances.**

### What replaced it

- **`account_opening_balances`** — an explicit, dated, attributed record of what an
  account already held. This is the fact the reconciliation was guessing at.
- **`post_opening_balance()`** — writes a balanced journal entry against
  `SYS-OPENING-BALANCE` and moves `cached_balance` in the same transaction.
  Asset/liability only (an "opening balance" on an income account is revenue out
  of nothing), once per account, audited.
- **`v_balance_drift`** now carries a **diagnosis**
  (`opening_balance_missing`, `credit_opening_missing`, `cached_balance_missing`,
  `stale_journal_only`, `unexplained`) instead of just a number.
- **`reconcile_money_balances()` refuses to apply** while any account has no
  opening balance and a journal younger than the account.

Verified live, nothing permanently changed:

```
v_balance_drift     4 rows, all diagnosed  opening_balance_missing
reconcile report    out_of_balance=4  abs_drift=21000  blocked=4
reconcile apply     REFUSED
balances after      12000 / 4000 / 2000 / 1000  (untouched)
```

## 2. Loan RPCs

| fix | before | after |
|---|---|---|
| lock on `members` | `FOR UPDATE` | `FOR NO KEY UPDATE` — 11 FK refs take `KEY SHARE`, which conflicts with `FOR UPDATE` |
| lock on `accounts` | `FOR UPDATE` | `FOR NO KEY UPDATE` — 4 FK refs |
| `SYS-LOANS` lookup | `'%LOAN%'` fuzzy | exact code only |
| `SYS-INTEREST` lookup | `'%INTEREST%'` fuzzy + auto-create | exact code, **never** auto-created |
| disbursement credit | absolute `cached_balance = v_new` | `cached_balance = cached_balance + n` |
| repayment debit | absolute `cached_balance = v_new` | `cached_balance = cached_balance - n AND cached_balance >= n` |
| `_loan_build_schedule` | duplicate-check before validation | validates term and principal first |

`_org_system_account` now takes `p_allow_provision` and `p_allow_fuzzy`, both
explicit, and **refuses to provision income or equity accounts at all**. The old
5-argument signature is kept as a wrapper with the safe defaults so a caller that
has not been redeployed cannot reach the fuzzy path.

### One thing I got wrong, and the probe that caught it

I suspected repayment could write an **unbalanced** journal entry when a payment
went entirely to interest (debits 1,000 / credits only the interest leg). I built a
loan with a 1,200 interest instalment, paid 1,000, and measured:

```
entry debits / credits   1000 / 1000
ENTRY BALANCED?          YES
```

The loop books the whole cash amount on the member leg and the split only decides
which *credit* account receives it, so the entry always balances. The bug I
described does not exist. I have left it out of the fix list because it was never
there.

### Live proof (rolled back)

```
apply → pending, approve → approved, disburse → disbursed, 3 instalments
schedule: principal 30,000.00, interest 3,600.00 (exact, no rounding leak)
wallet 50,000 → 80,000 credited
repay 11,200 → principal 10,000.00, interest 1,200.00, entry balanced, loan → active
wallet → 68,800
repay with no SYS-INTEREST → REFUSED: "Missing interest income account SYS-INTEREST…"
```

## 3. Audit attribution

`kunity.profiles` references `auth.users` and is **empty live**, so `actor_id`
collapsed to NULL on every audit row. `_money_audit` now writes
`actor_raw` and `actor_resolved` into `metadata` on every row, automatically, so
no caller can forget. The raw id was always available — it was simply thrown away
at the door.

```
audit row, profiles empty     actor_id NULL, metadata {actor_raw: …, actor_resolved: false}
audit row, profile present    actor_id set,  metadata {actor_resolved: true}
genuinely anonymous action    metadata {}, no fabricated actor
```

Once `profiles` is populated, every historical row can be repaired from
`metadata->>'actor_raw'`.

---

## 4. Still open

- **Payout worker** — parked at your instruction; Najiki handles it.
- **`process_livepay_webhook`** — dead code (the route returns 410), but it still
  exists and it does *not* maintain `cached_balance`. If anything ever calls it,
  it will reopen the drift. Worth dropping.
- **The 19,000 itself** — diagnosis is now exact, but the opening balances are
  still unrecorded. That is a bookkeeping decision per wallet, not something to
  guess at.
- **Cross-session deadlock proof** — still mechanism-only; `dblink` is not
  installed so I cannot open a second backend from one query.

Test suite: **197/197**.
