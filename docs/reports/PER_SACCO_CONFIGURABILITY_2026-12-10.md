# Making the forms fit *any* SACCO — configurability design

**Date:** 2026-12-10
**Status:** design only — **no code changes, no database changes**
**Builds on:** `docs/reports/FORM_VS_SCHEMA_2026-12-10.md` (the gap analysis)

**Live check this round:** 2 organizations exist (`k-unity sacco`, `lumn`), and they already
disagree on withdrawals — `max_per_txn` 100 000 / `max_per_day` 300 000 / count 3, plus different
`najiki.tenant_code`s. So per-SACCO configuration is not a new idea here; it is already load-bearing.
This document extends the pattern that is already working instead of inventing a second one.

---

## The core decision

> **One wide, nullable schema. Configurability lives in policy, not in columns.**

A SACCO that wants no next-of-kin simply leaves `next_of_kin_name` empty and marks the field
`hidden`. A SACCO that wants it mandatory marks it `required`. **The column never moves.**

The alternative — a per-tenant dynamic field table (`member_custom_fields(member_id, key, value)`,
EAV) — is the obvious thing to reach for and it is a trap here:

| | Wide nullable columns (+ policy) | Per-tenant custom fields (EAV) |
|---|---|---|
| Type safety / CHECK constraints | ✅ real types, real constraints | ❌ everything is text; money becomes text |
| `SELECT` performance | ✅ one row | ❌ join + pivot per read |
| Report exports, CSV, admin search | ✅ trivial | ❌ painful |
| Server validation | ✅ one validator | ❌ must validate against a config blob |
| Money correctness | ✅ numeric + existing guards | ❌ a loan amount in a string column |
| Cost of "just add a field" | one migration, all tenants | zero migrations, but no guarantees |

This is a banking-adjacent ledger. A field whose type depends on a row in another table is how
`'12px'` ends up in a `principal` column. **Wide table + policy wins**, and the policy layer is
where per-SACCO difference belongs.

---

## Three layers of "their means"

Configurability must be tiered, because the three questions are asked by different people and
change at different rates.

### Layer 1 — the product catalog (commercial terms)
Already exists and already works: `kunity.savings_products`, `kunity.loan_products`,
admin-editable through **Settings → Products** (`app/admin/ProductsSettings.tsx` →
`/api/admin/products` → `lib/product-rules.ts`).

This is where a SACCO defines *its own* savings categories and loan products. It is already the
correct answer to "our categories are not Basic/Moderate/Premium" — the only reason the seed data
looks fixed is that the four live rows bake the amounts into the **names**
(`starter 2k/week`, `moderate 5k/week`, `super 10k/week`, `premium 15k/week`) with
`min_balance = 0` and no contribution amount.

**Fix at this layer:** make the amount data, not prose.
- `savings_products.contribution_amount` — the minimum per period (apply the pending
  `22_savings_plan_contributions.sql`; it is **not on live**)
- `savings_products.deposit_frequency` — currently CHECK-locked to `'weekly'` live while
  `lib/product-rules.ts` accepts `monthly` → **monthly SACCOs cannot be served today**
- names become free text (`"Premium"`, `"Boda boda daily"`, `"Teachers monthly"`)

Then `premium 15k/week` becomes name `Premium`, `contribution_amount = 15000`,
`deposit_frequency = weekly` — and every other SACCO types its own numbers.

### Layer 2 — policy settings (rules that span products)
Already exists: `kunity.org_settings(organization_id, key, value text)` with SQL helpers
`_setting_num` / `_setting_int` / `_setting_bool`, and a proven end-to-end example:
`lib/withdrawal-settings.ts` (validation + defaults) → `/api/admin/withdrawals` (list/save/audit)
→ `app/admin/WithdrawalSettings.tsx` (UI) → `member_withdraw_atomic()` (enforcement in SQL).

**That vertical slice is the template to copy for every new knob.** Its best property: the TS
defaults and the SQL fallbacks are documented as having to stay in step, and a test pins the shared
numeric parsing cases (`test/withdrawal-settings-tests.mjs`). Any new setting must do the same.

### Layer 3 — form field policy (new)
The genuinely new piece: per-SACCO control over which fields appear and which are mandatory.

One JSONB document per form, stored in `org_settings` as text:

| key | value (JSON) |
|---|---|
| `form.member.fields` | `{"occupation":"required","date_of_birth":"optional","next_of_kin_relationship":"hidden","photo":"required", ...}` |
| `form.loan.fields` | `{"purpose":"required","collateral":"hidden","guarantors":"2","source_of_repayment":"required", ...}` |

