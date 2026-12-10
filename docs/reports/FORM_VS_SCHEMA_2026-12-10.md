# Forms vs. application vs. database — field-by-field review

**Date:** 2026-12-10
**Inputs:** `K_Unity_Finance_SACCO_Improved_Membership_Form_Revised.pdf`, `K_Unity_Finance_SACCO_Loan_Application_Form.pdf`
**Reviewed against:**
- Live DB: project `vzvtirgkjvhnnqwmpsbj` (the one that actually holds `kunity`), schema `kunity`
- Repo: `supabase/migrations/**`, `app/auth/page.tsx`, `app/member/page.tsx`, `app/admin/AdminConsole.tsx`, `app/api/**`, `lib/**`

**No application code and no database changes were made.** This is a review only.

---

## TL;DR

1. **The membership form is ~80% covered** by `kunity.members` + `savings_products` + `member_savings`.
   The 20% that is missing is mostly compliance/identity data: **occupation, next-of-kin relationship,
   alternative contact numbers, the per-member agreed weekly amount, declaration/consent, and the whole
   "official use" verification block.**
2. **The loan form is ~45% covered.** The fields that decide whether a SACCO can legally lend —
   **guarantors and collateral — do not exist anywhere in the schema.** Neither does loan `purpose`,
   `source of repayment`, or a separate *approved amount* (so an officer can only approve the full request).
3. **Two live-schema drifts are breaking the app right now**, independent of the forms:
   `kunity.savings_products.contribution_amount` **does not exist on the live DB**, and
   `savings_products_deposit_frequency_check` still only allows `'weekly'`.
4. `kunity.loan_applications` **is never read or written by the app** — applications are inserted
   straight into `kunity.loans` with `status='pending'`. So `purpose`, `approved_amount`, `risk_score`,
   `reviewed_by` are dead columns today.

---

## 1. Membership form → `kunity.members`

| Form field (section) | DB column | Status |
|---|---|---|
| Date of application | `members.registration_date` | ✅ but auto `CURRENT_DATE`, member cannot state a date |
| Membership number (office use) | `members.member_number` | ⚠️ auto `'M-' \|\| first 6 of uuid`, no approval step allocates it, **no UNIQUE constraint** |
| Passport photograph | `members.photo_url` | ⚠️ column exists, **no bucket, no upload path, never populated (0/18 members)** |
| Full name (as on National ID) | `first_name` / `last_name` / `other_names` | ⚠️ client `fullName.split(' ')` — first token = first name, rest = last name; `other_names` never written |
| Sex (Male / Female) | `members.gender` | ⚠️ UI writes `'m' / 'f' / 'other'`, **no CHECK constraint**, form offers only Male/Female |
| Member's contact number | `members.phone` | ✅ (14/18 populated) |
| **Alternative contact number** | — | ❌ missing |
| National ID (NIN) | `members.national_id` | ⚠️ no format validation and **no unique index** (duplicate NINs are currently possible) |
| **Occupation / type of work** | — | ❌ missing (also required by the loan form, §A6) |
| Residential address / area | `members.address` | ✅ free text |
| Date of birth (optional) | `members.date_of_birth` | ✅ (0/18 populated) |
| **Next of kin — full name** | `next_of_kin_name` | ✅ |
| **Next of kin — relationship** | — | ❌ missing |
| **Next of kin — contact number** | `next_of_kin_phone` | ✅ |
| **Next of kin — alternative contact** | — | ❌ missing (0/18 members have any NoK data) |
| Savings category (Basic / Moderate / Premium) | `savings_products` + `member_savings` | ⚠️ see §3 — category exists, **minimum weekly amount is not stored** |
| **Member's agreed weekly amount** | — | ❌ missing — no per-member commitment column anywhere (`member_savings` has no amount) |
| **§D Declaration / undertaking + witness** | — | ❌ missing — nothing records that the member accepted the by-laws |
| **§D 50% of savings locked until cycle end** | — | ❌ **not representable.** Only lever is `savings_products.allows_withdrawals` (whole-product, enforced inside `member_withdraw_atomic`). No `locked_balance`, no `cycle_start`/`cycle_end`, no per-account freeze amount |
| **§D shares vs. ordinary savings** | — | ❌ `journal_line_type` has `share_contribution`/`share_withdrawal`, but there is **no shares model, no share account, no shareholding requirement fields** |
| **§D welfare contributions** | — | ❌ no welfare concept at all |
| §E Information checked by / position / signature / date | — | ❌ missing |
| §E Application decision (Approved / Deferred / Declined) | `members.status` | ⚠️ `pending / active / suspended / closed / rejected / pending_approval`. **There is no `approve` action in `/api/admin/members`** — only reject, suspend, set_pending. A member only becomes `active` by paying the activation fee (`activation-sync`), not by an officer's approval |
| §E Membership number allocated | `member_number` | ⚠️ allocated at signup, not at approval |
| §E Documents checked (ID sighted / copy attached / photo received) | — | ❌ missing — no checklist columns |
| §E Authorising official / signature / date | — | ❌ missing on `members` (only `created_by`, `created_at`) |
| §F Remarks / outstanding requirements | — | ❌ missing |
| Data protection notice / consent | — | ❌ no consent timestamp or policy version recorded |

