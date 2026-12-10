# Loan application form — deployment runbook

**Date:** 2026-12-10
**Scope:** migrations 52–54, three routes, one admin panel, one member form block
**Status:** code complete, **not applied to the live database**

---

## What was built

A SACCO can now choose which fields its loan application asks for, and which are
mandatory. The default is **exactly today's form** (product + amount), so a SACCO
that never opens the new admin panel sees no change at all.

| Piece | File |
|---|---|
| Policy model (pure, no I/O) | `lib/loan-form-policy.ts` |
| Admin save/load | `app/api/admin/loan-form/route.ts` |
| Member: which fields to render | `app/api/member/loan-form/route.ts` |
| Member: server-side enforcement | `app/api/member/transactions/route.ts` (loan action only) |
| Admin UI | `app/admin/LoanFormSettings.tsx`, wired into `AdminConsole.tsx` |
| Member UI | `app/member/page.tsx` (loan sheet) |
| Schema | `52_loan_status_rejected.sql`, `53_loan_application_form_fields.sql`, `54_loan_apply_form_fields.sql` |
| Rollbacks | `supabase/rollbacks/5x_*.down.sql` |
| Tests | `loan-form-policy-tests`, `loan-form-schema-tests`, `loan-apply-form-rpc-tests`, `loan-form-wiring-tests`, `loan-form-e2e-tests` |

Four selectable starting points: **Minimal (current)**, **Standard**,
**Full (paper form)**, **Collateral-based**.

---

## The live bug this also fixes

`kunity.loan_status` has no `'rejected'` value, so `POST /api/admin/loans
{status:'rejected'}` fails with `22P02`. Declining a loan currently errors, and
because a pending loan blocks a member's single open-loan slot, that member can
never re-apply. Migration 52 adds the enum label. Verified live on 2026-12-10:
`SELECT 'rejected'::kunity.loan_status` errors before, succeeds after.

---

## Deployment order (do not reorder)

```
1. APPLY migration 52   (rejected status)
2. APPLY migration 53   (columns + capture tables)
3. APPLY migration 54   (7-arg apply RPC)
4. DEPLOY THE APPLICATION CODE
```

**Migrations first, application second.** This is the opposite of what an
earlier draft of this document said, and the earlier draft was wrong. It was
verified by executing both directions against PGlite (script reproduced below):

| Database state | Old app (5 named args) | New app (7 named args) |
|---|---|---|
| 5-arg function only, 54 not applied | ✅ works | ❌ **`42883` function does not exist** |
| 54 applied (7-arg + defaults; 5-arg dropped) | ✅ **works** — the 5 named args resolve to the surviving function, and the new args take their defaults | ✅ works |

So applying 54 first is **zero-downtime in both directions**: the old
deployment keeps taking loan applications while the new one is rolled out, and
no request sees a missing function. Deploying the app first creates a window in
which **every loan application fails with `42883`** — the member route sends
`p_purpose` and `p_source_of_repayment` unconditionally.

That unconditional send is deliberate and should stay: it keeps the call shape
identical whether or not a SACCO configured a form. The cost is only that the
schema must lead.

52 and 53 are additive and safe against the old code on their own, so the
migrations can be applied and left sitting there indefinitely before the deploy.

### Reproducing the ordering proof

