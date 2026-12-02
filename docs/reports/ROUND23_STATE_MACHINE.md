# Round 23 — the payout state machine, enumerated instead of sampled

**Verdict: the same class of bug survived three rounds of "fixing" it, because
each round I fixed the instance in front of me and not the property.** This round
I enumerated the state machine, found two more instances of the identical flaw,
and closed it as a rule rather than another special case.

---

## 1. The class

A success notification may only advance a payout that is **still in flight**.

Round 22's guard keyed on `reversal_entry_id IS NOT NULL` — that is one marker of
one way a payout becomes terminal, not the property itself. Two terminal states
walk straight past it. Both proven live, both flipped to `sent` with
`{"success": true, "already_settled": false}`:

### Hole 1 — `cancelled` → `sent`

`cancelled` is a first-class state; `withdrawal_payouts_status_chk` allows
`pending, sending, sent, failed, cancelled`. It means an operator decided the
transfer must not happen.

```
UPDATE ... SET status='cancelled', failure_reason='cancelled by admin'
settle_payout_from_notification(<id>, NULL, true, NULL, 'CANCELLED-THEN-SUCCESS')
-> {"success": true, "status": "sent", "already_settled": false}
```

The operator's decision was erased, `failure_reason` nulled, and the row now
claims the member was paid. **Nothing anywhere recorded that the cancel happened.**

### Hole 2 — `failed` + `failure_reason='reversed_pending'` → `sent`

`withdrawal_payouts_reversal_chk` carries an escape hatch:

```sql
CHECK (status <> 'failed' OR reversal_entry_id IS NOT NULL
       OR failure_reason = 'reversed_pending')
```

A `failed` row may exist with **no** reversal entry if marked `reversed_pending`
("a reversal is in progress"). Round 22's guard tests `reversal_entry_id IS NOT
NULL`, which is false for exactly that row. The marker was erased and the row
claimed `sent`.

---

## 2. The fix — an allowlist, not a denylist

```sql
-- only an in-flight payout may become sent
IF v_payout.status NOT IN ('pending', 'sending') THEN
  RETURN jsonb_build_object(
    'success', false,
    'error', 'Payout is in a terminal state and a success cannot overwrite it',
    'status', v_payout.status,
    'failure_reason', v_payout.failure_reason,
    'needs_review', true);
END IF;
```

Both holes happened for the same reason: I kept adding one more denylisted
special case and missing the next state. The allowlist inverts it — a state I
never thought of is refused by default instead of accepted by default.

A failure report against a `cancelled` payout is refused too, so the protection
is symmetric rather than only guarding the direction I happened to test.

---

## 3. Verified live after the fix

| Transition | Result |
|---|---|
| `cancelled` → success | **refused**, `failure_reason: 'cancelled by admin'` preserved |
| `failed`+`reversed_pending` → success | **refused**, marker preserved |
| `pending` → sent | works |
| `pending` → failed (+reversal) | works, member made whole |
| `sending` → sent | works |
| `sending` → failed (+reversal) | works (the round-22 regression path) |
| replay of a success | `already_settled`, no re-stamp |

---

## 4. Also attacked this round, all held

| Attack | Result |
|---|---|
| Idempotency key reused with a **different amount** | rejected |
| Same key, same amount | `replayed: true`, same payout, no second debit |
| Two concurrent claim UPDATEs on one payout | exactly one wins |
| Two sequential reversals of one payout | one entry, no double credit |
| Double-entry integrity across all entries | every entry balances |
| `anon`/`authenticated` writing `audit_events` | no UPDATE/DELETE/INSERT privilege; no route writes it |
| `reconcile_money_balances(p_apply=true)` | refuses when history is incomplete rather than zeroing balances; service_role only |
| Webhook auth | HMAC over `"<ts>.<rawBody>"`, 5-min skew, `timingSafeEqual`, fails closed |
| All 34 `SECURITY DEFINER` functions | `anon=false`, `authenticated=false` except the allowlisted RLS helper |

---

## 5. One honest correction about my own baseline

My cleanup in earlier rounds deleted journal entries but reset `cached_balance` to
a constant, so the member's account drifted from its ledger:

```
cached_balance 4000   ledger  -5560
```

That is **my artifact**, not a product defect. `reconcile_money_balances`
diagnoses it correctly as `opening_balance_missing` and refuses to auto-correct —
which is the right behaviour.

But it means the "baseline 4000" I have quoted since round 21 has **not been
ledger-derived**: it is a number my cleanup script wrote. The real ledger position
is negative because withdrawals were posted and the corresponding journal entries
were then deleted by my cleanup. Worth stating plainly rather than letting a
convenient constant stand in for a reconciled figure.

---

## 6. Tests

- **`live-pack-verify` 272/272** — new section 24 enumerates every status the
  CHECK constraint allows, so a new state cannot be added without the suite
  noticing, and asserts the allowlist.
- **`payout-pentest-tests` 17/17 static checks** — now includes the full
  transition matrix rather than the cases I remembered.
- I verified the new tests **fail against the round-22 function** (3 failures).
  A test that cannot fail proves nothing; that was the round-22 lesson and this
  round I applied it to the new tests before trusting them.
- dispatcher 60/60 · e2e 30/30 · contract 65/65 · withdrawal 47/47 · migrations 8/8
  · round10 91/91 · attack 68/68 · money-pentest 27/27 · `tsc` clean.

Live database restored: savings 4000, zero payouts, zero temp keys, switches
removed, zero anon-exposed definer functions.

---

## 7. What four rounds of this actually taught me

| Round | Found | Why it was missed before |
|---|---|---|
| 21 | `anon` could forge settlements | the REVOKE was in the file but not in the database |
| 22 | a fix that stranded money | tested the attack, not the flow the fix broke |
| 23 | two more terminal states overwritable | fixed the instance, not the property |

The pattern is consistent and it is mine: **each round I tested what I had just
thought about.** The state enumeration is the first thing in four rounds that
tests the space rather than my memory of it, and it found two holes immediately.

What I still would not claim:

1. Still no scheduler on `/api/cron/payouts`, so no live transfer reaches NaJiki
   and the end-to-end claim stops at the provider boundary.
2. The `needs_review` returns are only as good as whoever reads the logs —
   nothing alerts on them yet. That is now the most valuable remaining gap: the
   state machine is honest about problems, but nobody is listening.
3. `search_path` on the four `public`-first functions is still not hardened
   (round 22, section 4).