---

## 2. Loan application form → `kunity.loans` (+ unused `kunity.loan_applications`)

| Form field | DB column | Status |
|---|---|---|
| Application No. | `loans.loan_number` | ❌ **never generated** — 0/0 loans have one, no default, no trigger, no unique index |
| Date | `loans.application_date` | ✅ `CURRENT_DATE` |
| Full name / Membership no. / NIN / Telephone / Address | via `members` join | ✅ |
| **Occupation / source of income (§A6)** | — | ❌ missing |
| Amount applied for | `loans.principal` | ✅ |
| Amount in words | — | ⚠️ derivable, not stored (fine) |
| **Purpose of loan (§B3)** | `loan_applications.purpose` | ❌ **not on `loans`, and `loan_applications` is never used.** Purpose is lost |
| Repayment period | `loans.term_months` | ⚠️ **taken from the product**, member cannot choose a period |
| Repayment frequency | `loans.repayment_frequency` | ⚠️ defaults `'monthly'`, set nowhere; member cannot choose; CHECK allows `weekly`/`monthly` |
| **Source of repayment (§B6)** | — | ❌ missing |
| **Guarantor 1 & 2 (§C): name, membership no., NIN, contact, signature, date** | — | ❌ **completely missing.** No guarantor table, no link, no guarantee amount. This is the single biggest gap |
| **Collateral (§D): type, estimated value, description, owner, location** | — | ❌ **completely missing.** No collateral table |
| Applicant declaration + signature/date (§E) | — | ❌ no signature/declaration record (audit log only) |
| **Amount recommended (§F)** | — | ❌ missing |
| Amount approved | `loan_applications.approved_amount` (unused) | ❌ `loans.principal` is both requested and approved — `admin_approve_loan(p_loan_id, p_org, p_actor, p_ip, p_ua)` **has no amount parameter**, so an officer cannot approve less than requested |
| Interest rate | `loans.interest_rate` | ✅ copied from product |
| Weekly/monthly instalment | derived (`loan_installments`) | ✅ |
| Disbursement date | `loans.disbursement_date` | ✅ |
| **Credit officer's remarks** | — | ❌ missing (no `notes`/`decision_reason` on `loans`) |
| Credit officer name & signature | `approved_by` → `profiles` | ⚠️ actor id only, no name/signature snapshot |
| Chairperson / Treasurer name & signature | `approved_by` / `disbursed_by` | ⚠️ two actor ids; no chairperson/treasurer role distinction recorded per loan |
| Date of approval | `loans.approval_date` | ✅ |

---

## 3. Live-DB drifts that break the app today

These are not form gaps — they are **live schema ≠ repo schema**.