Rules that keep this safe:
- Values come from a **closed set** — `required` / `optional` / `hidden` (never free text).
- Keys come from a **whitelist defined in code**, not from the browser. An unknown key is rejected,
  not stored, so a tenant cannot invent a "field" that no column backs.
- A field may not be `hidden` **and** `required`; the console cannot produce it, the server rejects it.
- **`hidden` never deletes data.** A field that was filled and later hidden keeps its value and stays
  readable in the admin dossier and exports — it just stops being asked for.
- Some fields are **pinned required** and cannot be hidden by any tenant (see guardrails below).

### Layer 4 — presets (what an admin actually sees)
Forty toggles is not "adjusting to their means", it is a config project. Ship **3–4 blueprints** a
new SACCO picks from, which just write a bundle of settings it can then tweak:

| Preset | Membership gate | Savings | Loan form | Fits |
|---|---|---|---|---|
| **Community / fee-gated** | activation fee, photo + NIN required | weekly, low minimums, 50% locked | purpose + 2 guarantors, no collateral | the K-Unity paper forms as written |
| **Employer payroll** | approval only, no fee, email-based | monthly, payroll deduction | source of repayment required, no guarantors | staff SACCOs |
| **Collateral-based** | approval + documents | weekly or monthly | collateral required, guarantors optional | larger lending |
| **Minimal / pilot** | approval only | one plan, weekly | amount + product only | SACCOs starting out |

---

## Where each knob is enforced

Configurability that is not enforced is decoration. Each layer has exactly one authoritative
enforcement point:

| Layer | Written by | Enforced by | Notes |
|---|---|---|---|
| Products | `/api/admin/products` | `member_apply_loan_for_product()`, product FKs | min/max principal already enforced in SQL (47:117–129) |
| Policy settings | `/api/admin/<area>` | the money RPC that reads them | never enforced only in the browser |
| Form field policy | `/api/admin/forms` (new) | **server-side validator in `/api/auth/profile` and the loan route** | the browser only *renders* it; a hidden field must still be rejected/ignored if posted |
| Presets | same route, `apply_preset` | writes L2 + L3 | audited like any other settings change |

**Critical:** the field policy must be enforced on the server, from `org_settings`, using the
member's own `organization_id` — never from a value the client sends. Otherwise "hidden" becomes a
client-side suggestion and a hand-crafted POST writes whatever it likes.

---

## The knobs, concretely

Grouped by the SACCO's real-world diversity. `L1` = catalog, `L2` = org_settings, `L3` = form policy.

### Identity & membership
| What varies | Where | Key / column |
|---|---|---|
| Photo required? | L3 | `form.member.fields.photo` |
| NIN required at signup vs at approval | L3 + L2 | `form.member.fields.national_id`, `members.nin_required_at` |
| NIN format per country | L2 | `member.nin_pattern` (regex, default UG `^[A-Z]{2}\d{7}[A-Z]{3}$`) |
| Next of kin required / relationship asked | L3 | `next_of_kin_name`, `next_of_kin_relationship` |
| Alternative phone asked | L3 | `alt_phone`, `next_of_kin_alt_phone` |
| Declaration / consent text | L2 | `member.declaration_text`, `member.consent_version` |
| Approval gate | L2 | `member.approval_required` (true) vs activation-fee-only (false) |
| Activation fee amount | L1 (payment type) | already fee-provisioned via `ACT_FEE` account (migration 40) |

### Savings
| What varies | Where | Key / column |
|---|---|---|
| Categories, minimums, frequency | L1 | `savings_products.*` (+ apply migration 22, relax the weekly-only CHECK) |
| Member may save **more** than the minimum | L2 | `savings.allow_above_minimum` (true) |
| Member states their own agreed amount | L3 + column | `member_savings.committed_amount` |
| **50% locked savings** — the percentage | L2 | `savings.locked_percent` (default 50) |
| Cycle length and start day | L2 | `savings.cycle_months`, `savings.cycle_start_day` |
| Withdrawals | L2 (exists) | `withdraw.*` — already live and differing per org |
| Shares required, minimum shares | L2 + L1 | `shares.required`, `shares.minimum_value` |
| Welfare contribution | L2 + L1 | `welfare.required`, `welfare.amount`, `welfare.frequency` |

Note: `lib/savings-periods.ts` already implements weekly/monthly periods with a per-SACCO
`startDay` and Uganda-time handling — and **nothing calls it except its own test**. The savings-cycle
notion the membership form promises is half-built already; it needs a column to store the cycle, not
a new library.

