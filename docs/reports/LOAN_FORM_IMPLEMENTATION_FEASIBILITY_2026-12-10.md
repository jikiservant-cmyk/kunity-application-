# Implementing the loan application form — feasibility & effort

**Date:** 2026-12-10
**Status:** assessment only — **no code changes, no database changes**
**Predecessors:** `FORM_VS_SCHEMA_2026-12-10.md`, `PER_SACCO_CONFIGURABILITY_2026-12-10.md`

---

## Verdict

**Yes — possible, and more easily than the gap list suggests.** The hard part of a loan form is
already built and tested: the money engine (`member_apply_loan_for_product` →
`admin_approve_loan` → `disburse_loan_atomic` → `_loan_build_schedule` → `member_repay_loan_atomic`)
is live, has replay protection, caller guards, and an isolated PGlite test
(`test/loan-rules-lifecycle-tests.mjs`) that already proves approve≠disburse, exact schedules,
and no-double-credit on replay.

**What is missing is almost entirely data capture, not money movement.** The form's fields are
`INSERT` columns plus two small child tables. It is closer to "a few migrations and a form" than to
"rework the loan engine".

**BUT there is one defect that must be fixed before any of this is worth building** — see §1.

---

## 1. Blocker found while tracing: a loan can never be rejected

This is live and wrong today, independent of the form.

| Fact | Evidence |
|---|---|
| `kunity.loan_status` has **no `rejected`** value | live enum: `pending, approved, disbursed, active, completed, defaulted, written_off` |
| The enum is `NOT NULL`-by-type (`status kunity.loan_status DEFAULT 'pending'`) | `00_baseline_schema.sql:453` |
| `POST /api/admin/loans {status:'rejected'}` writes the **string** `'rejected'` | `app/api/admin/loans/route.ts:190` |
| Postgres rejects it | verified: `SELECT 'rejected'::kunity.loan_status` → **`22P02 invalid input value for enum`** |
| No migration ever adds the value | `grep "ADD VALUE"` finds it for `payment_provider`, `journal_line_type`, `admin_role_enum` — **not** `loan_status` |

**Effect:** every "reject" in the admin console returns 500. A declined loan is stuck in `pending`
forever and keeps occupying the member's "one open loan" slot
(`member_apply_loan_for_product` refuses a second application while any loan is pending), so a
declined member cannot re-apply either. The paper form's "Deferred / Declined" is unreachable.

**Fix:** one migration — `ALTER TYPE kunity.loan_status ADD VALUE IF NOT EXISTS 'rejected';`
plus a PGlite test asserting `UPDATE loans SET status='rejected'` succeeds. **~30 minutes.**
Live has 0 loans, so there is no data to migrate.

Do this first. Everything else is additive and safe; this one is a live 500.

---

## 2. Why the form is easier than expected

### The engine already does the hard things
- amount limits per product (min/max) — enforced in SQL, tested
- term required before apply — trigger `require_product_loan_term`, tested
- one open loan per member — enforced and lock-protected
- approval moves **no money**; disbursement is a separate actor (`loans:review` vs `loans:disburse`)
- schedule generated at disbursement, sums exactly, idempotent per loan
- every money path is idempotent and caller-guarded

### Two things I expected to be hard, and are not

**Guarantors probably do not need a new table at all.**
`kunity.loans` uses `kunity.loan_status` and a plain `loans.status` column elsewhere; more useful
here: a guarantor is *usually another member of the same SACCO*, and every member already has an
`id` you can reference. The form's guarantor block is
`(loan_id, member_id nullable, full_name, nin, phone, guaranteed_amount, signed_at)` — one narrow
table with two FKs to existing tables. No engine change: guarantors are captured, displayed to the
approver, and **not** consulted by the RPCs in phase 1.

**Collateral is the same shape** — `(loan_id, type, description, estimated_value, owner_name,
location, document_url)`. Also pure capture. Neither table is on any money path, so neither can
break the ledger.

### The one real engine change is small
`admin_approve_loan(p_loan_id, p_organization_id, p_actor_id, p_ip, p_ua)` has **no amount
parameter**, and `disburse_loan_atomic` hard-refuses any amount ≠ `loans.principal`
(`47:415`). So "approve less than requested" is impossible today.

The clean fix that avoids touching the disburse guard:
1. `admin_approve_loan(..., p_approved_amount numeric DEFAULT NULL)` → `UPDATE loans SET principal = COALESCE(p_approved_amount, principal)` inside the same transaction.
2. Disbursement then matches the new principal with **zero changes** to `disburse_loan_atomic`.
3. Add `loans.amount_requested` (set once at apply) so the original request is never lost, and do the
   `approve ≤ requested` check in the RPC.
4. Keep **one** 5-arg overload → drop the superseded 6-arg form, exactly as migration 47 did for
   `member_apply_loan_for_product`. (47's comment warns that two callable overloads let a named-arg
   caller bind to either — same trap.)

That is one `CREATE OR REPLACE` + one `DROP FUNCTION` + one `ADD COLUMN`. The schedule builder,
repayment, and ledger are untouched.

---

## 3. Effort, by slice

Honest sizes, assuming the existing test pattern (`test/loan-*.mjs`) is followed.

### Slice A — unblock (must be first)
| Item | Effort |
|---|---|
| `loan_status` += `'rejected'` + test | **0.5h** |