```js
// node order-check.mjs   (inside the repo, so PGlite resolves)
import { PGlite } from '@electric-sql/pglite';
const db = new PGlite();
await db.exec(`CREATE SCHEMA kunity;
CREATE FUNCTION kunity.member_apply_loan_for_product(
  p_member_id uuid,p_organization_id uuid,p_product_id uuid,p_amount numeric,
  p_idempotency_key text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql AS $$ BEGIN RETURN '{"ok":1}'::jsonb; END $$;`);

const call = (extra) => `SELECT kunity.member_apply_loan_for_product(
  p_member_id=>gen_random_uuid(), p_organization_id=>gen_random_uuid(),
  p_product_id=>gen_random_uuid(), p_amount=>100::numeric,
  p_idempotency_key=>'k'${extra})`;

// before 54: old app OK, new app 42883
await db.query(call(''));                                   // ok
await db.query(call(', p_purpose=>NULL::text, p_source_of_repayment=>NULL::text')); // throws

// apply 54's shape, then both work
await db.exec(`CREATE OR REPLACE FUNCTION kunity.member_apply_loan_for_product(
  p_member_id uuid,p_organization_id uuid,p_product_id uuid,p_amount numeric,
  p_idempotency_key text DEFAULT NULL,p_purpose text DEFAULT NULL,
  p_source_of_repayment text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql AS $$ BEGIN RETURN '{"ok":1}'::jsonb; END $$;
DROP FUNCTION IF EXISTS kunity.member_apply_loan_for_product(uuid,uuid,uuid,numeric,text);`);
await db.query(call(''));                                   // ok, resolves to 7-arg
await db.query(call(', p_purpose=>NULL::text, p_source_of_repayment=>NULL::text')); // ok
```

### If the migrations cannot be applied first

Rolling back the app is not needed: apply **52 and 53** (both safe against the
old code), keep **54** in hand, and deploy the app in the same change window as
54. The bad state to avoid is a running new app against a database without 54.
If that happens, loan applications fail closed with `42883` — no money moves and
no loan is created, but members see an error, so fix it by applying 54 (a
`CREATE OR REPLACE` round trip) rather than by reverting the deployment.

### Applying 52

```sql
-- Run on its own. NOT inside a transaction: a value added inside a transaction
-- block cannot be used until that block commits.
ALTER TYPE kunity.loan_status ADD VALUE IF NOT EXISTS 'rejected';
```

Verify:
```sql
SELECT 'rejected'::kunity.loan_status;          -- must succeed
```

### Applying 53 and 54

Each is a single transaction and idempotent. Apply as the normal migration files
through your usual path (`create_migration` / SQL editor).

Verify 53:
```sql
SELECT column_name, is_nullable FROM information_schema.columns
WHERE table_schema='kunity' AND table_name='loans'
  AND column_name IN ('amount_requested','purpose','source_of_repayment','decision_notes','loan_number');
-- 5 rows, all is_nullable = YES

SELECT to_regclass('kunity.loan_guarantors'), to_regclass('kunity.loan_collateral');
```

Verify 54 (exactly one overload):
```sql
SELECT p.proname, pg_get_function_identity_arguments(p.oid)
FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
WHERE n.nspname='kunity' AND p.proname='member_apply_loan_for_product';
-- 1 row, ending in p_idempotency_key, p_purpose, p_source_of_repayment
```

---

## Post-deploy smoke test

1. **Unconfigured SACCO (default).** Open the member loan sheet. It must look
   exactly as before: product select + amount + Confirm. No new fields.
2. **Configure.** Admin → Settings → Loan application form → apply
   **Full (paper form)**. Reload the member sheet.
3. **Required is enforced.** Submit with only amount → must be refused naming
   *Purpose of the loan*. Fill purpose → refused naming *Source of repayment*.
   Fill both → refused naming guarantors. This is the server refusing, not the
   browser.
4. **Happy path.** Fill everything, submit. Loan appears in the admin Approvals
   list. Verify the rows:
   ```sql
   SELECT loan_number, purpose, source_of_repayment, amount_requested
   FROM kunity.loans ORDER BY created_at DESC LIMIT 1;
   SELECT * FROM kunity.loan_guarantors WHERE loan_id = '<id>';
   SELECT * FROM kunity.loan_collateral WHERE loan_id = '<id>';
   ```
5. **Back to minimal.** Apply **Minimal (current)**. The sheet returns to
   product + amount. Previously captured data is still on the loan row.
6. **Reject still works.** Decline a pending loan. It must succeed now — before
   migration 52 this returned 500.

---

## What deliberately did NOT change

- **No money function moved.** `admin_approve_loan`, `disburse_loan_atomic`,
  `member_repay_loan_atomic`, `_loan_build_schedule` are untouched. The only
  function edited is `member_apply_loan_for_product`, and every guardrail in it
  is preserved verbatim — the PGlite test asserts each one individually.
- **No default behaviour changed.** `LOAN_FORM_DEFAULTS` asks for nothing.
- **No approval of a lesser amount was implemented.** `amount_requested` now
  exists to make that safe later, but `admin_approve_loan` still has no amount
  parameter. That is the next slice, deliberately not bundled here.
- **Guarantors and collateral are capture-only.** No ledger entry reads them.
  Turning a guarantor into a liability is a separate product decision.

---

## One decision worth knowing about

If the loan-form policy **cannot be read** (`org_settings` unreachable), the
request proceeds under the default minimal policy and logs the failure.

This is fail-open and was not the first design — fail-closed (assume every field
required) was tried and rejected. The reasoning: these fields are documentation,
not authorization. They do not gate money; membership, product limits, the
one-open-loan rule and idempotency are all enforced inside the RPC, which fails
independently. Failing closed would take lending offline for every SACCO during
an `org_settings` blip, to prevent a paperwork gap an approving officer would
catch anyway. At worst an application reaches the queue without its guarantor
attached, which is visible and declinable. Full reasoning is in
`lib/loan-form-policy.ts`.

---

## Rollback

App code first, then **54 → 53 → 52** (52 is documentation-only; the enum label
cannot be removed and is harmless — leave it).

`supabase/rollbacks/54_loan_apply_form_fields.down.sql` restores the exact
5-argument function from file 47. On the way *back* the order inverts: roll the
**application code back first**, then 54. (Mirror of the forward rule — the
schema that is compatible with both deployments is 54 applied, not 54 reverted.)

`53`'s rollback drops the guarantor/collateral tables and the five loan columns —
**export them first**, the SELECTs are in the file header.

---

## Verification performed before handing this over

| Check | Result |
|---|---|
| Full test suite (`SKIP_LIVE=1`) | **90 passed, 0 failed**, 22 skipped, 1 pre-existing known (113 files) |
| Baseline before any change | 86 passed, 0 failed |
| TypeScript (`tsc --noEmit`) | clean |
| ESLint (all changed files) | 0 errors; 1 pre-existing warning in `member/page.tsx` |
| PGlite: migrations 52/53 | 28 checks |
| PGlite: migration 54 guardrails | 22 checks |
| Policy model | 64 checks |
| Wiring/static | 47 checks |
| **End to end over real HTTP** | **51 checks** — `test/loan-form-e2e-tests.mjs`, see below |

### What the end-to-end test actually exercises

`test/loan-form-e2e-tests.mjs` boots a real `next dev` against
`test/e2e/postgrest-shim.mjs`, a PostgREST-compatible HTTP shim over PGlite that
loads the **real** migrations 52/53/54 plus the **real** production caller guard
(`live-2026-11-30/32_money_rpc_caller_guard.sql`). Only the PostgREST wire is
simulated; the route code, the policy code and the SQL are the shipped ones.

It signs in as a member with the same session cookie the browser uses, takes a
CSRF token from `/api/security/csrf`, and asserts:

| # | Scenario | Result |
|---|---|---|
| 1 | Unconfigured SACCO: minimal form, bare payload still accepted | 5 checks |
| 2 | Admin lists (unconfigured) then applies the "Full" preset; audited | 7 checks |
| 3 | Member is refused in turn for purpose, source, 2nd guarantor, collateral — and none of those refusals created a loan | 8 checks |
| 4 | Complete application commits: loan, `amount_requested`, purpose, source, `LN-` number, 2 guarantors in order, collateral value as a number, declaration evidence | 15 checks |
| 5 | The other SACCO is untouched and its member is not held to Alpha's form | 2 checks |
| 6 | Posting your own `policy`/`form`/`minimal` in the body does not relax enforcement | 1 check |
| 7 | A stale client sending now-hidden fields still succeeds, and the hidden values are **not** stored | 4 checks |
| 8 | `status = 'rejected'` is now assignable — the exact write that raised 22P02 before migration 52 | 1 check |
| 9 | Admin validation: bad state, bad preset, no token, cross-SACCO body ignored (own tenant wins), no rows written for the other SACCO, audit row on the admin's own SACCO | 8 checks |

One finding worth recording: supabase-js sends both `columns=` and
`on_conflict=` on an array upsert. The shim initially ignored `columns` as a
filter and the guarantor capture failed *inside the route's documented
best-effort path* — the loan still committed and only the guarantors went
missing. That is the intended degradation, so the test now asserts the
successful path explicitly rather than relying on the log.
| Production build | succeeds (Google-font fetch fails offline — pre-existing, verified on the untouched tree) |
| Live database | **not modified** |