### Loans
| What varies | Where | Key / column |
|---|---|---|
| Products, rates, min/max, term | L1 (exists) | `loan_products` |
| Max loan as multiplier of savings | L2 | `loan.max_savings_multiplier` (e.g. 3×) — **does not exist today** |
| Guarantors required | L2 + L3 | `loan.guarantors_required` (0–3) |
| Collateral required | L2 + L3 | `loan.collateral_required` |
| Purpose / source of repayment asked | L3 | `form.loan.fields.*` |
| Officer may approve **less** than requested | L2 + SQL | `loan.allow_partial_approval`; needs a `p_approved_amount` arg on `admin_approve_loan()` |
| Approval chain | L2 | `loan.approval_levels` (`1` officer, `2` officer+chairperson) |
| Penalties, grace period | L1 (exists) | `loan_penalty_rules` — table exists, **admin UI does not** |
| Member chooses term / frequency | L2 | `loan.member_chooses_term` (today term comes from the product only) |

---

## Guardrails (what a SACCO may **not** configure away)

Some things are not preferences. Pin them server-side so no tenant can disable them:

1. **Ledger integrity** — double-entry, idempotency keys, one-open-loan-per-member, the caller guard
   (`_assert_caller_may_act_for`). Never behind a toggle.
2. **Tenant isolation** — `assertTenantMatch`, RLS. Never behind a toggle.
3. **Amount positivity / 2dp / NaN guards** — already in SQL; not configurable.
4. **Audit trail** — every settings change is audited, including "we hid that field".
5. **A field that holds money or identity may be `optional` or `hidden`, never untyped.** If a SACCO
   hides `national_id`, the column stays, the historical values stay, and the export still shows them.

## Readiness checklist (the thing that makes this usable)

The existing withdrawals UI already returns a `configured` flag so the console can distinguish
"off because never set up" from "deliberately off". Generalise that into a **Go-Live Readiness** panel:

- Savings: at least one active product with a contribution amount and a frequency
- Loans: at least one active product with a term and a rate; `loan.max_savings_multiplier` set
- Membership gate chosen (fee amount **or** approval required — not neither)
- Join code minted; SMS wallet funded (already tracked)
- Any form field marked `required` must map to a real column

Then a new SACCO is onboarded by: **pick preset → adjust amounts → pass checklist**, instead of
reading a schema.

---

## Two things that currently block "any SACCO" regardless of config

1. **Currency.** `organizations.currency` exists, but `UGX` is hardcoded in **139** places in
   `app/` and `lib/`. A SACCO in KES/TZS cannot present itself correctly. Either commit to
   UGX-only (and say so in the docs), or route all money formatting through the org's currency.
2. **Weekly-only savings.** The live CHECK constraint
   (`savings_products_deposit_frequency_check = 'weekly'`) makes "monthly" impossible today, and
   `contribution_amount` is missing entirely. Both must land before the catalog is a real answer.

---

## Suggested phasing

| Phase | Scope | Migration risk |
|---|---|---|
| **0** | Apply migration 22 (`contribution_amount`); relax the frequency CHECK to `('weekly','monthly')`; re-add the missing indexes from `01_indexes_and_rls.sql` | Low — additive |
| **1** | Additive nullable columns: `members.occupation`, `next_of_kin_relationship`, `alt_phone`, `next_of_kin_alt_phone`, `consent_accepted_at`, `approval_notes`, `approved_by/at`; `savings_products.contribution_amount`; `member_savings.committed_amount` | Low — nothing reads them yet |
| **2** | `lib/form-policy.ts` + `form.*` settings keys + `/api/admin/forms` with **server enforcement** in `/api/auth/profile` and the loan route + a "Form fields" panel next to Products/Withdrawals | Medium — enforcement changes acceptance rules |
| **3** | Presets/blueprints + Go-Live Readiness panel | Low — UI + settings writes |
| **4** | Savings locked-percent + cycle columns (makes the form's 50% rule real) | Medium — money semantics |
| **5** | Guarantor/collateral tables + `p_approved_amount` on approval + penalty-rules UI | Medium — new money paths |

Phases 0–3 make every SACCO able to *onboard members on its own terms*. Phases 4–5 make the loan
half of the paper form truthful. That ordering is deliberate: nothing in 0–3 changes how money moves.

---

## Bottom line

- **Reuse the `withdraw.*` slice.** Validation lib + defaults + admin route + UI panel + SQL
  enforcement + a test pinning the shared parsing. Copy it for `savings.*`, `loan.*`, `shares.*`,
  `welfare.*` — do not build a parallel settings mechanism.
- **Products carry the numbers; settings carry the policy; form policy carries the questions asked.**
- **One wide schema, always.** Configurability is `required/optional/hidden` plus org-level scalars,
  never a per-tenant column set.
- **Every knob has exactly one server-side enforcement point.** Anything enforced only in the browser
  is not a setting, it is a suggestion.
