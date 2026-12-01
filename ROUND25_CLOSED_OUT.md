# Round 25 — closing all four carry-overs, without breaking the money path

Every item below was flagged in an earlier round and deliberately **not** fixed,
because each one touched live money code outside that round's scope. All four are
now closed, and each was verified against the running database rather than
asserted.

The brief was "don't break a thing", so for each change I did the read-then-test
step first and the edit second.

---

## 1. `search_path` hardening

Five functions listed `public` **before** `kunity`:

```
credit_tenant_wallet · debit_tenant_wallet · process_livepay_webhook
sync_member_id_to_admin_profile · guard_member_self_update
```

For a `SECURITY DEFINER` function, a caller-writable schema ahead of the intended
one is the textbook escalation shape: plant an object named like something the
body calls, and it runs as the owner.

**Why this cannot change behaviour.** I read all five bodies before touching
anything. Every table, function and type reference is fully schema-qualified
(`public.wallets`, `kunity.journal_entries`, …). Nothing resolves *through*
`search_path`, so moving the schemas cannot change which object is found.
`public` is **removed** rather than reordered, so no future unqualified reference
can silently start resolving into a caller-writable schema.

**Verified by exercising them afterwards**, not by trusting the `ALTER`:

| Call | Result |
|---|---|
| `credit_tenant_wallet(…, 500)` | `new_balance: 500` |
| `debit_tenant_wallet(…, 200)` | `new_balance: 300` |
| `debit_tenant_wallet(…, 99999)` | `Insufficient funds` |
| `process_livepay_webhook('NONEXISTENT')` | `Unknown payment reference` |

Test wallet restored to 0 afterwards.

---

## 2. `payment_configs` — secrets by reference, not plaintext

Round 24 fixed **who** could read this table. It did not fix **what** is stored:
`api_key`, `secret_key` and `webhook_secret` were plaintext `text` columns, so any
dump or backup carried them in the clear.

| Before | After |
|---|---|
| `api_key text` | `api_key_legacy` + `api_key_ref` |
| `secret_key text` | `secret_key_legacy` + `secret_key_ref` |
| `webhook_secret text` | `webhook_secret_legacy` + `webhook_secret_ref` |

The legacy columns are **renamed, not dropped** — a rollback is a rename back and
no historical value is lost. A `CHECK` constrains the reference columns to a safe
charset so a pasted secret is refused; verified by attempting one, which raised
`check_violation`.

`grep` confirmed nothing in `app/`, `lib/`, `scripts/` or `test/` reads this table
before the rename, and the base-schema fixture was aligned so a fresh build
matches the live shape.

**Still true:** encryption at rest or a vault lookup would be better than renaming
columns. This removes the plaintext default; it does not make a database dump
harmless if someone later writes a secret into `*_legacy`.

---

## 3. `needs_review` is now observable

Round 23 left the state machine honest — it returns `needs_review` rather than
silently overwriting a terminal state — but nothing listened.

**A view, `kunity.v_payouts_needing_review`**, surfaces every payout needing a
human with a one-line reason. Verified by cancelling a payout and watching it
appear with:

> `cancelled by an operator but a notification arrived`

**Refusals are now audit events.** A new helper writes
`money.payout_settlement_refused` to `kunity.audit_events` with the status, the
preserved failure reason and the amount. A rejected notification is a security
record, not a log line nobody reads.

The audit write is wrapped in an exception handler **on purpose**: a failed audit
must never turn a correct refusal into a 500, because a 500 makes NaJiki retry a
notification we have already decided not to apply.

Verified: the refusal still refused, and the audit row appeared.

---

## 4. Cron route state is visible

New `kunity.payout_queue_health()` — read-only, `service_role` only — reports
per-status counts plus `oldest_pending_age_seconds`, which is the number that
actually answers *"is anything stuck?"*.

`/api/cron/payouts` now returns it as `queue_health`, best-effort, **reusing the
client already in scope** rather than constructing a second one (I wrote it the
wrong way first and fixed it before `tsc` found it).

**The scheduler is still absent.** That is infrastructure, not code, and this
does not pretend otherwise — but now the absence is measurable instead of
invisible: a pending payout with a growing age is a visible symptom.

---

## 5. "Don't break a thing" — verified by re-running the money path

Replacing a live money function is the riskiest change in the round, so I
restated the whole body and then drove every transition again:

| Transition | Result |
|---|---|
| withdraw → settle sent | correct, balance debited |
| withdraw → settle failed | correct, balance restored |
| `sending` → failed | correct, reversal posted |
| `pending` → sent | correct |
| replay of a success | `already_settled`, no re-stamp |

Identical to before the change. `settle_payout_from_notification` is byte-for-byte
file 13's body with one `PERFORM` added at each refusal point.

---

## 6. Two pre-existing defects found by the full sweep

**`journal_line_type` was missing `'activation'`.** `payment-rpc-tests` sat at
28/36, every activation path raising `22P02 invalid input value for enum`. I
confirmed it was **pre-existing** by stashing this round's changes and re-running
— still 28/36. Added the label live (purely additive: 46 `journal_lines` before and
after) and encoded it in file 15.

**The other two failures were a broken test, not broken money.** The assertion
compared `SUM()` to the exact string `'5000.00'`, but
`kunity.journal_lines.debit` is an unconstrained `numeric`, so `SUM` formats as
`'5000'`. The ledger entry itself was correct and balanced — I printed it:

```
activation  debit 5000  credit 0     "Activation fee received"
activation  debit 0     credit 5000  "Activation fee income"
```

Compared numerically instead. **36/36, up from 28/36.**

One more thing the suite caught before I shipped it: I had added
`'repayment'`/`'interest'` to the base fixture, but the live pack asserts that
starting point **lacks** them so file 44 can prove it adds them. Reverted that
part; the invariant stayed intact.

---

## 7. Suites

```
live-pack 288/288 · payment-rpc 36/36 · financial 42/42 · build-from-zero 27/27
rls 19/19 · dispatcher 60/60 · e2e 30/30 · contract 65/65 · withdrawal 47/47
migrations 8/8 · round10 91/91 · attack 68/68 · money-pentest 27/27 · tsc clean
```

`live-pack` gained **section 26**, which asserts all four items are actually
closed — not merely described in a migration file.

Live database: savings 4000, zero payouts, zero configs, switches removed, **zero
functions with `public` in `search_path`**, health all zeroes.

---

## 8. What remains open, stated plainly

1. **No scheduler on `/api/cron/payouts`.** Infrastructure. Now measurable via
   `oldest_pending_age_seconds`, but still not running.
2. **`needs_review` alerts nobody.** It is now queryable and audited, but there is
   no notification on top of it. The gap narrowed from "nobody can see it" to
   "nobody is paged."
3. **Secrets are referenced, not encrypted.** A dump is safer than before; it is
   not safe if someone writes a secret into a `*_legacy` column.