### Slice B — capture fields, no engine change
| Item | What | Effort |
|---|---|---|
| `loans.purpose` | form §B3 | 0.5h (migration) |
| `loans.source_of_repayment` | form §B6 | — |
| `loans.amount_requested` | set at apply, never overwritten | — |
| `loans.decision_notes` | credit officer remarks §F | — |
| `loans.loan_number` | sequence + `UNIQUE (organization_id, loan_number)` + generate at apply | 1h |
| `loan_guarantors` table | form §C, up to 2 rows | 1.5h |
| `loan_collateral` table | form §D, 1 row | 1h |
| **RPC signature** `member_apply_loan_for_product(..., p_purpose, p_source_of_repayment)` | additive args, keep one overload | 1.5h |
| PGlite tests for the above | extend `loan-rules-lifecycle-tests.mjs` | 2h |
| **Total** | | **~8h** |

### Slice C — member UI (the request form)
One modal in `app/member/page.tsx` today (product select + amount). Becomes product, amount, term,
purpose, source of repayment, guarantors ×2, collateral (conditional), declaration tick.
`/api/member/transactions` passes the new fields through; `loan-products` route unchanged.

| Item | Effort |
|---|---|
| Form state + validation + conditional blocks | 4h |
| Wire through `/api/member/transactions` | 1.5h |
| Mobile polish (it is a phone-first screen) | 1.5h |
| `test/loan-form-*` static assertions (pattern from `loan-admin-flow-tests.mjs`) | 1.5h |
| **Total** | **~8.5h** |

### Slice D — admin review UI
`AdminConsole` already renders pending/approved loans with requested principal, term, interest, and a
`Confirm disbursement` flow. Needs: guarantors + collateral display, purpose, approved-amount input,
decision notes, reject reason.

| Item | Effort |
|---|---|
| Detail panel additions | 3h |
| Approve-with-amount (calls the new arg) | 2h |
| `admin_approve_loan` + `amount_requested` migration & test | 2h |
| Reject path fix verification via UI | 1h |
| **Total** | **~8h** |

### Slice E — per-SACCO configurability (from the previous doc)
| Item | Effort |
|---|---|
| `lib/loan-form-policy.ts` + `form.loan.fields` keys + defaults | 2h |
| `/api/admin/forms` list/save + audit (copy of `/api/admin/withdrawals`) | 2h |
| Server enforcement in the apply route | 2h |
| "Loan form fields" admin panel | 2h |
| `loan.max_savings_multiplier` (loan ≤ N × savings) | 3h |
| `loan.guarantors_required` / `loan.collateral_required` enforced in RPC | 2h |
| **Total** | **~13h** |

---

## 4. Order, and what is safe

| # | Slice | Risk | Why this order |
|---|---|---|---|
| 1 | **A — enum fix** | Low | live bug, blocks the form's reject path |
| 2 | **B — capture** | Low | additive columns/tables, zero money-path change |
| 3 | **C — member form** | Medium | the actual deliverable |
| 4 | **D — admin review** | Medium | approver can finally act on what was captured |
| 5 | **E — per-SACCO policy** | Medium | needs C and D to exist first |

**Realistic total: ~38h ≈ 4–5 focused days.** With Slice E deferred (every SACCO gets the full
form): **~25h ≈ 3 days.**

### What can break, and how it is contained
| Risk | Containment |
|---|---|
| Extra RPC args break a caller | Only one caller (`/api/member/transactions`), and the 4-arg overload is left in place until the app is updated — exactly what migration 47 did |
| Form UI permits what the RPC rejects | Products' min/max already enforced in SQL; the new fields are capture-only, so worst case is an empty column |
| Guarantor/collateral rows go stale | Both tables are `ON DELETE` by loan; no money path reads them |
| Approval-amount change alters a live contract | `amount_requested` keeps the original; the guard `approve ≤ requested` is in the RPC; schedule is built at disbursement from the final principal — and the existing test already pins "existing contract must not change with product" |
| Reject still 500s | Slice A is a one-line enum addition with a test; cannot regress quietly |

---

## 5. What I would NOT do

- **Do not revive `kunity.loan_applications`.** It is dead (`0` rows, zero code references) and its
  columns (`requested_amount`, `approved_amount`, `purpose`, `risk_score`, `reviewed_by`) would create
  a second loan record competing with `loans`. Add the columns to `loans`, where the engine already
  reads and locks the row. If you prefer the two-table design, that is a much bigger change:
  the apply RPC, both admin transitions, the schedule builder and the SMS notifier all key off
  `loans.id`.
- **Do not soften the disbursement amount guard.** Approving a smaller amount by rewriting
  `principal` at approval keeps `disburse_loan_atomic`'s invariant (`amount == principal`) intact.
- **Do not make guarantors/collateral part of the money path in phase 1.** Capture them, show them,
  enforce "N required" as a policy check. Actual guarantor liability is a product decision with legal
  weight and should not ride along with a form ticket.

---

## Bottom line

- **Possible: yes.** ~**25h (3 days)** for the full form without per-SACCO tuning; ~**38h (4–5 days)**
  with it.
- **Cheap because** the engine is done. Roughly 70% of the work is CRUD + UI over a working ledger.
- **One live bug must go first:** `'rejected'` is not a valid `kunity.loan_status`, so declining a
  loan currently 500s and silently traps the member's single open-loan slot. 30-minute fix.
- **One genuinely new engine capability:** approving less than requested. One `CREATE OR REPLACE`
  plus an `amount_requested` column, and the disburse guard needs no change at all.