| # | Issue | Evidence | Effect |
|---|---|---|---|
| 1 | `kunity.savings_products.contribution_amount` **missing on live** | `information_schema.columns` has only `target_amount`, `deposit_frequency` (and the repo's `live-2026-11-30/22_savings_plan_contributions.sql` is not in `supabase_migrations`) | `app/api/admin/products/route.ts` selects and inserts `contribution_amount` → **`42703 column does not exist`**. Product list + create-savings are broken. Member page silently shows *"Contribution not yet set"* for every plan |
| 2 | `savings_products_deposit_frequency_check` still `= 'weekly'` | live constraint def | `lib/product-rules.ts` accepts `monthly`; insert fails `23514` (reproduced). Monthly plans cannot be created |
| 3 | The 2,500 / 5,000 / 15,000 minimums are only in product **names** (`starter 2k/week`, `moderate 5k/week`, `super 10k/week`, `premium 15k/week`) with `min_balance = 0`, `target_amount = 0` | live rows | Nothing enforces a weekly minimum. The form's "minimum weekly savings" has no enforcement anywhere |
| 4 | Scalability indexes from `01_indexes_and_rls.sql` are **absent on live**: `idx_loans_member_id`, `idx_loans_organization_id`, `idx_loans_status`, `idx_members_organization_id`, `idx_accounts_member_id`, `idx_loan_installments_loan_id` | `pg_indexes` for `kunity.loans` / `kunity.members` returns **only PK + one unique** | Member dashboard and admin console filter by `member_id` / `organization_id` on unindexed columns |
| 5 | `members.member_number`, `members.national_id`, `members.phone` have **no UNIQUE constraint** | only `members_pkey` and `members_org_id_id_key` | Two members can share a membership number / NIN / phone. `supersedeMemberRow()` in `app/api/auth/profile` even works around a duplicate that the DB does not prevent |
| 6 | No `storage` bucket for member photos | only `school assets` bucket exists | `photo_url` can never be filled |

---

## 4. Is the design of `loan_applications` right?

`kunity.loan_applications` has the right shape for the paper form
(`requested_amount`, `approved_amount`, `purpose`, `risk_score`, `reviewed_by`, `reviewed_at`)
but **nothing in `app/` or `lib/` references it**. The member flow is
`POST /api/member/transactions {action:'loan'}` → `kunity.member_apply_loan_for_product()` →
`INSERT INTO kunity.loans (status='pending')`.

Recommendation: either **delete the table**, or make it the real intake record and have the RPC write
`loan_applications` first (which is where `purpose`, `amount recommended`, `amount approved` and
officer remarks naturally belong), then materialise `loans` on approval.

---

## 5. Suggested phasing (nothing implemented yet)

**Phase 0 — fix live drift (small, high value)**
1. Apply `22_savings_plan_contributions.sql` to live (adds `contribution_amount`).
2. Relax `savings_products_deposit_frequency_check` to `('weekly','monthly')`.
3. Re-apply the indexes from `01_indexes_and_rls.sql` (`CREATE INDEX IF NOT EXISTS` — safe).
4. Add `UNIQUE (organization_id, member_number)` and a partial unique on `national_id` per org.

**Phase 1 — membership form completeness (`members` only, all nullable → non-breaking)**
`occupation text`, `next_of_kin_relationship text`, `alt_phone text`, `next_of_kin_alt_phone text`,
`gender` CHECK (`male`/`female` — migrate existing `m`/`f`, or normalise on read),
`nin_format_check`, `consent_accepted_at timestamptz`, `consent_version text`,
`approved_by uuid`, `approved_at timestamptz`, `approval_notes text`,
`docs_checked jsonb` (ID sighted / copy attached / photo received),
`photo_url` + a private `member-documents` bucket, and an `approve` action in `/api/admin/members`
(today only reject/suspend/set_pending exist).

**Phase 2 — the money semantics the form promises**
`savings_products.min_weekly_amount` (or reuse `contribution_amount`) and
`member_savings.committed_amount` for "member's agreed weekly amount";
plus a `locked_amount` on `member_savings` (or a `savings_cycles` table) so the
**50% fixed-savings rule** is representable instead of unenforceable. Share capital and welfare would
need their own accounts/products — `journal_line_type` already has the enum values.

**Phase 3 — loan form completeness (needs real tables)**
- `kunity.loan_guarantors` (loan_id, member_id nullable, full_name, nin, phone, guaranteed_amount, signed_at)
- `kunity.loan_collateral` (loan_id, type, description, estimated_value, owner_name, location, document_url)
- `loans.purpose`, `loans.source_of_repayment`, `loans.amount_recommended`, `loans.decision_notes`
- `admin_approve_loan(..., p_approved_amount numeric)` so an officer can approve below the request
- `loan_number` sequence + `UNIQUE (organization_id, loan_number)`
- Optional: member-choosable `term_months` / `repayment_frequency` (currently product-only)

---

## 6. Bottom line

- **Membership form:** the data model holds the *identity* half well and the *governance* half
  (approval trail, declaration, documents, consent, occupancy, NoK relationship) not at all.
  Everything missing is additive and nullable, so Phase 1 can ship without touching existing flows.
- **Loan form:** the schema holds the *arithmetic* (amount, rate, term, schedule, disbursement) but
  none of the *security* (guarantors, collateral) or *decision* (purpose, approved amount, remarks).
  As it stands a loan can be approved and disbursed with no guarantor or collateral recorded.
- **Nothing here blocks go-live**, but items 1 and 2 in §3 are live breakages today and should be
  fixed before anything else.
